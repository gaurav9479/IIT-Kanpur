/**
 * drone3DService.js
 * Time-based 3D drone movement engine with battery management.
 */

import { io } from "../server.js";
import Drone from "../models/Drone.model.js";
import logger from "../utils/logger.js";
import altitudeManager from "./altitudeManager.js";
import { ALTITUDE_LANES, HORIZONTAL_SEPARATION_M, VERTICAL_SEPARATION_M } from "../config/safety.config.js";
import aiService from "./ai.service.js";
import safetyService from "./safety.service.js";
import collisionService from "./collision.service.js";
import { droneStateMap, flightControls, clearForLayerChange } from "./predictiveCollision.js";

// ─────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────
const DEFAULT_SPEED_MPS      = 10;       
const TICK_MS                = 1000;     
const EARTH_RADIUS_M         = 6_371_000;
const BATTERY_DRAIN_PER_M    = 0.09;    
const BATTERY_LOW_THRESHOLD  = 15;      
const CHARGE_DURATION_S      = 3600;    
const CHARGE_RATE_PER_S      = 100 / CHARGE_DURATION_S;

const POWER_STATION = { lat: 26.5090, lng: 80.2375, alt: 0 };

// Map of droneId → active simulation state
const activeMissions = new Map();
// Alert de-spamming cache: droneId_type → lastTimestamp
const alertCache = new Map();

function shouldAlert(droneId, type) {
  const key = `${droneId}_${type}`;
  const now = Date.now();
  if (alertCache.has(key) && now - alertCache.get(key) < 10000) return false;
  alertCache.set(key, now);
  return true;
}

// ─────────────────────────────────────────────────────────────
// GEOMETRY UTILITIES
// ─────────────────────────────────────────────────────────────

