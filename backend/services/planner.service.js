import altitudeManager from "./altitudeManager.js";
import { MAX_PAYLOAD_KG } from "../config/planner.config.js";
import PlannerSlot from "../models/PlannerSlot.model.js";
import Drone from "../models/Drone.model.js";
import Mission from "../models/Mission.model.js";
import Order from "../models/Order.model.js";
import { PlannerQuota } from "./plannerQuota.js";
import ApiError from "../utils/ApiError.js";
import missionService from "./mission.service.js";
import drone3DService from "./drone3DService.js";
import { io } from "../server.js";
import collisionService from "./collision.service.js";

export const plannerQuota = new PlannerQuota(PlannerSlot);

export async function dispatchPlannerMission(ownerKey, input) {
  const reservation = await plannerQuota.reserve(ownerKey, input.plannerName);
  let order;
  let drone;
  try {
    order = await Order.create({
      pickupLocation: input.pickupLocation, dropLocation: input.dropLocation,
      weight: input.weight, plannerName: reservation.plannerName,
    });
    drone = await Drone.create({
      droneId: reservation.droneId, plannerName: reservation.plannerName,
      displayName: `${reservation.plannerName} · Drone ${reservation.slot}`,
      operatingAltitude: altitudeManager.assignPlannerLayer(reservation.droneId), altitude: 0,
      payloadCapacity: MAX_PAYLOAD_KG, batteryLevel: 100, status: "idle",
      location: { lat: 26.5140, lng: 80.2318 },
    });
    const mission = await missionService.createMission(order._id, { drone });
    await PlannerSlot.updateOne({ _id: reservation._id, reservationId: reservation.reservationId }, { ready: true });
    io.emit("planner_quota_changed");
    return { ...mission.toObject(), droneId: drone.droneId,
      plannerName: drone.plannerName, displayName: drone.displayName };
  } catch (error) {
    await drone3DService.stopDrone3D(reservation.droneId);
    altitudeManager.releaseLayer(reservation.droneId);
    collisionService.releaseDroneQueues(reservation.droneId);
    // Keep the slot occupied if cleanup fails; never allow an unaccounted flight.
    if (drone) {
      const mission = await Mission.findOne({ drone: drone._id });
      if (mission) {
        await Mission.updateMany({ drone: drone._id, status: { $in: ["SCHEDULED", "IN_PROGRESS"] } }, { status: "FAILED" });
        await Drone.updateOne({ _id: drone._id }, { status: "grounded" });
        await Order.updateOne({ _id: order._id }, { status: "failed" });
      } else {
        await Drone.deleteOne({ _id: drone._id });
        if (order) await Order.deleteOne({ _id: order._id });
      }
    } else if (order) {
      await Order.deleteOne({ _id: order._id });
    }
    await plannerQuota.release(reservation);
    throw error;
  }
}

export async function cancelPlannerMission(ownerKey, droneId) {
  const reservation = await PlannerSlot.findOne({ ownerKey, droneId });
  if (!reservation) throw new ApiError(404, "No active drone with this ID belongs to your IP");
  if (!reservation.ready) throw new ApiError(409, "This drone is still being dispatched. Try again shortly.");
  const drone = await Drone.findOne({ droneId });
  const mission = drone && await Mission.findOne({ drone: drone._id, status: "IN_PROGRESS" });
  if (!mission) throw new ApiError(409, "This drone is still being dispatched. Try again shortly.");
  await drone3DService.stopDrone3D(droneId);
  collisionService.releaseDroneQueues(droneId);
  await finishPlannerMission(droneId, "FAILED");
}

export async function finishPlannerMission(droneId, status = "COMPLETED") {
  const drone = await Drone.findOne({ droneId });
  if (!drone) return;
  altitudeManager.releaseLayer(droneId);
  const transitioned = await Mission.findOneAndUpdate(
    { drone: drone._id, status: { $in: ["SCHEDULED", "IN_PROGRESS"] } }, { status }, { returnDocument: "after" },
  );
  // Retry cleanup safely after a partial failure without changing a terminal outcome.
  const mission = transitioned || await Mission.findOne({ drone: drone._id, status: { $in: ["COMPLETED", "FAILED"] } });
  const finalStatus = mission?.status || status;
  if (mission) await Order.updateOne({ _id: mission.order }, { status: finalStatus === "COMPLETED" ? "delivered" : "failed" });
  const updatedDrone = await Drone.findByIdAndUpdate(drone._id,
    { status: finalStatus === "COMPLETED" ? "idle" : "grounded", altitude: 0 }, { returnDocument: "after" });
  const reservation = await PlannerSlot.findOne({ droneId });
  if (reservation) await plannerQuota.release(reservation);
  io.emit("drone_updated", updatedDrone);
  io.emit("planner_quota_changed");
}

// This simulator has a single process owner. On restart its timers are gone;
// mark interrupted flights failed before accepting requests, then free slots.
export async function recoverPlannerMissions() {
  const reservations = await PlannerSlot.find();
  for (const reservation of reservations) {
    await finishPlannerMission(reservation.droneId, "FAILED");
    await plannerQuota.release(reservation);
  }
}
