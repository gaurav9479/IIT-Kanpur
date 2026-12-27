import { io } from "../server.js";
import { ALTITUDE_LANES } from "../config/safety.config.js";
import { haversineDistance } from "../utils/trajectoryMath.js";
import { VERTICAL_SEPARATION_M } from "./altitudeManager.js";

// Keep live telemetry separate from the controls owned by the simulation timers.
export const droneStateMap = new Map();
export const flightControls = new Map();

const HORIZON_S = 15;
const HORIZONTAL_M = 25;

function forecast(control, plan) {
  return Array.from({ length: HORIZON_S + 1 }, (_, t) => control.project(t, plan));
}

function conflict(a, b) {
  for (let t = 0; t <= HORIZON_S; t++) {
    const p = a[t], q = b[t];
    if (!p || !q || Math.abs(p.alt - q.alt) >= VERTICAL_SEPARATION_M) continue;
    const distance = haversineDistance(p, q);
    if (distance >= HORIZONTAL_M) continue;
    // A pad departure must be able to clear its queue. Holding an aircraft
    // that is already moving away can pin the whole queue in place.
    if (a[0] && b[0] && a[1] && b[1] && Math.abs(a[0].alt - b[0].alt) < VERTICAL_SEPARATION_M &&
        haversineDistance(a[1], b[1]) > haversineDistance(a[0], b[0]) + 1 &&
        distance >= haversineDistance(a[0], b[0])) continue;
    return t;
  }
  return null;
}

// Congestion is advisory. Never turn it into a maneuver through occupied airspace.
export function clearForLayerChange(id, plan) {
  const projected = forecast(flightControls.get(id), plan);
  for (const [otherId, other] of flightControls) {
    if (otherId !== id && conflict(projected, forecast(other)) !== null) return false;
  }
  return true;
}

// Check the climb/descent and the new cruise segment against the entire fleet.
// Only adjacent lanes are reachable in a single maneuver.
function tryLayer(flight, otherFlight, fleet, now) {
  const { control, state } = flight;
  for (const delta of [VERTICAL_SEPARATION_M, -VERTICAL_SEPARATION_M]) {
    const target = state.alt + delta;
    if (!ALTITUDE_LANES.some(lane => lane.altitude === target)) continue;
    const plan = control.planLayer(target);
    if (!plan) continue;
    const projected = forecast(control, plan);
    // For an imminent encounter, pause the other aircraft while this one
    // moves vertically. Otherwise the moving aircraft could reach the climb.
    const immediate = conflict(projected, otherFlight.path) !== null;
    if (immediate && !otherFlight.control.canAdjust()) continue;
    if (immediate && Math.abs(otherFlight.state.alt - target) < VERTICAL_SEPARATION_M) continue;
    if (fleet.some(other => other !== flight && other !== otherFlight && conflict(projected, other.path) !== null)) continue;
    if (immediate) {
      otherFlight.control.hold(now + 6000);
      otherFlight.path = forecast(otherFlight.control);
    }
    control.applyLayer(plan, target, "CONFLICT_AVOIDANCE");
    flight.path = projected;
    return true;
  }
  return false;
}

export function checkPredictiveCollision() {
  const now = Date.now();
  const fleet = [];
  for (const [id, control] of flightControls) {
    const state = droneStateMap.get(id);
    if (!state || state.alt <= 0 || now - state.timestamp > 3000) continue;
    fleet.push({ id, state, control, path: forecast(control) });
  }

  // Stable priority. Update forecasts immediately so later pairs see earlier decisions.
  fleet.sort((a, b) => a.id.localeCompare(b.id));
  const adjusted = new Set();
  for (let i = 0; i < fleet.length; i++) {
    for (let j = i + 1; j < fleet.length; j++) {
      const a = fleet[i], b = fleet[j];
      const t = conflict(a.path, b.path);
      if (t === null) continue;
      const p = a.path[t], q = b.path[t];
      const candidates = [b, a].filter(f => !adjusted.has(f) && f.control.canAdjust());
      if (!candidates.length) continue;
      let resolver = candidates.find(f => tryLayer(f, f === a ? b : a, fleet, now));
      const action = resolver ? "ALTITUDE" : "HOVER";
      if (!resolver) {
        // Hold real route progress, then reassess on the next sweep.
        resolver = candidates[0];
        resolver.control.hold(now + 2200);
        resolver.path = forecast(resolver.control);
      }
      adjusted.add(resolver);
      const remaining = action === "HOVER" ? conflict(a.path, b.path) : null;
      if (remaining !== null && remaining <= 2) {
        const other = resolver === a ? b : a;
        if (other.control.canAdjust()) {
          other.control.hold(now + 2200);
          other.path = forecast(other.control);
          adjusted.add(other);
        }
      }
      io.to("admin_dashboard").emit("predictive_warning", {
        type: t <= 4 ? "CRITICAL" : t <= 9 ? "MODERATE" : "EARLY",
        drone1: resolver.id, drone2: resolver === a ? b.id : a.id,
        timeToConflict: t, resolutionAction: action, timestamp: now,
        conflictPoint: { lat: (p.lat + q.lat) / 2, lng: (p.lng + q.lng) / 2, alt: p.alt },
      });
    }
  }
}
