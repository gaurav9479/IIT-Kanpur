import Drone from "../models/Drone.model.js";
import distanceCalculator from "../utils/distanceCalculator.js";
import { io } from "../server.js";
import logger from "../utils/logger.js";
import {
    COLLISION_THRESHOLD,
    VERTICAL_BUFFER_M,
    EMERGENCY_BATTERY_THRESHOLD,
    EMERGENCY_HOVER_DURATION_S,
    LOST_LINK_TIMEOUT_S,
    ALTITUDE_LANES,
} from "../config/safety.config.js";

// ─────────────────────────────────────────────
// TAKEOFF & LANDING QUEUES (always separate)
// ─────────────────────────────────────────────
const takeoffQueue = [];
const landingQueue = [];

class CollisionService {
    constructor() {
        this.SAFETY_THRESHOLD = COLLISION_THRESHOLD; // config se (10m)
        this.EMERGENCY_THRESHOLD = 3;
        this.POLL_INTERVAL = 2000;
    }

    // ─────────────────────────────────────────────
    // MONITORING (original + telemetry check added)
    // ─────────────────────────────────────────────
    async startMonitoring() {
        setInterval(async () => {
            await this.checkAllDrones();
            await this.checkTelemetryTimeouts();
        }, this.POLL_INTERVAL);
        console.log("Collision Monitoring Started (2s interval)");
    }

    async checkAllDrones() {
        try {
            const activeDrones = await Drone.find({
                status: { $in: ["delivering", "avoidance"] },
            });

            if (activeDrones.length < 2) return;

            for (let i = 0; i < activeDrones.length; i++) {
                for (let j = i + 1; j < activeDrones.length; j++) {
                    const droneA = activeDrones[i];
                    const droneB = activeDrones[j];

                    // Planner flights use the live trajectory resolver, not DB-only commands.
                    if (droneA.plannerName && droneB.plannerName) continue;
                    const distance = distanceCalculator.calculate3DDistance(
                        { lat: droneA.location.lat, lng: droneA.location.lng, altitude: droneA.altitude ?? 50 },
                        { lat: droneB.location.lat, lng: droneB.location.lng, altitude: droneB.altitude ?? 50 }
                    );

                    if (distance < this.SAFETY_THRESHOLD) {
                        await this.handlePotentialCollision(droneA, droneB, distance);
                    }
                }
            }
        } catch (error) {
            console.error("Collision Check Error:", error.message);
        }
    }

    // ─────────────────────────────────────────────
    // COLLISION HANDLER (original + vertical fix)
    // ─────────────────────────────────────────────
    async handlePotentialCollision(droneA, droneB, distance) {
        let action = "hold_position";
        let type = "collision_warning";

        if (distance < this.EMERGENCY_THRESHOLD) {
            action = "emergency_landing";
            type = "collision_critical";
        } else {
            const verticalDist = Math.abs(
                (droneA.altitude ?? 50) - (droneB.altitude ?? 50)
            );

            if (verticalDist < VERTICAL_BUFFER_M) {
                // Vertical resolution
                const resolution = await this.resolveVerticalConflict(droneA, droneB);
                action = resolution.action;
            } else {
                action = droneA.droneId > droneB.droneId ? "increase_altitude" : "slow_down";
            }
        }

        await Drone.updateMany(
            { droneId: { $in: [droneA.droneId, droneB.droneId] } },
            { status: "avoidance" }
        );

        const alertPayload = {
            type,
            droneA: droneA.droneId,
            droneB: droneB.droneId,
            distance: distance.toFixed(2),
            action,
            timestamp: new Date(),
        };

        io.to("admin_dashboard").emit("collision_alert", alertPayload);
        io.emit(`drone_alert_${droneA.droneId}`, alertPayload);
        io.emit(`drone_alert_${droneB.droneId}`, alertPayload);

        console.warn(`ALERT: ${type} between ${droneA.droneId} and ${droneB.droneId}! Action: ${action}`);
    }

