import { Router } from "express";
import { recordTelemetry } from "../controllers/telemetry.controller.js";

import validate from "../middleware/validate.js";
import { protectPlannerDrone } from "../middleware/plannerControls.js";
import { telemetrySchema } from "../utils/validationSchemas.js";

const router = Router();

router.route("/").post(validate(telemetrySchema), protectPlannerDrone, recordTelemetry);

export default router;
