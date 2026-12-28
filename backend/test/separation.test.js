import { mock, test, afterEach } from "node:test";
import assert from "node:assert/strict";

const events = [], saved = new Map();
const io = { emit: (...args) => events.push(args), to() { return this; } };
mock.module("../server.js", { namedExports: { io } });
mock.module("../models/Drone.model.js", { defaultExport: {
  async findOne({ droneId }) { return { operatingAltitude: Number(droneId.split("-")[1]), plannerName: "Tester" }; },
  async updateOne({ droneId }, update) { saved.set(droneId, update); },
} });
mock.module("../utils/logger.js", { defaultExport: { info() {}, warn() {}, error() {} } });
mock.module("../services/ai.service.js", { defaultExport: {
  async predictBatteryDrain() { return { drainPerKm: 1 }; },
  currentLaneSnapshot() { return null; },
} });
mock.module("../services/safety.service.js", { defaultExport: {
  isInsideNFZ() { return null; }, getDistance() { return 100; },
} });
const engine = (await import("../services/drone3DService.js")).default;
const { droneStateMap: live, checkPredictiveCollision, flightControls } = await import("../services/predictiveCollision.js");
const collision = (await import("../services/collision.service.js")).default;
const layers = (await import("../services/altitudeManager.js")).default;
const point = (north, east, alt) => ({ lat: 26.51 + north / 111195, lng: 80.23 + east / 99500, alt });
const tick = async t => {
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
};
afterEach(async () => {
  for (const id of [...flightControls.keys()]) await engine.stopDrone3D(id);
  events.length = 0;
  saved.clear();
});

test("crossing routes change actual altitude gradually, keep ground stops and release lanes", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  await engine.startDrone3D("A-80", [point(-105,0,80), point(290,0,80)]);
  const end = point(0,145,80);
  await engine.startDrone3D("B-80", [point(0,-105,80), end, {...end,alt:0}]);
  await tick(t);
  checkPredictiveCollision();
  assert.equal(layers.getAssignment("B-80").altitude,130);
  const longitude = live.get("B-80").lng;
  for (const alt of [90,100,110,120,130]) {
    await tick(t);
    assert.equal(live.get("B-80").alt,alt);
    assert.equal(live.get("B-80").lng,longitude);
    assert.equal(saved.get("B-80").altitude,alt);
  }
  for (let i=0; i<14; i++) {
    checkPredictiveCollision();
    await tick(t);
    assert.equal(live.get("B-80").alt,130);
  }
  assert.ok(live.get("B-80").lng > 80.23);
  for (let i=0; i<28; i++) await tick(t);
  assert.equal(saved.get("B-80").altitude,0);
  assert.equal(layers.getAssignment("B-80"),null);
  assert.equal(flightControls.size,0);
});

test("imminent head-on encounter stops horizontal movement while one drone climbs", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  await engine.startDrone3D("A-80", [point(-30,0,80),point(180,0,80)]);
  await engine.startDrone3D("B-80", [point(30,0,80),point(-180,0,80)]);
  await tick(t);
  checkPredictiveCollision();
  const initial = live.get("A-80").lat;
  for (let i=0; i<5; i++) {
    await tick(t);
    assert.equal(live.get("A-80").lat,initial);
    assert.equal(live.get("A-80").speed,0);
  }
  assert.equal(live.get("B-80").alt,130);
  await tick(t);
  assert.ok(live.get("A-80").lat > initial);
});

test("a blocked higher lane makes a mid-level flight descend instead", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  await engine.startDrone3D("A-130", [point(-110,0,130),point(190,0,130)]);
  await engine.startDrone3D("B-130", [point(0,-110,130),point(0,190,130)]);
  await engine.startDrone3D("C-180", [point(0,-110,180),point(0,190,180)]);
  await tick(t);
  checkPredictiveCollision();
  // C is at the climb point during the maneuver.
  assert.equal(layers.getAssignment("B-130").altitude,80);
  assert.equal(layers.getAssignment("C-180"),null);
});

test("different cruise lanes need no correction", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  await engine.startDrone3D("A-80", [point(-110,0,80),point(190,0,80)]);
  await engine.startDrone3D("B-130", [point(0,-110,130),point(0,190,130)]);
  await tick(t);
  checkPredictiveCollision();
  assert.ok(!events.some(([name]) => name === "altitude_change" || name === "predictive_warning"));
});

test("same hub departures wait on the ground and release the pad on departure", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  for (const alt of [80,130]) {
    await engine.startDrone3D("D-"+alt, [point(0,0,0),point(0,0,alt),point(200,0,alt),point(200,0,0)]);
  }
  await tick(t);
  assert.equal(live.get("D-130").phase,"queue");
  assert.equal(live.get("D-130").alt,0);
  for (let i=0; i<15; i++) await tick(t);
  assert.ok(live.get("D-130").alt > 0);
  for (let i=0; i<46; i++) await tick(t);
  assert.equal(collision.getLandingQueue().length,0);
  assert.equal(flightControls.size,0);
});

test("pickup reservations do not block the same flight at a later stop", () => {
  assert.equal(collision.requestLanding("D", "pickup").status, "CLEARED");
  assert.equal(collision.requestLanding("D", "drop").status, "CLEARED");
  assert.equal(collision.getLandingQueue().length, 1);
  collision.releaseDroneQueues("D");
});

test("20 planner flights sharing pickup, drop and hub finish with no stuck queues", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  const finished = []; let overlaps=0;
  for (let i=0; i<20; i++) {
    const alt=80+50*(i%5);
    const path = [point(0,0,0), point(0,0,alt), point(250,0,alt),
      point(250,0,0), point(250,0,0), point(250,0,alt),
      point(250,300,alt), point(250,300,0), point(250,300,alt),
      point(0,0,alt), point(0,0,0)];
    await engine.startDrone3D("M"+i+"-"+alt, path, 10, id => finished.push(id));
  }
  for (let i=0; i<1400 && flightControls.size; i++) {
    await tick(t);
    if (i % 2 === 0) checkPredictiveCollision();
    const all=[...live.values()].filter(s=>s.alt > 0);
    for (const a of all) for (const b of all) if(a.id<b.id && Math.abs(a.alt-b.alt)<50 && engine.haversineM(a,b)<25) {
      overlaps++;
    }
  }
  assert.equal(overlaps,0);
  assert.equal(finished.length,20, JSON.stringify([...live.values()].map(s=>[s.id,s.phase,s.lat,s.lng,s.alt])));
  assert.equal(collision.getLandingQueue().length,0);
});
