import type { Request, Response } from "express";
import { z } from "zod";
import { CartModel } from "../models/cart.model";
import { CouponModel } from "../models/coupon.model";
import { OrderModel, type OrderActor, type OrderRecord } from "../models/order.model";
import { PaymentMethodModel } from "../models/payment-method.model";
import { PermissionModel } from "../models/permission.model";
import { PaymentService } from "../services/payment/payment.service";
import { UserModel } from "../models/user.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  assignOrderSchema,
  confirmOrderSchema,
  listOrderQuerySchema,
  updateOrderStatusSchema,
} from "../validators/order.validator";

const checkoutSchema = z.object({
  payment_method_id: z.coerce.number().int().positive(),
  customer_name: z.string().trim().min(1).max(160).optional(),
  customer_email: z.string().trim().email().optional(),
  customer_phone: z.string().trim().max(40).optional().default(""),
  shipping_address: z.string().trim().max(500).optional().default(""),
  shipping_city: z.string().trim().max(80).optional().default(""),
  shipping_state: z.string().trim().max(80).optional().default(""),
  shipping_zip: z.string().trim().max(30).optional().default(""),
  shipping_country: z.string().trim().max(80).optional().default(""),
  notes: z.string().trim().max(500).optional().default(""),
  shipping_fee: z.coerce.number().min(0).optional().default(0),
  currency: z.string().trim().max(10).optional().default("USD"),
  coupon_code: z.string().trim().max(40).optional().default(""),
});

function getOrderActor(req: Request): OrderActor {
  const user = req.user;
  if (!user) throw new AppError("Authentication required.", 401);
  return {
    userId: user.sub,
    employeeId: req.hrmEmployee?.id ?? null,
    isAdmin: user.role === "admin",
  };
}

function assertSalesmanActor(req: Request): OrderActor {
  const actor = getOrderActor(req);
  if (actor.isAdmin) return actor;
  if (!req.hrmEmployee) {
    throw new AppError("No employee profile is linked to this account.", 403);
  }
  if (req.hrmEmployee.status === "terminated") {
    throw new AppError("This employee profile is terminated.", 403);
  }
  if (!req.hrmEmployee.is_salesman) {
    throw new AppError("Salesman responsibility is required for this action.", 403);
  }
  return actor;
}

/**
 * Whether the caller may see a specific order: admins see all, customers see
 * their own orders, and staff need the `orders.view` permission and may only
 * see orders assigned to / confirmed by them or the unassigned pending queue.
 */
async function isOrderVisibleToActor(order: OrderRecord, req: Request): Promise<boolean> {
  if (req.user?.role === "admin") return true;
  if (order.user_id === req.user?.sub) return true;
  const employee = req.hrmEmployee;
  if (!employee || employee.status === "terminated") return false;
  const canViewOrders = await PermissionModel.hasPermission(req.user!.sub, "orders", "view");
  if (!canViewOrders) return false;
  if (
    order.assigned_salesman_employee_id === employee.id ||
    order.confirmed_by_employee_id === employee.id
  ) {
    return true;
  }
  return order.assigned_salesman_employee_id === null && order.status === "pending";
}