    // ─────────────────────────────────────────────
    // VERTICAL CONFLICT RESOLUTION
    // Higher drone climbs to next altitude lane
    // ─────────────────────────────────────────────
    async resolveVerticalConflict(droneA, droneB) {
        const altA = droneA.altitude ?? 50;
        const altB = droneB.altitude ?? 50;

        const [climber, holder] = altA >= altB
            ? [droneA, droneB]
            : [droneB, droneA];

        const nextLane = ALTITUDE_LANES.find(
            (lane) => lane.altitude > climber.altitude + VERTICAL_BUFFER_M
        );

        if (!nextLane) {
            logger.warn(`[COLLISION] No higher lane for ${climber.droneId} — hovering`);
            await this.triggerHover(climber.droneId, "NO_HIGHER_LANE");
            return { action: "hover", climber: climber.droneId };
        }

        await Drone.updateOne(
            { droneId: climber.droneId },
            { altitude: nextLane.altitude }
        );

        io.to("admin_dashboard").emit("altitude_switch", {
            droneId: climber.droneId,
            newAltitude: nextLane.altitude,
            laneId: nextLane.id,
            timestamp: new Date(),
        });

        logger.info(
            `[COLLISION] Vertical fix: ${climber.droneId} → ${nextLane.altitude}m | ${holder.droneId} holds`
        );

        return {
            action: "altitude_switch",
            climber: climber.droneId,
            newAltitude: nextLane.altitude,
            holder: holder.droneId,
        };
    }

    // ─────────────────────────────────────────────
    // TAKEOFF QUEUE
    // ─────────────────────────────────────────────
    requestTakeoff(droneId, hubId) {
        const hubBusy = takeoffQueue.some((d) => d.hubId === hubId);
        takeoffQueue.push({ droneId, hubId, requestedAt: Date.now() });

        if (hubBusy) {
            logger.info(`[TAKEOFF] Drone ${droneId} queued at hub ${hubId}`);
            io.to("admin_dashboard").emit("takeoff_queued", { droneId, hubId });
            return { status: "QUEUED", position: takeoffQueue.length };
        }

        logger.info(`[TAKEOFF] Drone ${droneId} cleared for takeoff at ${hubId}`);
        return { status: "CLEARED" };
    }

    completeTakeoff(droneId) {
        const idx = takeoffQueue.findIndex((d) => d.droneId === droneId);
        if (idx !== -1) takeoffQueue.splice(idx, 1);
        logger.info(`[TAKEOFF] Drone ${droneId} airborne`);
    }

    // ─────────────────────────────────────────────
    // LANDING QUEUE
    // ─────────────────────────────────────────────
    /**
     * REQUEST LANDING
     * Multi-drone landing support (3 pads per hub).
     */
    requestLanding(droneId, locationId, isEmergency = false, padCount = 3, departure = false) {
        // A previous pickup must never keep a drone queued at the next stop.
        const previous = landingQueue.findIndex(d => d.droneId === droneId && d.locationId !== locationId);
        if (previous !== -1) landingQueue.splice(previous, 1);
        
        // Add to queue if not already present
        const existing = landingQueue.find(d => d.droneId === droneId);
        if (!existing) {
            const entry = { droneId, locationId, isEmergency, departure, timestamp: Date.now() };
            // Returning flights precede queued launches, but never preempt the pad user.
            const queuedLaunch = landingQueue.filter(d => d.locationId === locationId)
                .slice(padCount).find(d => d.departure);
            if (isEmergency) landingQueue.unshift(entry);
            else if (!departure && queuedLaunch) landingQueue.splice(landingQueue.indexOf(queuedLaunch), 0, entry);
            else landingQueue.push(entry);
        }

        // Get all drones queued for THIS specific location
        const queueForLoc = landingQueue.filter(d => d.locationId === locationId);
        const position = queueForLoc.findIndex(d => d.droneId === droneId);
        
        const isCleared = position >= 0 && position < padCount;

        return {
            status: isCleared ? "CLEARED" : "HOLDING",
            position: position + 1,
            totalInQueue: queueForLoc.length,
            padsAvailable: Math.max(0, padCount - queueForLoc.length)
        };
    }


