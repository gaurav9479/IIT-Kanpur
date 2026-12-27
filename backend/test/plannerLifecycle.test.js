import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { memoryModel } from "./helpers/memoryModel.js";

const slots = memoryModel(), drones = memoryModel(), orders = memoryModel(), missions = memoryModel();
const emitted = [], flights = new Map();
let routeFailure = false, startupFailure = false;
for (const [name, model] of [["PlannerSlot", slots], ["Drone", drones], ["Order", orders], ["Mission", missions]]) {
  mock.module(`../models/${name}.model.js`, { defaultExport: model });
}
mock.module("../server.js", { namedExports: { io: { emit: (...args) => emitted.push(args) } } });
mock.module("../utils/logger.js", { defaultExport: { info() {}, warn() {}, error() {} } });
mock.module("../services/navigation.service.js", { defaultExport: {
  async getFullMissionPath() {
    if (routeFailure) throw new Error("Route blocked");
    return { path: [{ lat: 26.51, lng: 80.23, z: 80 }, { lat: 26.52, lng: 80.24, z: 0 }], distance: 1000 };
  },
} });
mock.module("../services/ai.service.js", { defaultExport: { async predictETA() { return null; } } });
mock.module("../services/gridOccupancy.service.js", { defaultExport: {} });
mock.module("../services/collision.service.js", { defaultExport: { async requestTakeoff() {}, releaseDroneQueues() {} } });
mock.module("../services/simulation.service.js", { defaultExport: {} });
mock.module("../services/drone3DService.js", { defaultExport: {
  async startDrone3D(id, path, speed, complete, battery, payload, multiplier, fail) {
    if (startupFailure) throw new Error("Simulation startup failed");
    flights.set(id, { complete, fail });
  },
  async stopDrone3D(id) { flights.delete(id); },
} });

const { dispatchPlannerMission, cancelPlannerMission, finishPlannerMission, plannerQuota, recoverPlannerMissions } = await import("../services/planner.service.js");
const input = { plannerName: "Gaurav", pickupLocation: { lat: 26.51, lng: 80.23 }, dropLocation: { lat: 26.52, lng: 80.24 }, weight: 1 };

beforeEach(() => {
  for (const model of [slots, drones, orders, missions]) model.rows.clear();
  flights.clear(); emitted.length = 0; routeFailure = false; startupFailure = false;
});

test("full dispatch creates 100 independent shared flights for five IP keys", async () => {
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => dispatchPlannerMission(`ip-${Math.floor(i / 20)}`, input)));
  assert.equal(drones.rows.size, 100);
  assert.equal(flights.size, 100);
  const heights = [...drones.rows.values()].map(d => d.operatingAltitude);
  for (const altitude of [80, 130, 180, 230, 280]) {
    assert.equal(heights.filter(h => h === altitude).length, 20);
  }
  assert.equal(new Set(results.map(m => m.missionId)).size, 100);
  assert.equal(new Set(results.map(m => m.droneId)).size, 100);
  assert.equal(emitted.filter(([event]) => event === "drone_updated").length, 100);
  await assert.rejects(dispatchPlannerMission("ip-0", { ...input, plannerName: "Another" }), { statusCode: 429 });
});

test("completion updates mission and order, frees quota and broadcasts terminal state", async () => {
  const mission = await dispatchPlannerMission("ip-1", input);
  await flights.get(mission.droneId).complete(mission.droneId);
  assert.equal((await missions.findById(mission._id)).status, "COMPLETED");
  assert.equal((await orders.findById(mission.order)).status, "delivered");
  assert.equal((await plannerQuota.status("ip-1")).active, 0);
  assert.ok(emitted.some(([event, data]) => event === "drone_updated" && data.status === "idle"));
});

test("another IP cannot cancel a flight; the owning IP can and its slot is reusable", async () => {
  const mission = await dispatchPlannerMission("ip-1", input);
  await assert.rejects(cancelPlannerMission("ip-2", mission.droneId), { statusCode: 404 });
  assert.equal(flights.size, 1);
  await cancelPlannerMission("ip-1", mission.droneId);
  assert.equal(flights.size, 0);
  assert.equal((await missions.findById(mission._id)).status, "FAILED");
  assert.equal((await plannerQuota.status("ip-1")).active, 0);
  await dispatchPlannerMission("ip-1", input);
  assert.equal(flights.size, 1);
});

test("route failure rolls back a provisional drone, order and quota slot", async () => {
  routeFailure = true;
  await assert.rejects(dispatchPlannerMission("ip-1", input), /Route blocked/);
  assert.equal(drones.rows.size, 0);
  assert.equal(orders.rows.size, 0);
  assert.equal(slots.rows.size, 0);
});

test("simulation startup failure preserves failed history and releases quota", async () => {
  startupFailure = true;
  await assert.rejects(dispatchPlannerMission("ip-1", input), /startup failed/);
  assert.equal(slots.rows.size, 0);
  assert.equal((await missions.find())[0].status, "FAILED");
  assert.equal((await orders.find())[0].status, "failed");
  assert.equal((await drones.find())[0].status, "grounded");
});

test("runtime simulation failure frees the slot", async () => {
  const mission = await dispatchPlannerMission("ip-1", input);
  await flights.get(mission.droneId).fail(mission.droneId);
  assert.equal((await missions.findById(mission._id)).status, "FAILED");
  assert.equal(slots.rows.size, 0);
});

test("repeated cleanup preserves a completed mission's terminal outcome", async () => {
  const mission = await dispatchPlannerMission("ip-1", input);
  await finishPlannerMission(mission.droneId, "COMPLETED");
  await finishPlannerMission(mission.droneId, "FAILED");
  assert.equal((await missions.findById(mission._id)).status, "COMPLETED");
  assert.equal((await orders.findById(mission.order)).status, "delivered");
  assert.equal((await drones.findOne({ droneId: mission.droneId })).status, "idle");
});

test("restart marks interrupted missions failed and clears both active and provisional slots", async () => {
  const mission = await dispatchPlannerMission("ip-1", input);
  await plannerQuota.reserve("ip-2", "Interrupted dispatch");
  await recoverPlannerMissions();
  assert.equal(slots.rows.size, 0);
  assert.equal((await missions.findById(mission._id)).status, "FAILED");
});
