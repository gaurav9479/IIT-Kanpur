import express from "express";
import { protectPlannerDrone } from "../middleware/plannerControls.js";
import {
    getGridPath,
    get3DRoute,
    releaseMission,
    getOccupancy,
} from "../controllers/navigation.controller.js";
// import { protect, adminOnly } from "../middleware/auth.js";

const router = express.Router();

// ── EXISTING (tutorial) ───────────────────────
router.post("/grid-path", getGridPath);

// ── MEMBER 2 ADDITIONS (production) ──────────
router.post("/route", get3DRoute);
router.post("/release", protectPlannerDrone, releaseMission);
router.get("/occupancy", getOccupancy);

export default router;