function haversineM(p1, p2) {
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(p2.lat - p1.lat);
  const dLng = toRad(p2.lng - p1.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(p1.lat)) * Math.cos(toRad(p2.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

function segmentLength3D(p1, p2) {
  const h = haversineM(p1, p2);
  const v = Math.abs((p2.alt ?? p2.z ?? 80) - (p1.alt ?? p1.z ?? 80));
  return Math.sqrt(h ** 2 + v ** 2);
}

function interpolate3DPath(waypoints, elapsedMetres, length) {
  let accumulated = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const p1 = waypoints[i];
    const p2 = waypoints[i + 1];
    const segLen = segmentLength3D(p1, p2);
    if (segLen === 0) continue;
    if (accumulated + segLen >= elapsedMetres) {
      const t = (elapsedMetres - accumulated) / segLen;
      return {
        lat: p1.lat + (p2.lat - p1.lat) * t,
        lng: p1.lng + (p2.lng - p1.lng) * t,
        alt: (p1.z ?? p1.alt ?? 80) + ((p2.z ?? p2.alt ?? 80) - (p1.z ?? p1.alt ?? 80)) * t,
        phase: p1.phase || p2.phase || "delivering",
        segmentIndex: i,
        remainingMetres: length - elapsedMetres,
        totalMetres: length,
      };
    }
    accumulated += segLen;
  }
  const last = waypoints[waypoints.length - 1];
  return {
    lat: last.lat, lng: last.lng, alt: last.z ?? last.alt ?? 0,
    phase: last.phase || "landed", segmentIndex: waypoints.length - 1,
    remainingMetres: 0, totalMetres: length,
  };
}

function totalPathLength(waypoints) {
  let total = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    total += segmentLength3D(waypoints[i], waypoints[i + 1]);
  }
  return total;
}

function getFriendlyStatus(phase) {
  const p = (phase || "").toLowerCase();
  if (p.includes("loading") || p.includes("pickup")) return "picking up";
  if (p.includes("delivery") || p.includes("active")) return "delivering";
  if (p.includes("rth") || p.includes("returning") || p.includes("final") || p.includes("landed")) return "delivered";
  return "delivering";
}

function buildDroneState3D(droneId, pos, speed, missionState, battery, status = "delivering", phase = "delivery") {
  const totalM  = missionState.totalMetres;
  const remainM = Math.max(0, pos.remainingMetres ?? 0);
  const etaSeconds = speed > 0 ? Math.round(remainM / speed) : 0;
  
  // Calculate heading based on previous position if available
  let heading = 0;
  const prevState = droneStateMap.get(droneId);
  if (prevState && (prevState.lat !== pos.lat || prevState.lng !== pos.lng)) {
      const toRad = (deg) => (deg * Math.PI) / 180;
      const toDeg = (rad) => (rad * 180) / Math.PI;
      const lat1 = toRad(prevState.lat);
      const lat2 = toRad(pos.lat);
      const dLng = toRad(pos.lng - prevState.lng);
      const y = Math.sin(dLng) * Math.cos(lat2);
      const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
      heading = (toDeg(Math.atan2(y, x)) + 360) % 360;
  } else if (prevState) {
      heading = prevState.heading; // Maintain heading if hovering
  }

  return {
    id: droneId, droneId, lat: +pos.lat.toFixed(6), lng: +pos.lng.toFixed(6), alt: +pos.alt.toFixed(1),
    speed, status, phase, batteryLevel: +battery.toFixed(1), timestamp: Date.now(),
    heading: +heading.toFixed(2),
    altColor: altitudeManager.getAltitudeColor(Math.round(pos.alt / 10) * 10),
    etaSeconds, etaLabel: etaSeconds > 0 ? `${Math.ceil(etaSeconds / 60)}min ${etaSeconds % 60}s` : "Arriving",
    distanceRemaining: +remainM.toFixed(1), progressPct: totalM > 0 ? +(((totalM - remainM) / totalM) * 100).toFixed(1) : 100,
  };
}

// ─────────────────────────────────────────────────────────────
// CHARGING
// ─────────────────────────────────────────────────────────────
function startChargingCycle(droneId, batteryAtArrival, labels) {
  return new Promise((resolve, reject) => {
    const charging = { cancelled: false, pending: null, cancel: () => resolve(null) };
    let battery = batteryAtArrival;
    let elapsed = 0;
    const totalTime = CHARGE_DURATION_S;
    const chargeTicker = setInterval(() => {
      if (charging.pending || charging.cancelled) return;
      charging.pending = (async () => {
      elapsed += 1;
      battery = Math.min(100, batteryAtArrival + elapsed * CHARGE_RATE_PER_S);
      const state = {
        ...labels,
        droneId, lat: POWER_STATION.lat, lng: POWER_STATION.lng, alt: POWER_STATION.alt,
        speed: 0, heading: 0, status: "charging", batteryLevel: +battery.toFixed(1), timestamp: Date.now(),
      };
      
      droneStateMap.set(droneId, state);
      
      io.to("admin_dashboard").emit("drone_position_3d", state);
      io.to(`drone_${droneId}`).emit("drone_position_3d", state);
      
      await Drone.updateOne({ droneId }, { status: "charging", batteryLevel: +battery.toFixed(1) });
      if (elapsed >= totalTime) {
        clearInterval(chargeTicker);
        activeMissions.delete(droneId);
        resolve(100);
      }
      })().catch(error => {
        clearInterval(chargeTicker);
        activeMissions.delete(droneId);
        reject(error);
      }).finally(() => { charging.pending = null; });
    }, TICK_MS);
    charging.ticker = chargeTicker;
    activeMissions.set(droneId, charging);
  });
}

function buildDetourToPowerStation(currentPos, safeAlt = 80) {
  return [
    { lat: currentPos.lat, lng: currentPos.lng, alt: safeAlt },
    { lat: POWER_STATION.lat, lng: POWER_STATION.lng, alt: safeAlt },
    { ...POWER_STATION },
  ];
}

// ─────────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────────
async function startDrone3D(droneId, path3D, speedMps = DEFAULT_SPEED_MPS, onComplete = null, initialBattery = 100, payload = 1.0, drainMultiplier = 1.0, onError = null, chargingDetour = false) {
  if (activeMissions.has(droneId)) stopDrone3D(droneId);
  const flight = { cancelled: false, pending: null, lastState: null };
  activeMissions.set(droneId, flight);
  const drone = await Drone.findOne({ droneId });
  if (flight.cancelled) return;
  const labels = { plannerName: drone?.plannerName, displayName: drone?.displayName };
  let assignedAlt = drone?.operatingAltitude || altitudeManager.assignLayer(droneId);
  let normPath = path3D.map(wp => ({ lat: wp.lat, lng: wp.lng, alt: wp.alt ?? wp.z ?? assignedAlt, phase: wp.phase }));
  let pathLenM = totalPathLength(normPath);
  let elapsedMetres = 0;
  let battery = initialBattery;
  let divertedToCharge = false;

  let drainPerM = BATTERY_DRAIN_PER_M * drainMultiplier;
  try {
    const ml = await aiService.predictBatteryDrain({ distance: pathLenM/1000, batteryLevel: battery, payload, windSpeed: 5.0, droneSpeed: speedMps*3.6 });
    if (ml?.drainPerKm) drainPerM = (ml.drainPerKm / 1000) * drainMultiplier;
  } catch (_) {}
  if (flight.cancelled) return;

  const startTime = Date.now();
  let lastTick = startTime;
  let travelled = 0;
  let holdUntil = 0;
  let pad = null;
  let reachedPad = false;
  let waitingForPad = false;
  let pos = interpolate3DPath(normPath, 0, pathLenM);

  // Rebase on the exact current position. A vertical segment costs time and
  // battery, and ground waypoints stay at zero for pickup, drop and landing.
  const controls = {
    canAdjust() {
      const next = normPath[pos.segmentIndex + 1];
      return !flight.cancelled && !pad && pos.alt === assignedAlt &&
        next?.alt === assignedAlt && pos.remainingMetres > 0;
    },
    planLayer(target) {
      if (!this.canAdjust()) return null;
      const start = { lat: pos.lat, lng: pos.lng, alt: pos.alt, phase: "Adjusting altitude" };
      const path = [start, { ...start, alt: target, phase: pos.phase },
        ...normPath.slice(pos.segmentIndex + 1).map(wp => wp.alt > 0 ? { ...wp, alt: target } : wp)];
      return { path, length: totalPathLength(path) };
    },
    project(seconds, plan) {
      if (waitingForPad) return pos;
      const delay = Math.max(0, (holdUntil - Date.now()) / 1000);
      const distance = Math.max(0, seconds - delay) * speedMps;
      const ahead = plan
        ? interpolate3DPath(plan.path, distance, plan.length)
        : interpolate3DPath(normPath, elapsedMetres + distance, pathLenM);
      return ahead.remainingMetres > 0 ? ahead : null;
    },
    applyLayer(plan, target, reason) {
      altitudeManager.changeLayer(droneId, target, reason);
      travelled += elapsedMetres;
      elapsedMetres = 0;
      normPath = plan.path;
      pathLenM = plan.length;
      assignedAlt = target;
      pos = interpolate3DPath(normPath, 0, pathLenM);
      holdUntil = 0;
    },
    hold(until) { holdUntil = Math.max(holdUntil, until); },
  };
  flightControls.set(droneId, controls);

  const tick = async () => {
    const now = Date.now();
    const deltaM = Math.min(2, (now - lastTick) / 1000) * speedMps;
    lastTick = now;

    // One physical coordinate can only service one planner flight at a time.
    // Reserve before descent and release after flying away from each stop.
    if (pad && haversineM(pos, pad) < 1) reachedPad = true;
    if (pad && reachedPad && !waitingForPad && haversineM(pos, pad) > 30) {
      collisionService.releaseDroneQueues(droneId);
      pad = null;
      reachedPad = false;
    }
    if (!pad && drone?.plannerName && pos.alt === 0 && elapsedMetres === 0) pad = pos;
    if (!pad) {
      // Only reserve on the final approach, never from a nearby passing leg.
      for (let i = pos.segmentIndex + 1, remaining = 0; i < normPath.length; i++) {
        const wp = normPath[i];
        remaining += haversineM(i === pos.segmentIndex + 1 ? pos : normPath[i - 1], wp);
        if (remaining > 80) break;
        if (wp.alt === 0) { pad = wp; break; }
      }
    }
    if (pad) {
      const locId = `${pad.lat.toFixed(4)}_${pad.lng.toFixed(4)}`;
      waitingForPad = collisionService.requestLanding(droneId, locId, false, 1, pos.alt === 0).status === "HOLDING";
    }
    let holding = waitingForPad || now < holdUntil;
    const nextDistance = Math.min(pathLenM, elapsedMetres + deltaM);
    const proposed = interpolate3DPath(normPath, nextDistance, pathLenM);
    // Between prediction sweeps, stop an advancing drone before it closes
    // the last gap. Always permit a separating move or vertical escape.
    if (!holding && proposed.alt > 0) {
      for (const [otherId, other] of droneStateMap) {
        if (otherId === droneId || other.alt <= 0) continue;
        const verticalGap = Math.abs(other.alt - proposed.alt);
        if (verticalGap >= VERTICAL_SEPARATION_M) continue;
        const gap = haversineM(proposed, other);
        if (gap < HORIZONTAL_SEPARATION_M &&
            (gap < haversineM(pos, other) || verticalGap < Math.abs(other.alt - pos.alt))) {
          holding = true;
          break;
        }
      }
    }
    if (!holding) {
      battery = Math.max(0, battery - (nextDistance - elapsedMetres) * drainPerM);
      elapsedMetres = nextDistance;
      pos = proposed;
    }
    const status = holding ? "hovering" : getFriendlyStatus(pos.phase);
    const phase = waitingForPad ? "queue" : holding ? "Conflict hold" : pos.phase;
    const state = buildDroneState3D(droneId, pos, holding ? 0 : speedMps,
      { totalMetres: travelled + pathLenM }, battery, status, phase);
    Object.assign(state, labels, { targetAltitude: assignedAlt });
    droneStateMap.set(droneId, state);
    io.to("admin_dashboard").emit("drone_position_3d", state);
    io.to(`drone_${droneId}`).emit("drone_position_3d", state);

    if (now - startTime >= 5000 && !holding && controls.canAdjust()) {
      const snapshot = aiService.currentLaneSnapshot();
      if (snapshot && snapshot !== flight.lastLaneSnapshot) {
        flight.lastLaneSnapshot = snapshot;
        const lane = aiService.laneAtAltitude(snapshot, pos.alt);
        const next = ALTITUDE_LANES.find(l => l.altitude > assignedAlt);
        if (lane?.congestion_level === "high" && next) {
          const plan = controls.planLayer(next.altitude);
          if (plan && clearForLayerChange(droneId, plan)) controls.applyLayer(plan, next.altitude, "CONGESTION");
        }
      }
    }

    // 🛡️ SAFETY CHECKS
    const violation = state.alt > 10 ? safetyService.isInsideNFZ({ lat: state.lat, lng: state.lng }) : null;
    if (violation && shouldAlert(droneId, "NFZ")) {
      io.emit("event_log", { message: `🚨 NFZ: ${droneId} in ${violation}`, type: "error" });
    }

    // Proximity
    for (const [otherId, otherMission] of activeMissions.entries()) {
      if (otherId === droneId) continue;
      const other = otherMission.lastState;
      if (!other) continue;
      const d2 = safetyService.getDistance(state, other);
      if (d2 < 50 && Math.abs(state.alt - other.alt) < VERTICAL_SEPARATION_M && shouldAlert(droneId, `PROX_${otherId}`)) {
        io.emit("event_log", { message: `⚠️ PROXIMITY: ${droneId} ↔ ${otherId} (${d2.toFixed(0)}m)`, type: "warning" });
      }
    }

    if (flight.cancelled) return;
    flight.lastState = state;
    await Drone.updateOne({ droneId }, { location: { lat: state.lat, lng: state.lng }, altitude: state.alt, operatingAltitude: assignedAlt, batteryLevel: state.batteryLevel, status });
    if (flight.cancelled) return;

    if (holding) return;
    if (!chargingDetour && !divertedToCharge && battery < BATTERY_LOW_THRESHOLD && pos.remainingMetres > 0) {
      divertedToCharge = true;
      clearInterval(ticker);
      const detour = buildDetourToPowerStation(pos, assignedAlt);
      await startDrone3D(droneId, detour, speedMps, async () => {
        const full = await startChargingCycle(droneId, battery, labels);
        if (full === null) return; // Cancelled while charging.
        const remainingPath = [{ ...POWER_STATION, alt: assignedAlt }, ...normPath.slice(pos.segmentIndex + 1)];
        await startDrone3D(droneId, remainingPath, speedMps, onComplete, full, payload, drainMultiplier, onError);
      }, battery, payload, drainMultiplier, onError, true);
      return;
    }

    if (pos.remainingMetres <= 0) {
      clearInterval(ticker);
      flightControls.delete(droneId);
      droneStateMap.delete(droneId);
      altitudeManager.releaseLayer(droneId);
      await collisionService.completeLanding(droneId);
      if (flight.cancelled) return;
      if (onComplete) await onComplete(droneId);
      if (activeMissions.get(droneId) === flight) activeMissions.delete(droneId);
    }
  };

  const ticker = setInterval(() => {
    if (flight.pending || flight.cancelled) return;
    flight.pending = tick().catch(async error => {
      stopDrone3D(droneId);
      logger.error(`[3D] ${droneId} stopped: ${error.message}`);
      if (onError) await onError(droneId);
    }).catch(error => logger.error(`[3D] Failed to record stopped mission: ${error.message}`))
      .finally(() => { flight.pending = null; });
  }, TICK_MS);
  flight.ticker = ticker;
}

function stopDrone3D(droneId) {
  const m = activeMissions.get(droneId);
  if (m) {
    m.cancelled = true;
    clearInterval(m.ticker);
    m.cancel?.();
    activeMissions.delete(droneId);
    flightControls.delete(droneId);
    collisionService.releaseDroneQueues(droneId);
    droneStateMap.delete(droneId);
    altitudeManager.releaseLayer(droneId);
    return m.pending;
  }
  return null;
}

export default { startDrone3D, stopDrone3D, haversineM, POWER_STATION, BATTERY_LOW_THRESHOLD };
