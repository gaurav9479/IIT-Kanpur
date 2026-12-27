import { MAX_ACTIVE_DRONES } from "../config/planner.config.js";
import mongoose from "mongoose";

// The built-in unique _id index is the quota lock: one document per IP/slot.
// Do not expire active slots: a browser disconnect must not free a flying drone.
const schema = new mongoose.Schema({
  _id: String,
  ownerKey: { type: String, required: true, index: true },
  reservationId: { type: String, required: true },
  slot: { type: Number, required: true, min: 1, max: MAX_ACTIVE_DRONES },
  droneId: { type: String, required: true },
  plannerName: { type: String, required: true },
  ready: { type: Boolean, default: false },
}, { timestamps: true });

export default mongoose.model("PlannerSlot", schema);
