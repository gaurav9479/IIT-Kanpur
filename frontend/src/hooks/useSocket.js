/**
 * useSocket.js — Custom React hook for all Socket.io communication.
 * Connects to backend, emits "join_admin", and distributes all events to state.
 */

import { useState, useEffect, useMemo, useRef } from 'react';
import { io } from 'socket.io-client';
import axios from 'axios';
import { SOCKET_URL, API_URL } from '../config/mapConfig';

const MAX_ALERTS    = 20;
const MAX_EVENT_LOG = 50;

export function useSocket({ liveOnly = false } = {}) {
    const [drones,    setDrones]    = useState({}); // { droneId: telemetryPayload }
    const [alerts,    setAlerts]    = useState([]); // Last 20 safety alerts
    const [eventLog,  setEventLog]  = useState([]); // Last 50, newest first
    const [gridData,  setGridData]  = useState([]); // 100x100 congestion cells
    const [warningDrones, setWarningDrones] = useState(new Set()); // Set of droneIds with active warnings
    const [connected, setConnected] = useState(false);
    const socketRef = useRef(null);

    // --- Helper to add/remove warning drones ---
    const triggerWarning = (droneId) => {
      setWarningDrones(prev => {
        const next = new Set(prev);
        next.add(droneId);
        return next;
      });
      // Clear after 10s
      setTimeout(() => {
        setWarningDrones(prev => {
          const next = new Set(prev);
          next.delete(droneId);
          return next;
        });
      }, 10000);
    };

    useEffect(() => {
        const socket = io(SOCKET_URL, { 
          transports: ['polling', 'websocket'],
          reconnection: true,
          reconnectionAttempts: 10,
          timeout: 20000 
        });
        socketRef.current = socket;

        // --- Connection Events ---
        socket.on('connect', () => {
            setConnected(true);
            socket.emit('join_admin'); 
            fetchInitialState();
        });

        // --- Fetch Initial State ---
        const fetchInitialState = async () => {
            try {
                const res = await axios.get(`${API_URL}/drones`);
                const droneMap = {};
                if (res.data && res.data.data) {
                    res.data.data.forEach(d => {
                        droneMap[d.droneId] = {
                            ...d, lat: d.location?.lat, lng: d.location?.lng,
                            alt: ['idle', 'grounded'].includes(d.status) ? 0 : (d.altitude ?? d.operatingAltitude),
                        };
                    });
                    setDrones(prev => {
                        const next = { ...prev };
                        for (const [id, drone] of Object.entries(droneMap)) {
                            // A REST snapshot can lag live telemetry. Terminal states
                            // are authoritative; keep newer live positions otherwise.
                            next[id] = ['idle', 'grounded'].includes(drone.status)
                                ? { ...prev[id], ...drone }
                                : { ...drone, ...prev[id], plannerName: drone.plannerName, displayName: drone.displayName };
                        }
                        return next;
                    });
                }
            } catch (err) {
                console.error("Failed to fetch initial drones:", err);
            }
        };
        fetchInitialState();
        socket.on('drone_updated', data => {
            if (!data?.droneId) return;
            setDrones(prev => ({ ...prev, [data.droneId]: {
                ...prev[data.droneId], ...data,
                lat: data.location?.lat, lng: data.location?.lng,
                alt: ['idle', 'grounded'].includes(data.status) ? 0 : (data.altitude ?? data.operatingAltitude),
            } }));
        });
        socket.on('planner_quota_changed', () => window.dispatchEvent(new Event('planner-quota-changed')));

        socket.on('disconnect', () => {
            setConnected(false);
        });

        // --- Event: telemetry_update (legacy simulation) ---
        socket.on('telemetry_update', (data) => {
            setDrones(prev => ({ ...prev, [data.droneId]: { ...prev[data.droneId], ...data } }));
        });

        // --- Event: drone_position_3d (primary 3D simulation engine) ---
        // This is what drone3DService emits every second — must be mapped into drones state
        socket.on('drone_position_3d', (data) => {
            if (!data?.droneId) return;
            setDrones(prev => ({ ...prev, [data.droneId]: { ...prev[data.droneId], ...data } }));
        });

        // --- Event: scenario_reset — clear stale drone markers ---
        socket.on('scenario_reset', () => {
            setDrones({});
            setAlerts([]);
            fetchInitialState(); // re-fetch reset drone list from DB
        });

        // --- Event: grid_update ---
        socket.on('grid_update', (data) => {
            setGridData(Array.isArray(data) ? data : []);
        });

        // --- Event: safety_alert ---
        socket.on('safety_alert', (alert) => {
            setAlerts(prev => [
                { ...alert, timestamp: new Date().toISOString() },
                ...prev
            ].slice(0, MAX_ALERTS));
        });

        // --- 🆕 3D Collision Monitoring ---
        socket.on('collision_warning_3d', (data) => {
            triggerWarning(data.droneA);
            triggerWarning(data.droneB);
            setAlerts(prev => [
                { 
                  type: 'collision_warning', 
                  severity: data.severity,
                  droneId: data.droneA, // Primary drone
                  droneB: data.droneB,
                  proximityAlerts: [{ otherDroneId: data.droneB, distance: data.distanceTotal }],
                  action: data.resolution?.action || 'Automatic Avoidance',
                  timestamp: data.timestamp || new Date().toISOString() 
                },
                ...prev
            ].slice(0, MAX_ALERTS));
        });

        // --- 🆕 NFZ Violation Monitoring ---
        socket.on('nfz_violation', (data) => {
            triggerWarning(data.droneId);
            setAlerts(prev => [
                { 
                  type: 'nfz_violation', 
                  nfzViolation: true,
                  droneId: data.droneId,
                  message: `Unauthorized entry: ${data.nfzName}`,
                  action: 'Emergency Hover Initiated',
                  timestamp: data.timestamp || new Date().toISOString() 
                },
                ...prev
            ].slice(0, MAX_ALERTS));
        });

        // --- Event: event_log ---
        socket.on('event_log', (entry) => {
            setEventLog(prev => [
                { ...entry, timestamp: new Date().toISOString() },
                ...prev
            ].slice(0, MAX_EVENT_LOG));
        });

        return () => {
            socket.off('connect');
            socket.off('disconnect');
            socket.off('telemetry_update');
            socket.off('drone_position_3d');
            socket.off('drone_updated');
            socket.off('planner_quota_changed');
            socket.off('scenario_reset');
            socket.off('grid_update');
            socket.off('safety_alert');
            socket.off('collision_warning_3d');
            socket.off('nfz_violation');
            socket.off('event_log');
            socket.disconnect();
        };
    }, []);

    // Seeded fleet records may still say "delivering" long after a demo ends.
    // Show all planners' active flights, including the return leg ("delivered").
    const visibleDrones = useMemo(() => {
        if (!liveOnly) return drones;
        return Object.fromEntries(Object.entries(drones).filter(([, drone]) =>
            drone.plannerName && drone.status !== 'idle' && drone.status !== 'grounded'
        ));
    }, [drones, liveOnly]);

    return { drones: visibleDrones, alerts, eventLog, gridData, warningDrones, connected };
}
