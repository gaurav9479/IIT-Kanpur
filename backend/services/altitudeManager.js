/**
 * altitudeManager.js
 * Manages altitude layer assignment for all active drones.
 * Assigns planner drones to configured cruise lanes with
 * conflict detection and priority-based resolution.
 */

import { ALTITUDE_LANES, VERTICAL_SEPARATION_M } from "../config/safety.config.js";
import logger from "../utils/logger.js";
import { io } from "../server.js";

// ─────────────────────────────────────────────────────────────
// ALTITUDE LAYER DEFINITIONS (meters)
// ─────────────────────────────────────────────────────────────
export const ALTITUDE_LAYERS = [
  { id: "ALT-80",  altitude: 80,  label: "Layer 1 (Low)",    color: "#3b82f6" },
  { id: "ALT-130", altitude: 130, label: "Layer 2 (Mid)",    color: "#22c55e" },
  { id: "ALT-180", altitude: 180, label: "Layer 3 (High)",   color: "#f97316" },
  { id: "ALT-230", altitude: 230, label: "Layer 4 (Very High)", color: "#ef4444" },
  { id: "ALT-280", altitude: 280, label: "Layer 5 (Upper)",  color: "#a855f7" },
  { id: "ALT-330", altitude: 330, label: "Layer 6 (Sub-Strat)", color: "#ec4899" },
  { id: "ALT-380", altitude: 380, label: "Layer 7 (Stratum)", color: "#06b6d4" },
  { id: "ALT-430", altitude: 430, label: "Layer 8 (Ion)",    color: "#8b5cf6" },
  { id: "ALT-480", altitude: 480, label: "Layer 9 (Max)",    color: "#1e293b" },
];

// Minimum vertical separation between drones in the same horizontal vicinity
export { VERTICAL_SEPARATION_M };

// droneLayerMap: droneId → { layerId, altitude, assignedAt }
const droneLayerMap = new Map();

// layerCount: layerId → Set of droneIds
const layerCount = new Map(ALTITUDE_LAYERS.map(l => [l.id, new Set()]));

// Temporary soft blocks for predictive collision avoidance
// Key: timestamp_uuid, Value: { lat, lng, radius, expiry }
const tempBlocks = new Map();


// ─────────────────────────────────────────────────────────────
// PUBLIC API
// ─────────────────────────────────────────────────────────────

/**
 * Assigns the optimal altitude layer to a drone.
 * Picks the least-congested layer starting from lowest.
 * Returns the assigned altitude (meters).
 */
function assignLayer(droneId, lanes = ALTITUDE_LAYERS) {
  // If already assigned, return current
  if (droneLayerMap.has(droneId)) {
    return droneLayerMap.get(droneId).altitude;
  }

  // Pick layer with fewest occupants
  const sorted = ALTITUDE_LAYERS.filter(layer => lanes.some(l => l.altitude === layer.altitude)).sort((a, b) => {
    const countA = layerCount.get(a.id)?.size ?? 0;
    const countB = layerCount.get(b.id)?.size ?? 0;
    return countA - countB;
  });

  const chosen = sorted[0];
  _assign(droneId, chosen);

  logger.info(`[ALT] ${droneId} → ${chosen.label} (${chosen.altitude}m)`);
  return chosen.altitude;
}

/**
 * Escalates a drone to the next available altitude layer.
 * Used during conflict resolution. Returns new altitude or null if at max.
 */
function escalateLayer(droneId) {
  const current = droneLayerMap.get(droneId);
  if (!current) return assignLayer(droneId);

  const currentIndex = ALTITUDE_LAYERS.findIndex(l => l.id === current.layerId);
  if (currentIndex === -1 || currentIndex >= ALTITUDE_LAYERS.length - 1) {
    logger.warn(`[ALT] ${droneId} already at max altitude — cannot escalate further`);
    return null; // No higher layer available
  }

  return changeLayer(droneId, ALTITUDE_LAYERS[currentIndex + 1].altitude);
}

