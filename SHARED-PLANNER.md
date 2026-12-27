# Shared anonymous mission planning

Open `/planner`, enter a username, select a pickup and destination, and deploy.
No login or fleet seeding is required. Each dispatch creates a drone with a UUID
and a display label such as `Gaurav · Drone 1`. Duplicate usernames are allowed;
UUIDs distinguish their drones. The shared map shows all active planner drones.

Each public IP can hold 20 active routes, including pending dispatches and
charging flights. Five distinct IPs can therefore run 100 drones. Changing a
username, refreshing, opening a new tab, or closing the browser does not free
slots. Completed routes, cancellation, and failed dispatches free their slots.
Cancellation is authorized by IP, matching the quota. Shared-Wi-Fi handling is
intentionally deferred; there are no accounts or per-person identities.

## API

- `GET /api/v1/missions/planner-quota`: limit, active count, remaining count,
  and this IP's active drone IDs/display labels. No IP key is returned.
- `POST /api/v1/missions/dispatch`: requires `plannerName`, `pickupLocation`,
  `dropLocation`, and `weight` (greater than zero, at most 5 kg). Returns the
  mission, unique drone ID, and display label. Returns 429 if all slots are used.
- `POST /api/v1/orders`: uses the same quota-aware dispatch flow and fields,
  returning the resulting order. Legacy `customerName`/existing-order dispatch
  clients must switch to this payload.
- `POST /api/v1/missions/planner-drones/:droneId/cancel`: cancels an active route
  belonging to the caller's IP. Returns 409 if dispatch is still initializing.

Example dispatch body:

```json
{
  "plannerName": "Gaurav",
  "pickupLocation": { "lat": 26.514, "lng": 80.2318 },
  "dropLocation": { "lat": 26.513, "lng": 80.2375 },
  "weight": 1
}
```

## Fleet congestion

The planner, telemetry grid alerts and dashboard share one lane snapshot per
backend process. The first reader starts a refresh, at most once every five
seconds. No background timer runs when there are no readers. Flight ticks
continue during a refresh or outage and skip expired predictions. Each flight
considers a new snapshot only once.

Python computes all ten lanes in one Random Forest batch. The lane inputs in
`/lanes/status` are simulated. The grid density alert still uses the observed
cell count. Explicit what-if predictions, ETA and battery requests use their
own inputs and are separate from the shared snapshot.

## Deployment

Use the `.env.example` files as configuration references. For separate frontend
and backend hosts, build the frontend with the public HTTPS API and Socket.IO
URLs. For two containers in the same ECS task, use
`AI_SERVICE_URL=http://127.0.0.1:8000`.

Locally, leave `TRUST_PROXY_HOPS=0`. Behind one AWS Application Load Balancer,
set `TRUST_PROXY_HOPS=1` and allow backend ingress only from that load balancer.
Do not trust arbitrary forwarded headers or expose the backend directly when
this is enabled. A different proxy topology needs a matching trust policy.

Run **one backend process/task**, with no overlapping deployments or PM2
clustering. MongoDB's unique slot `_id` prevents concurrent reservations from
exceeding 20 per IP, but the simulation itself still lives in one process. Restart
recovery marks interrupted planner missions FAILED, grounds their drones, and
releases slots before listening. It does not resume flights. Use stop-before-start
deployments for now; this entails brief downtime.

Global demo/reset endpoints are disabled by default. In a private demo
environment only, set `ENABLE_DEMO_CONTROLS=true` and build the frontend with
`VITE_ENABLE_DEMO_CONTROLS=true`. Demo operations are rejected while planner
slots are active. Existing fleet/order/telemetry/navigation mutation routes
cannot directly modify planner-owned records; use the cancel endpoint.
Other legacy management surfaces (for example zone editing) are not an
authenticated admin system and still need access policy work before public use.

## Verification

Run `npm test` in `backend` using a Node version supporting module mocks
(Node 24 recommended), and `npm run build` in `frontend`.
Backend tests use an in-memory Mongo-like double and mocked dependencies;
they do not connect to your Atlas database. They cover concurrent quota claims,
100 independent dispatches, duplicate names, lifecycle cleanup, ownership,
restart recovery, timer failures, cancellation while charging and 100 flights
sharing a delayed or failed congestion request.

Run `python -m unittest test_congestion` in `ai-prediction` with the Python
dependencies installed to check batch inference and response compatibility.

Before AWS launch, verify the complete flow against a disposable MongoDB
database and the Python AI service, then load-test the intended global fleet.
No AWS resources are provisioned by this change.
