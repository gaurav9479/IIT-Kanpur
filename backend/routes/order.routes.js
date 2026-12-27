import { Router } from "express";
import {
  createOrder,
  getAllOrders,
  getOrderById,
  updateOrder,
} from "../controllers/order.controller.js";

import validate from "../middleware/validate.js";
import { protectPlannerOrder } from "../middleware/plannerControls.js";
import { plannerDispatchSchema } from "../utils/validationSchemas.js";
// import { protect } from "../middleware/auth.js";

const router = Router();

// router.use(protect); // Secure all order routes

router.route("/")
  .post(validate(plannerDispatchSchema), createOrder)
  .get(getAllOrders);

router.route("/:id")
  .get(getOrderById)
  .patch(protectPlannerOrder, updateOrder);

export default router;
