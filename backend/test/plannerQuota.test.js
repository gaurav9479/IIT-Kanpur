import PlannerSlot from "../models/PlannerSlot.model.js";
import validate from "../middleware/validate.js";
import test from "node:test";
import assert from "node:assert/strict";
import { PlannerQuota, plannerKey, normalizePlannerName } from "../services/plannerQuota.js";
import { plannerDispatchSchema } from "../utils/validationSchemas.js";
import { memoryModel } from "./helpers/memoryModel.js";

test("25 concurrent requests from one IP admit exactly 20, regardless of username", async () => {
  const quota = new PlannerQuota(memoryModel());
  const key = plannerKey("192.0.2.1");
  const results = await Promise.allSettled(Array.from({ length: 25 }, (_, i) => quota.reserve(key, `Planner ${i}`)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 20);
  assert.ok(results.filter(r => r.status === "rejected").every(r => r.reason.statusCode === 429));
  const status = await quota.status(key);
  assert.equal(status.limit, 20);
  assert.equal(status.remaining, 0);
  assert.equal(status.drones[19].slot, 20);
  await assert.rejects(quota.reserve(key, "Another"), { statusCode: 429, message: /20 active drones/ });
});

test("five IPs with the same username can reserve 100 globally unique drones", async () => {
  const quota = new PlannerQuota(memoryModel());
  const slots = await Promise.all(Array.from({ length: 100 }, (_, i) => quota.reserve(plannerKey(`192.0.2.${1 + Math.floor(i / 20)}`), "Gaurav")));
  assert.equal(new Set(slots.map(s => s.droneId)).size, 100);
  assert.equal(new Set(slots.map(s => s._id)).size, 100);
});

test("release frees one slot and a stale completion cannot release its replacement", async () => {
  const quota = new PlannerQuota(memoryModel());
  const key = plannerKey("192.0.2.1");
  const old = await quota.reserve(key, "First");
  await quota.release(old);
  const replacement = await quota.reserve(key, "Second");
  assert.equal(old._id, replacement._id);
  assert.notEqual(old.droneId, replacement.droneId);
  await quota.release(old);
  assert.equal((await quota.status(key)).active, 1);
});

test("quota survives a service instance replacement without exposing IP keys", async () => {
  const slots = memoryModel();
  const key = plannerKey("192.0.2.1");
  await new PlannerQuota(slots).reserve(key, "Gaurav");
  const status = await new PlannerQuota(slots).status(key);
  assert.equal(status.active, 1);
  assert.ok(!JSON.stringify(status).includes(key));
  assert.ok(!JSON.stringify(status).includes("reservationId"));
});

test("equivalent IP spellings share a quota and usernames are validated", () => {
  assert.equal(plannerKey("::ffff:192.0.2.1"), plannerKey("192.0.2.1"));
  assert.equal(plannerKey("2001:db8::1"), plannerKey("2001:0db8:0:0:0:0:0:1"));
  assert.equal(normalizePlannerName("  Gaurav   P  "), "Gaurav P");
  for (const name of ["", "   ", "<script>", "a".repeat(33), null]) {
    assert.throws(() => normalizePlannerName(name), { statusCode: 400 });
  }
});

test("public dispatch requires a username, route and valid payload; rejects caller-selected IDs", () => {
  const body = { plannerName: "Gaurav", pickupLocation: { lat: 26.51, lng: 80.23 }, dropLocation: { lat: 26.52, lng: 80.24 }, weight: 1 };
  assert.ok(plannerDispatchSchema.safeParse({ body }).success);
  for (const change of [{ plannerName: "" }, { weight: 6 }, { pickupLocation: { lat: 200, lng: 0 } }, { droneId: "chosen-id" }, { orderId: "existing-order" }]) {
    assert.equal(plannerDispatchSchema.safeParse({ body: { ...body, ...change } }).success, false);
  }
});

test("database accepts slot 20 and rejects slot 21", () => {
  const slot = new PlannerSlot({ _id: "ip:20", slot: 20, ownerKey: "ip", plannerName: "Gaurav", reservationId: "r", droneId: "d" });
  assert.equal(slot.validateSync(), undefined);
  slot.slot = 21;
  assert.equal(slot.validateSync().errors.slot.kind, "max");
});

test("payload remains capped at 5 kg and invalid requests get a readable message", () => {
  const body = { plannerName: "Gaurav", pickupLocation: { lat: 26.51, lng: 80.23 }, dropLocation: { lat: 26.52, lng: 80.24 }, weight: 5 };
  const dispatch = validate(plannerDispatchSchema);
  assert.equal(dispatch({ body }, {}, () => true), true);
  for (const weight of [0, -1, 5.01, null]) {
    assert.throws(() => dispatch({ body: { ...body, weight } }, {}, () => {}), {
      statusCode: 400, message: /^Schema Validation Failed: body\.weight: [^\[]+$/,
    });
  }
});
