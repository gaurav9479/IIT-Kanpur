import { createHash, randomUUID } from "node:crypto";
import { ipKeyGenerator } from "express-rate-limit";
import ApiError from "../utils/ApiError.js";
import { MAX_ACTIVE_DRONES } from "../config/planner.config.js";

export { MAX_ACTIVE_DRONES };

export function plannerKey(ip) {
  if (!ip) throw new ApiError(400, "Unable to identify planner address");
  // Canonicalize IPv4-mapped IPv6 and equivalent IPv6 representations.
  const normalized = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  return createHash("sha256").update(ipKeyGenerator(normalized, 128)).digest("hex");
}

export function normalizePlannerName(name) {
  if (typeof name !== "string") throw new ApiError(400, "Enter a planner username");
  const value = name.trim().replace(/\s+/g, " ");
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,31}$/u.test(value)) {
    throw new ApiError(400, "Username must be 1–32 letters, numbers, spaces, dots, underscores or hyphens");
  }
  return value;
}

export class PlannerQuota {
  constructor(slots) { this.slots = slots; }

  async reserve(ownerKey, name) {
    const plannerName = normalizePlannerName(name);
    // Skip occupied slots without a failed MongoDB insert for each one.
    // The unique _id still decides races between simultaneous dispatches.
    const occupied = new Set((await this.slots.find({ ownerKey }, { slot: 1 })).map(row => row.slot));
    for (let slot = 1; slot <= MAX_ACTIVE_DRONES; slot++) {
      if (occupied.has(slot)) continue;
      try {
        return await this.slots.create({
          _id: `${ownerKey}:${slot}`, ownerKey, slot, plannerName,
          reservationId: randomUUID(), droneId: `DRN-${randomUUID()}`,
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    throw new ApiError(429, `Your IP already has ${MAX_ACTIVE_DRONES} active drones. Wait for a route to finish or cancel one.`);
  }

  async release(reservation) {
    // An old completion must never delete a newly occupied slot.
    await this.slots.deleteOne({ _id: reservation._id, reservationId: reservation.reservationId });
  }

  async status(ownerKey) {
    const slots = await this.slots.find({ ownerKey });
    return {
      limit: MAX_ACTIVE_DRONES, active: slots.length,
      remaining: MAX_ACTIVE_DRONES - slots.length,
      drones: slots.sort((a, b) => a.slot - b.slot).map(({ droneId, plannerName, slot }) => ({
        droneId, plannerName, slot, displayName: `${plannerName} · Drone ${slot}`,
      })),
    };
  }
}
