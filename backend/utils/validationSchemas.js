import { MAX_PAYLOAD_KG } from "../config/planner.config.js";
import { z } from "zod";

export const droneSchema = z.object({
  body: z.object({
    droneId: z.string().min(3).max(20),
    type: z.string().optional(),
    vehicleType: z.enum(["drone", "plane"]).optional(),
    operatingAltitude: z.number().min(80).max(300).optional(),
    batteryLevel: z.number().min(0).max(100).optional(),
    payloadCapacity: z.number().positive(),
    status: z.enum(["idle", "delivering", "maintenance", "charging", "grounded"]).optional(),
    location: z.object({
      lat: z.number(),
      lng: z.number(),
    }).optional(),
  })
});

export const orderSchema = z.object({
  body: z.object({
    pickupLocation: z.object({
      lat: z.number(),
      lng: z.number(),
    }),
    dropLocation: z.object({
      lat: z.number(),
      lng: z.number(),
    }),
    weight: z.number().positive(),
    customerName: z.string().optional()
  })
});

export const plannerDispatchSchema = z.object({
  body: z.object({
    plannerName: z.string().trim().min(1).max(32),
    pickupLocation: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    }),
    dropLocation: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    }),
    weight: z.number({ error: "Enter a payload in kilograms." })
      .positive("Payload must be greater than 0 kg.")
      .max(MAX_PAYLOAD_KG, `Payload must be ${MAX_PAYLOAD_KG} kg or less.`),
  }).strict(),
});

export const missionDispatchSchema = plannerDispatchSchema;

export const telemetrySchema = z.object({
  body: z.object({
    droneId: z.string(),
    location: z.object({
      lat: z.number(),
      lng: z.number(),
    }),
    altitude: z.number().min(0).max(300),
    speed: z.number(),
    batteryLevel: z.number().min(0).max(100),
  })
});