export const OrderController = {
  /** Create order from current cart + selected payment method. Every new order starts Pending. */
  checkout: asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.sub;
    const body = checkoutSchema.parse(req.body);

    const cart = await CartModel.getCart(userId);
    if (!cart.items.length) throw new AppError("Your cart is empty.", 400);

    const method = await PaymentMethodModel.findById(body.payment_method_id);
    if (!method || !method.enable) {
      throw new AppError("Selected payment method is not available.", 400);
    }

    const user = await UserModel.findById(userId);
    if (!user) throw new AppError("User not found.", 404);

    let discount = 0;
    let couponCode = (body.coupon_code || "").trim();
    let couponId: number | null = null;
    if (couponCode) {
      const coupon = await CouponModel.findByCode(couponCode);
      if (!coupon) throw new AppError("Invalid coupon code.", 400);
      const computed = CouponModel.computeDiscount(coupon, cart.subtotal);
      if (computed.message && computed.discount <= 0) {
        throw new AppError(computed.message, 400);
      }
      discount = computed.discount;
      couponId = coupon.id;
      couponCode = coupon.code;
    }

    const order = await OrderModel.createFromCart({
      userId,
      items: cart.items.map((i) => ({
        productId: i.product_id,
        productSlug: i.product_slug ?? "",
        productName: i.product_name ?? {},
        thumbnailUrl: i.product_thumbnail ?? "",
        variantId: i.variant_id,
        size: i.size,
        color: i.color,
        quantity: i.quantity,
        unitPrice: i.unit_price,
      })),
      paymentMethodCode: method.code,
      paymentMethodId: method.id,
      currency: body.currency,
      shippingFee: body.shipping_fee,
      customerName: body.customer_name || user.full_name,
      customerEmail: body.customer_email || user.email,
      customerPhone: body.customer_phone || user.phone || "",
      shippingAddress: body.shipping_address || user.address || "",
      shippingCity: body.shipping_city || user.city || "",
      shippingState: body.shipping_state || user.state || "",
      shippingZip: body.shipping_zip || user.zip_code || "",
      shippingCountry: body.shipping_country || user.country || "",
      notes: body.notes,
    });

    // COD → order Pending; payment stays pending until the order is delivered.
    if (String(method.code).trim().toLowerCase() === "cod") {
      await PaymentService.recordCodPayment(order);
      await CartModel.clear(userId);
      if (couponId) await CouponModel.incrementUsed(couponId);
      const placed = await OrderModel.findById(order.id, true);
      return res.status(201).json({
        success: true,
        message: "Order placed successfully (Cash on Delivery).",
        data: {
          order: placed,
          payment: {
            mode: "cod",
            redirect_url: null,
            status: "pending",
            payment_method: "cod",
            order_id: order.id,
            order_number: order.order_number,
            amount: placed?.total ?? order.total,
            currency: placed?.currency ?? order.currency,
            transaction_id: order.transaction_id ?? `COD-${order.order_number}`,
          },
        },
      });
    }

    // Online gateway (Stripe / SSLCommerz): create a real checkout session for the order.
    try {
      const checkout = await PaymentService.createCheckout(userId, { orderId: order.id });
      return res.status(201).json({
        success: true,
        message: "Order created. Continue to payment gateway.",
        data: {
          order: await OrderModel.findById(order.id, true),
          payment: {
            ...checkout,
            mode: method.code,
            redirect_url: checkout.checkout_url,
          },
        },
      });
    } catch (err) {
      // The gateway session could not be started, so this order can never be paid.
      try {
        await OrderModel.markFailed(order.id);
        await PaymentService.recordFailedAttempt(
          order,
          method.code,
          err instanceof Error ? err.message : "Failed to start payment gateway session",
        );
      } catch (markErr) {
        console.error("Failed to mark order failed after gateway error:", markErr);
      }
      if (err instanceof AppError) {
        const extra =
          typeof err.details === "object" && err.details !== null
            ? (err.details as Record<string, unknown>)
            : {};
        throw new AppError(err.message, err.statusCode, {
          ...extra,
          order_id: order.id,
          order_number: order.order_number,
        });
      }
      throw err;
    }
  }),

  /** Confirm payment success (callback / client confirm for demo gateways). Status stays Pending. */
  confirmPayment: asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.sub;
    const schema = z.object({
      order_number: z.string().trim().min(1),
      transaction_id: z.string().trim().optional(),
    });
    const body = schema.parse(req.body);
    const order = await OrderModel.findByOrderNumber(body.order_number);
    if (!order || order.user_id !== userId) throw new AppError("Order not found.", 404);
    if (String(order.payment_method_code || "").toLowerCase() === "cod") {
      throw new AppError(
        "Cash on Delivery payments are collected when the order is delivered.",
        400,
      );
    }
    if (order.status === "cancelled") {
      throw new AppError("Cancelled orders cannot be paid.", 400);
    }
    if (order.payment_status === "success") {
      return res.status(200).json({ success: true, message: "Already paid.", data: { order } });
    }

    const paid = await OrderModel.markPaid(order.id, {
      transactionId: body.transaction_id || `TXN-${order.order_number}`,
    });
    if (paid) {
      try {
        await PaymentService.syncOrderPayment(paid);
      } catch (syncErr) {
        console.error("Failed to sync payment record after payment confirmation:", syncErr);
      }
    }
    await CartModel.clear(userId);

    return res.status(200).json({
      success: true,
      message: "Payment confirmed. Order remains Pending until a salesman confirms it.",
      data: { order: paid },
    });
  }),

  myOrders: asyncHandler(async (req: Request, res: Response) => {
    const orders = await OrderModel.listByUser(req.user!.sub);
    return res.status(200).json({ success: true, data: { orders } });
  }),

  getOne: asyncHandler(async (req: Request, res: Response) => {
    const idOrNumber = String(req.params.idOrNumber);
    let order =
      /^\d+$/.test(idOrNumber)
        ? await OrderModel.findById(Number(idOrNumber), true)
        : await OrderModel.findByOrderNumber(idOrNumber);
    if (!order) throw new AppError("Order not found.", 404);
    if (!(await isOrderVisibleToActor(order, req))) {
      throw new AppError("Order not found.", 404);
    }
    const orderId = order.id;
    const [status_history, assignment_history] = await Promise.all([
      OrderModel.listStatusHistory(orderId),
      OrderModel.listAssignmentHistory(orderId),
    ]);
    const fullOrder = order.items ? order : (await OrderModel.findById(orderId, true)) ?? order;
    return res.status(200).json({
      success: true,
      data: { order: fullOrder, status_history, assignment_history },
    });
  }),

  /** Staff orders list. Admins see all; employees are scoped to their own/queue orders. */
  adminList: asyncHandler(async (req: Request, res: Response) => {
    const query = listOrderQuerySchema.parse(req.query);
    const isAdmin = req.user!.role === "admin";
    let scopeEmployeeId: string | undefined;
    if (!isAdmin) {
      if (!req.hrmEmployee || req.hrmEmployee.status === "terminated") {
        throw new AppError("No active employee profile is linked to this account.", 403);
      }
      scopeEmployeeId = req.hrmEmployee.id;
    }
    const { items, total } = await OrderModel.listAll({
      search: query.search || undefined,
      status: query.status,
      paymentStatus: query.payment_status,
      paymentMethod: query.payment_method,
      userId: query.user_id,
      assignedSalesman: query.salesman_id,
      unassignedOnly: query.unassigned,
      scopeEmployeeId,
      fromDate: query.from_date,
      toDate: query.to_date,
      page: query.page,
      limit: query.limit,
      sortBy: query.sort_by,
      sortDir: query.sort_dir,
      includeItems: query.include_items,
    });

    return res.status(200).json({
      success: true,
      message: "Orders fetched",
      data: {
        orders: items,
        pagination: {
          page: query.page,
          limit: query.limit,
          total,
          totalPages: Math.ceil(total / query.limit),
        },
      },
    });
  }),

  /** Admin (or an assigned/queue salesman): confirm a Pending order. */
  adminConfirm: asyncHandler(async (req: Request, res: Response) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const body = confirmOrderSchema.parse(req.body ?? {});
    const existing = await OrderModel.findById(id);
    if (!existing) throw new AppError("Order not found.", 404);

    const actor = assertSalesmanActor(req);
    if (!actor.isAdmin) {
      // Re-verify permission so a salesman without orders.update cannot confirm.
      const allowed = await PermissionModel.hasPermission(actor.userId, "orders", "update");
      if (!allowed) {
        throw new AppError("Forbidden: missing 'update' permission for 'orders'.", 403);
      }
    }
    const result = await OrderModel.confirmOrder(id, actor, body.note);
    return res.status(200).json({
      success: true,
      message: "Order confirmed.",
      data: { order: result.order },
    });
  }),

  /** Admin: assign or reassign an order to a designated salesman. */
  adminAssign: asyncHandler(async (req: Request, res: Response) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const body = assignOrderSchema.parse(req.body);
    const { order, changed } = await OrderModel.assignSalesman(
      id,
      body.salesman_employee_id,
      req.user!.sub,
      body.note,
    );
    return res.status(200).json({
      success: true,
      message: changed
        ? body.salesman_employee_id
          ? "Order assigned to salesman."
          : "Salesman unassigned from order."
        : "Order assignment unchanged.",
      data: { order },
    });
  }),

  /** Staff: update fulfillment status (confirmed → shipped → delivered / cancel from pending/confirmed). */
  adminUpdateStatus: asyncHandler(async (req: Request, res: Response) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const body = updateOrderStatusSchema.parse(req.body);

    const existing = await OrderModel.findById(id);
    if (!existing) throw new AppError("Order not found.", 404);
    const isCod = String(existing.payment_method_code || "").trim().toLowerCase() === "cod";

    if (existing.status === "delivered" && body.status !== "delivered") {
      throw new AppError("Delivered orders cannot be updated.", 400);
    }
    if (existing.status === "cancelled" && body.status !== "cancelled") {
      throw new AppError("Cancelled orders cannot be updated.", 400);
    }
    if (existing.status === "pending" && body.status !== "cancelled") {
      throw new AppError("Order must be confirmed before it can be shipped or delivered.", 400);
    }
    if (body.status === "shipped" && !isCod && existing.payment_status !== "success") {
      throw new AppError("Only paid orders can be marked as shipped.", 400);
    }
    if (body.status === "delivered" && !isCod && existing.payment_status !== "success") {
      throw new AppError("Only paid orders can be marked as delivered.", 400);
    }
    if (body.status === "cancelled" && existing.status === "shipped") {
      throw new AppError("Shipped orders cannot be cancelled.", 400);
    }

    const actor = getOrderActor(req);
    const { order: updated, changed } = await OrderModel.updateStatus(
      id,
      body.status,
      body.note,
      actor,
    );
    if (updated && changed) {
      try {
        await PaymentService.syncOrderPayment(updated);
      } catch (syncErr) {
        console.error("Failed to sync payment record after order status update:", syncErr);
      }
    }
    const order = updated ? await OrderModel.findById(id, true) : null;
    return res.status(200).json({
      success: true,
      message: !changed
        ? "Order status unchanged"
        : body.status === "delivered" && isCod
          ? "Order delivered and Cash on Delivery payment marked as paid"
          : "Order status updated",
      data: { order },
    });
  }),
};