// The engine flies the transition. This reservation represents the target.
function changeLayer(droneId, altitude, reason = "CONFLICT_ESCALATION") {
  const current = droneLayerMap.get(droneId);
  const nextLayer = ALTITUDE_LAYERS.find(layer => layer.altitude === altitude);
  if (!nextLayer) return null;
  _release(droneId);
  _assign(droneId, nextLayer);
  const event = {
    droneId, previousAltitude: current?.altitude, newAltitude: altitude,
    layerId: nextLayer.id, reason, timestamp: new Date(),
  };
  io.to("admin_dashboard").emit("altitude_change", event);
  io.to(`drone_${droneId}`).emit("altitude_change", event);
  io.emit("event_log", {
    message: `Altitude adjustment: ${droneId} → ${altitude}m (${reason})`,
    type: "warning",
  });
  return altitude;
}

/**
 * Releases a drone from its altitude layer (on landing/mission complete).
 */
function releaseLayer(droneId) {
  if (!droneLayerMap.has(droneId)) return;
  const layer = droneLayerMap.get(droneId);
  _release(droneId);
  logger.info(`[ALT] ${droneId} released from ${layer.label}`);
}

/**
 * Returns current altitude assignment for a drone, or null.
 */
function getAssignment(droneId) {
  return droneLayerMap.get(droneId) ?? null;
}

/**
 * Returns a full snapshot of all layer occupancies.
 */
function getLayerSnapshot() {
  const snapshot = {};
  for (const layer of ALTITUDE_LAYERS) {
    snapshot[layer.id] = {
      ...layer,
      drones: [...(layerCount.get(layer.id) ?? [])],
      count: layerCount.get(layer.id)?.size ?? 0,
    };
  }
  return snapshot;
}

function getAltitudeColor(altitude) {
  const layer = ALTITUDE_LAYERS.find(l => l.altitude === altitude);
  return layer ? layer.color : "gray";
}

/**
 * Adds a temporary conflict zone block to force dynamic rerouting.
 * Automatically expires after 20 seconds.
 */
function addTemporaryBlock(lat, lng, radiusMeters) {
  const id = Date.now().toString() + '_' + Math.random().toString(36).substr(2, 5);
  const expiry = Date.now() + 20000; // 20 seconds expiry
  tempBlocks.set(id, { lat, lng, radius: radiusMeters, expiry });
  
  logger.info(`[ALT-BLOCK] Temp restricted zone created at [${lat.toFixed(4)}, ${lng.toFixed(4)}] for 20s`);
  
  // Cleanup timer
  setTimeout(() => {
    tempBlocks.delete(id);
  }, 20000);
}

/**
 * Gets all active temporary blocks.
 */
function getTemporaryBlocks() {
  const now = Date.now();
  const active = [];
  for (const [id, block] of tempBlocks.entries()) {
    if (now > block.expiry) {
      tempBlocks.delete(id);
    } else {
      active.push(block);
    }
  }
  return active;
}

// ─────────────────────────────────────────────────────────────
// PRIVATE HELPERS
// ─────────────────────────────────────────────────────────────
function _assign(droneId, layer) {
  droneLayerMap.set(droneId, {
    layerId:    layer.id,
    altitude:   layer.altitude,
    label:      layer.label,
    assignedAt: Date.now(),
  });
  layerCount.get(layer.id)?.add(droneId);
}

function _release(droneId) {
  const entry = droneLayerMap.get(droneId);
  if (entry) {
    layerCount.get(entry.layerId)?.delete(droneId);
    droneLayerMap.delete(droneId);
  }
}

export default {
  assignLayer,
  assignPlannerLayer: droneId => assignLayer(droneId, ALTITUDE_LANES),
  changeLayer,
  escalateLayer,
  releaseLayer,
  getAssignment,
  getLayerSnapshot,
  getAltitudeColor,
  addTemporaryBlock,
  getTemporaryBlocks,
  ALTITUDE_LAYERS,
  VERTICAL_SEPARATION_M,
};
