import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";

const events = [], live = new Map();
const laneRequests = [], escalations = [];
let databaseFailure = false, completed = 0, failed = 0;
const io = { emit: (...args) => events.push(args), to() { return this; } };
mock.module("../server.js", { namedExports: { io } });
mock.module("../models/Drone.model.js", { defaultExport: {
  async findOne({ droneId }) { return { operatingAltitude: Number(droneId.split("-")[1]) % 2 ? 130 : 80, plannerName: "Gaurav", displayName: "Gaurav · Drone 1" }; },
  async updateOne() { if (databaseFailure) throw new Error("Database unavailable"); },
} });
mock.module("../utils/logger.js", { defaultExport: { info() {}, warn() {}, error() {} } });
mock.module("../services/altitudeManager.js", { defaultExport: {
  assignLayer() { return 80; }, releaseLayer() {}, getAltitudeColor() { return "blue"; },
  changeLayer(id) { escalations.push(id); return 130; },
} });
mock.module("../services/collision3D.js", { defaultExport: {} });
mock.module("axios", { defaultExport: {
  create: () => ({
    async post(url) {
      if (url.endsWith("/predict/battery")) return { data: { drainPerKm: 1 } };
      laneRequests.push({ url });
      return { data: { predictions: [] } };
    },
    get(url) {
      return new Promise((resolve, reject) => laneRequests.push({ resolve, reject, url }));
    },
  }),
} });
mock.module("../services/safety.service.js", { defaultExport: { isInsideNFZ() { return null; }, getDistance() { return 100; } } });
mock.module("../services/collision.service.js", { defaultExport: {
  requestLanding() { return { status: "CLEARED" }; }, async completeLanding() {}, releaseDroneQueues() {},
} });
mock.module("../services/predictiveCollision.js", { namedExports: { droneStateMap: live, flightControls: new Map(), clearForLayerChange: () => true } });
const engine = (await import("../services/drone3DService.js")).default;
const ai = (await import("../services/ai.service.js")).default;
const grid = (await import("../services/gridOccupancy.service.js")).default;
const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => { events.length = 0; live.clear(); databaseFailure = false; completed = 0; failed = 0; });

test("100 drones and dashboard share lane refreshes without blocking telemetry", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  const ids = Array.from({ length: 100 }, (_, i) => `fleet-${i}`);
  const advance = async seconds => {
    for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await flush(); }
  };
  await Promise.all(ids.map((id, i) => {
    const alt = i % 2 ? 130 : 80;
    const lng = 80.23 + i * 0.0006; // Parallel routes isolate the batching test from proximity holds.
    return engine.startDrone3D(id, [{ lat: 26.51, lng, alt }, { lat: 26.53, lng, alt }]);
  }));
  await advance(5);
  assert.equal(laneRequests.length, 1);
  assert.match(laneRequests[0].url, /\/lanes\/status$/);
  const dashboard = ai.getLanesStatus();
  await advance(2);
  assert.equal(laneRequests.length, 1);
  assert.equal(live.size, 100);
  assert.ok([...live.values()].every(state => state.timestamp === Date.now()));

  const data = { lanes: [
    { lane_id: 1, congestion_level: "high", is_congested: true, confidence: 0.8 },
    { lane_id: 2, congestion_level: "low", is_congested: false, confidence: 0.1 },
  ] };
  laneRequests[0].resolve({ data });
  assert.equal(await dashboard, data);
  await Promise.all(ids.slice(0, 4).map(id => grid.updateDroneLocation(id, 1, 1, 80)));
  await advance(2);
  assert.ok(events.some(([event, alert]) => event === "safety_alert" && alert.action === "Urgent: Deploy Detour"));
  for (const id of ids.slice(0, 4)) grid.removeDrone(id);
  assert.equal(await ai.getLanesStatus(), data);
  assert.equal(laneRequests.length, 1);
  assert.deepEqual(escalations, ids.filter((_, i) => i % 2 === 0));

  await advance(1);
  assert.equal(laneRequests.length, 2);
  laneRequests[1].reject(new Error("timeout"));
  await flush();
  await advance(4);
  assert.equal(await ai.getLanesStatus(), null);
  assert.equal(laneRequests.length, 2);
  assert.equal(escalations.length, 50);
  await advance(1);
  assert.equal(laneRequests.length, 3);
  laneRequests[2].resolve({ data: { lanes: [] } });
  assert.deepEqual(await ai.getLanesStatus(), { lanes: [] });
  await Promise.all(ids.map(id => engine.stopDrone3D(id)));
  await advance(10);
  assert.equal(laneRequests.length, 3);
});

test("3D completion calls lifecycle once and publishes planner identity", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  await engine.startDrone3D("complete", [{ lat: 26.51, lng: 80.23, alt: 0 }, { lat: 26.51001, lng: 80.23, alt: 0 }], 10, () => { completed++; });
  t.mock.timers.tick(1000); await flush();
  t.mock.timers.tick(5000); await flush();
  assert.equal(completed, 1);
  assert.equal(live.size, 0);
  assert.ok(events.some(([event, data]) => event === "drone_position_3d" && data.plannerName === "Gaurav"));
});

test("cancelling a flight stops future telemetry and completion", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  await engine.startDrone3D("cancel", [{ lat: 26.51, lng: 80.23, alt: 80 }, { lat: 26.52, lng: 80.24, alt: 80 }], 10, () => { completed++; });
  t.mock.timers.tick(1000); await flush();
  await engine.stopDrone3D("cancel");
  const count = events.length;
  t.mock.timers.tick(200000); await flush();
  assert.equal(events.length, count);
  assert.equal(completed, 0);
  assert.equal(live.size, 0);
});

test("a failed simulation tick stops the timer and invokes failure cleanup", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  databaseFailure = true;
  await engine.startDrone3D("failed", [{ lat: 26.51, lng: 80.23, alt: 80 }, { lat: 26.52, lng: 80.24, alt: 80 }], 10, null, 100, 1, 1, () => { failed++; });
  t.mock.timers.tick(1000); await flush();
  t.mock.timers.tick(10000); await flush();
  assert.equal(failed, 1);
  assert.equal(live.size, 0);
});

test("cancelling during charging prevents the flight from resuming", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  await engine.startDrone3D("charge", [{ lat: 26.509, lng: 80.2375, alt: 80 }, { lat: 26.52, lng: 80.24, alt: 80 }], 10, () => { completed++; }, 14);
  t.mock.timers.tick(1000); await flush(); // Divert to power station.
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(1000); await flush(); }
  assert.ok(events.some(([event, data]) => event === "drone_position_3d" && data.status === "charging"));
  await engine.stopDrone3D("charge");
  const count = events.length;
  t.mock.timers.tick(4000000); await flush();
  assert.equal(events.length, count);
  assert.equal(completed, 0);
  assert.equal(live.size, 0);
});
