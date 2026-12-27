import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";

const events = [], live = new Map();
let databaseFailure = false, completed = 0, failed = 0;
const io = { emit: (...args) => events.push(args), to() { return this; } };
mock.module("../server.js", { namedExports: { io } });
mock.module("../models/Drone.model.js", { defaultExport: {
  async findOne() { return { operatingAltitude: 80, plannerName: "Gaurav", displayName: "Gaurav · Drone 1" }; },
  async updateOne() { if (databaseFailure) throw new Error("Database unavailable"); },
} });
mock.module("../utils/logger.js", { defaultExport: { info() {}, warn() {}, error() {} } });
mock.module("../services/altitudeManager.js", { defaultExport: {
  assignLayer() { return 80; }, releaseLayer() {}, getAltitudeColor() { return "blue"; },
} });
mock.module("../services/collision3D.js", { defaultExport: {} });
mock.module("../services/ai.service.js", { defaultExport: {
  async predictBatteryDrain() { return { drainPerKm: 1 }; },
  async getLanesStatus() { return null; },
} });
mock.module("../services/safety.service.js", { defaultExport: { isInsideNFZ() { return null; }, getDistance() { return 100; } } });
mock.module("../services/collision.service.js", { defaultExport: {
  requestLanding() { return { status: "CLEARED" }; }, async completeLanding() {}, releaseDroneQueues() {},
} });
mock.module("../services/predictiveCollision.js", { namedExports: { droneStateMap: live } });
const engine = (await import("../services/drone3DService.js")).default;
const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => { events.length = 0; live.clear(); databaseFailure = false; completed = 0; failed = 0; });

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
