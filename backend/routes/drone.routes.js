import { Router } from "express";
import {
  createDrone,
  getAllDrones,
  getDroneById,
  updateDrone,
  deleteDrone
} from "../controllers/drone.controller.js";

import validate from "../middleware/validate.js";
import { protectPlannerDrone } from "../middleware/plannerControls.js";
import { droneSchema } from "../utils/validationSchemas.js";
// import { protect, restrictTo } from "../middleware/auth.js";

const router = Router();

// router.use(protect); // Secure all drone routes

router.route("/")
  .post(validate(droneSchema), createDrone)
  .get(getAllDrones);

router.route("/:id")
  .get(getDroneById)
  .patch(protectPlannerDrone, updateDrone)
  .delete(protectPlannerDrone, deleteDrone);

router.patch("/:id/status", protectPlannerDrone, updateDrone);

export default router;
