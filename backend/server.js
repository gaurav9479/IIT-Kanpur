import "dotenv/config";

import express from "express";
import cors from "cors";
import { createServer } from "http";
import { Server } from "socket.io";
import morgan from "morgan";
import { rateLimit } from "express-rate-limit";
import correlationIdMiddleware from "./middleware/correlationId.js";
import logger from "./utils/logger.js";

import connectDB from "./config/db.js";

import droneRoutes from "./routes/drone.routes.js";
import orderRoutes from "./routes/order.routes.js";
import telemetryRoutes from "./routes/telemetry.routes.js";
import analyticsRoutes from "./routes/analytics.routes.js";
import authRoutes from "./routes/auth.routes.js";
import collisionRoutes from "./routes/collision.routes.js";
import navigationRoutes from "./routes/navigation.routes.js";
import missionRoutes from "./routes/mission.routes.js";
import scenarioRoutes from "./routes/scenario.routes.js";
import zoneRoutes from "./routes/zone.routes.js";
import aiRoutes from "./routes/ai.routes.js";
import collisionService from "./services/collision.service.js";
import collision3D from "./services/collision3D.js";
import zoneService from "./services/zone.service.js";
import { recoverPlannerMissions } from "./services/planner.service.js";

const app = express();
// Set to 1 only behind a single trusted ALB, with direct access blocked.
const proxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (!Number.isInteger(proxyHops) || proxyHops < 0) throw new Error("Invalid TRUST_PROXY_HOPS");
app.set("trust proxy", proxyHops);
const httpServer = createServer(app);
const PORT = process.env.PORT || 5001;
let ready = false;

const io = new Server(httpServer, {
  allowRequest: (_req, accept) => accept(null, ready),
  cors: {
    origin: "*", 
    methods: ["GET", "POST"],
  },
});

app.use(correlationIdMiddleware);
app.use((_req, res, next) => {
  if (!ready) return res.status(503).json({ message: "SkyTrace is starting" });
  next();
});

app.use(
  cors({
    origin: "*", // allow mobile + localhost
    credentials: true,
  })
);

app.use(express.json());
app.use(express.urlencoded({ extended: true, limit: "16kb" }));
app.use(morgan("dev"));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10000,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    status: 429,
    message: "Too many requests. Try again later.",
  },
});

app.use(limiter);

// ✅ ROUTES
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/drones", droneRoutes);
app.use("/api/v1/orders", orderRoutes);
app.use("/api/v1/telemetry", telemetryRoutes);
app.use("/api/v1/analytics", analyticsRoutes);
app.use("/api/v1/safety", collisionRoutes);
app.use("/api/v1/navigation", navigationRoutes);
app.use("/api/v1/missions", missionRoutes);
app.use("/api/v1/scenarios", scenarioRoutes);
app.use("/api/v1/zones", zoneRoutes);
app.use("/api/v1/ai", aiRoutes);

// ✅ HEALTH CHECK
app.get("/", (req, res) => {
  res.send("Drone Delivery API is running...");
});

// ✅ GLOBAL ERROR HANDLER
import ApiError from "./utils/ApiError.js";
app.use((err, req, res, next) => {
  let statusCode = err.statusCode || (err instanceof ApiError ? err.statusCode : 500);
  let message = err.message || "Internal Server Error";

  if (err.code === 11000) {
    statusCode = 409;
    const field = Object.keys(err.keyValue)[0];
    message = `Duplicate ${field} detected.`;
  }

  logger.error(`[Error] ${statusCode} - ${message}`);

  res.status(statusCode).json({
    success: false,
    statusCode,
    message,
    errors: err.errors || [],
    stack: process.env.NODE_ENV === "development" ? err.stack : undefined,
  });
});

// ✅ SOCKET.IO
io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);

  socket.on("join_admin", () => {
    socket.join("admin_dashboard");
    console.log("Joined admin_dashboard");
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected");
  });
});

// Claim the port before recovery so a duplicate start cannot reset active flights.
httpServer.on("error", error => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Run only one backend. To change ports, match backend/.env PORT with frontend/.env.development.local VITE_API_PORT.`);
  } else {
    console.error("HTTP server failed", error.message);
  }
  process.exit(1);
});

httpServer.listen(PORT, "0.0.0.0", async () => {
  try {
    await connectDB();
    await recoverPlannerMissions();
    await zoneService.init(io);
    collisionService.startMonitoring();
    collision3D.startMonitoring3D();
    ready = true;
    console.log(`Drone Delivery API listening on port ${PORT}`);
  } catch (error) {
    logger.error(`Service initialization failed: ${error.message}`);
    process.exit(1);
  }
});

export { io };
