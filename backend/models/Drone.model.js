import mongoose from "mongoose"

const DroneSchema = new mongoose.Schema({
  plannerName: { type: String, maxlength: 32 },
  displayName: { type: String },
  droneId: {
    type: String,
    required: true,
    unique: true,
    trim: true
  },
  batteryLevel: {
    type: Number,
    required: true,
    min: 0,
    max: 100,
    default: 100
  },
  status: {
    type: String,
    enum: ["idle", "delivering", "charging", "grounded", "hovering", "picking up", "delivered"],
    default: "idle"
  },
  payloadCapacity: {
    type: Number,
    required: true
  },
  vehicleType: {
    type: String,
    enum: ["drone", "plane"],
    default: "drone"
  },
  altitude: { type: Number, min: 0 },
  operatingAltitude: {
    type: Number,
    min: 80,
    max: 300,
    default: 80
  },
  location: {
    lat: { type: Number, default: 0 },
    lng: { type: Number, default: 0 }
  },
  homeHub: {
    name: { type: String, default: 'Hub Central' },
    lat:  { type: Number, default: 26.5140 },
    lng:  { type: Number, default: 80.2318 },
  }
}, { timestamps: true })

const Drone = mongoose.model("Drone", DroneSchema)

export default Drone
