import { Router } from "express";
import { runScenario, resetEnvironment } from "../controllers/scenario.controller.js";
import { requireDemoControls } from "../middleware/plannerControls.js";

const router = Router();
router.use(requireDemoControls);

router.post("/run/:name", runScenario);
router.post("/reset", resetEnvironment);

export default router;
