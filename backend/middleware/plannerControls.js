import Drone from "../models/Drone.model.js";
import Order from "../models/Order.model.js";
import PlannerSlot from "../models/PlannerSlot.model.js";
import asyncHandler from "../utils/AsyncHandler.js";
import ApiError from "../utils/ApiError.js";

// Public planners control their flights through the quota-aware cancel route.
export const protectPlannerDrone = asyncHandler(async (req, res, next) => {
  const query = req.params.id ? { _id: req.params.id } : { droneId: req.body.droneId };
  if (await Drone.exists({ ...query, plannerName: { $exists: true } })) {
    throw new ApiError(403, "Use the mission planner to manage planner drones");
  }
  next();
});

export const protectPlannerOrder = asyncHandler(async (req, res, next) => {
  if (await Order.exists({ _id: req.params.id, plannerName: { $exists: true } })) {
    throw new ApiError(403, "Planner orders are updated by their mission");
  }
  next();
});

export const requireDemoControls = asyncHandler(async (req, res, next) => {
  if (process.env.ENABLE_DEMO_CONTROLS !== "true") {
    throw new ApiError(403, "Global demo controls are disabled for shared planning");
  }
  if (await PlannerSlot.exists({})) {
    throw new ApiError(409, "Wait for all planner routes to finish before running or resetting a demo");
  }
  next();
});
