import { Router } from "express";
import { dispatchMission, getAllMissions, getMissionById, previewRoute, getPlannerQuota, cancelPlannerDrone } from "../controllers/mission.controller.js";
// import { protect, restrictTo } from "../middleware/auth.js";
import validate from "../middleware/validate.js";
import { missionDispatchSchema } from "../utils/validationSchemas.js";

const router = Router();

router.get("/", getAllMissions);
router.get("/planner-quota", getPlannerQuota);
router.post("/planner-drones/:droneId/cancel", cancelPlannerDrone);
router.post("/dispatch", validate(missionDispatchSchema), dispatchMission);
router.post("/preview-route", previewRoute);
router.get("/:id", getMissionById);

export default router;
