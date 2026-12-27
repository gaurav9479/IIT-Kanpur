import test from "node:test";
import assert from "node:assert/strict";
import { PlannerQuota, plannerKey, normalizePlannerName } from "../services/plannerQuota.js";
import { plannerDispatchSchema } from "../utils/validationSchemas.js";
import { memoryModel } from "./helpers/memoryModel.js";

test("25 concurrent requests from one IP admit exactly five, regardless of username", async () => {
  const quota = new PlannerQuota(memoryModel());
  const key = plannerKey("192.0.2.1");
  const results = await Promise.allSettled(Array.from({ length: 25 }, (_, i) => quota.reserve(key, `Planner ${i}`)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 5);
  assert.ok(results.filter(r => r.status === "rejected").every(r => r.reason.statusCode === 429));
  assert.equal((await quota.status(key)).remaining, 0);
});

test("five IPs with the same username can reserve 25 globally unique drones", async () => {
  const quota = new PlannerQuota(memoryModel());
  const slots = await Promise.all(Array.from({ length: 25 }, (_, i) => quota.reserve(plannerKey(`192.0.2.${1 + Math.floor(i / 5)}`), "Gaurav")));
  assert.equal(new Set(slots.map(s => s.droneId)).size, 25);
  assert.equal(new Set(slots.map(s => s._id)).size, 25);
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