    releaseDroneQueues(droneId) {
        for (const queue of [takeoffQueue, landingQueue]) {
            for (let i = queue.length - 1; i >= 0; i--) {
                if (queue[i].droneId === droneId) queue.splice(i, 1);
            }
        }
    }

    async completeLanding(droneId) {
        const idx = landingQueue.findIndex(d => d.droneId === droneId);
        if (idx !== -1) {
            const entry = landingQueue[idx];
            landingQueue.splice(idx, 1);
            logger.info(`[LANDING] ${droneId} completed landing at ${entry.locationId}. Pads remaining: ${3 - landingQueue.filter(d => d.locationId === entry.locationId).length}`);
        }
        this.releaseDroneQueues(droneId);
        await Drone.updateOne({ droneId }, { status: "idle", altitude: 0 });
    }


    // ─────────────────────────────────────────────
    // EMERGENCY PROTOCOLS
    // ─────────────────────────────────────────────
    async triggerHover(droneId, reason = "MANUAL") {
        await Drone.updateOne({ droneId }, { status: "hovering" });

        const payload = {
            droneId,
            action: "HOVER",
            reason,
            triggeredAt: new Date(),
        };

        io.to("admin_dashboard").emit("drone_hover", payload);
        io.emit(`drone_alert_${droneId}`, payload);
        logger.warn(`[HOVER] Drone ${droneId} hovering — reason: ${reason}`);
        return payload;
    }

    async handleLostLink(droneId) {
        await Drone.updateOne({ droneId }, { status: "emergency_hover" });

        const payload = {
            droneId,
            action: "HOVER_THEN_RTH",
            hoverDuration: EMERGENCY_HOVER_DURATION_S,
            triggeredAt: new Date(),
        };

        io.to("admin_dashboard").emit("collision_alert", {
            type: "lost_link", ...payload,
        });

        logger.error(`[EMERGENCY] Lost link: ${droneId} — hover ${EMERGENCY_HOVER_DURATION_S}s then RTH`);
        return payload;
    }

    async handleLowBattery(droneId, battery, nearestHub) {
        if (battery > EMERGENCY_BATTERY_THRESHOLD) return null;

        await Drone.updateOne({ droneId }, { status: "emergency_landing" });

        // Use unified requestLanding with emergency flag
        this.requestLanding(droneId, nearestHub, true);

        const payload = {
            droneId,
            action: "PRIORITY_LANDING",
            battery,
            hubId: nearestHub,
            triggeredAt: new Date(),
        };

        io.to("admin_dashboard").emit("collision_alert", {
            type: "low_battery_emergency", ...payload,
        });

        logger.error(`[EMERGENCY] Low battery: ${droneId} at ${battery}% — priority landing`);
        return payload;
    }

    // ─────────────────────────────────────────────
    // TELEMETRY TIMEOUT CHECK (every tick)
    // ─────────────────────────────────────────────
    async checkTelemetryTimeouts() {
        try {
            const cutoff = new Date(Date.now() - LOST_LINK_TIMEOUT_S * 1000);

            const timedOut = await Drone.find({
                status: { $in: ["delivering", "avoidance"] },
                lastTelemetry: { $lt: cutoff },
            });

            for (const drone of timedOut) {
                await this.handleLostLink(drone.droneId);
            }
        } catch (err) {
            logger.error(`[TELEMETRY] Timeout check failed: ${err.message}`);
        }
    }

    // ─────────────────────────────────────────────
    // UTIL: Snapshots for dashboard (Member 4)
    // ─────────────────────────────────────────────
    getTakeoffQueue() { return [...takeoffQueue]; }
    getLandingQueue() { return [...landingQueue]; }
}

export default new CollisionService();
