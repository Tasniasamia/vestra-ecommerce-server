import type { Request, Response } from "express";
import { z } from "zod";
import { CartModel } from "../models/cart.model";
import { CouponModel } from "../models/coupon.model";
import { OrderModel } from "../models/order.model";
import { PaymentMethodModel } from "../models/payment-method.model";
import { PaymentService } from "../services/payment/payment.service";
import { UserModel } from "../models/user.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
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

export const OrderController = {
  /** Create order from current cart + selected payment method. */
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

    // COD → mark paid immediately (cash on delivery)
    if (method.code === "cod") {
      const paid = await OrderModel.markPaid(order.id, {
        transactionId: `COD-${order.order_number}`,
      });
      await CartModel.clear(userId);
      if (couponId) await CouponModel.incrementUsed(couponId);
      return res.status(201).json({
        success: true,
        message: "Order placed successfully (Cash on Delivery).",
        data: {
          order: paid,
          payment: {
            mode: "cod",
            redirect_url: null,
            status: "success",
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

  /** Confirm payment success (callback / client confirm for demo gateways). */
  confirmPayment: asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.sub;
    const schema = z.object({
      order_number: z.string().trim().min(1),
      transaction_id: z.string().trim().optional(),
    });
    const body = schema.parse(req.body);
    const order = await OrderModel.findByOrderNumber(body.order_number);
    if (!order || order.user_id !== userId) throw new AppError("Order not found.", 404);
    if (order.payment_status === "success") {
      return res.status(200).json({ success: true, message: "Already paid.", data: { order } });
    }

    const paid = await OrderModel.markPaid(order.id, {
      transactionId: body.transaction_id || `TXN-${order.order_number}`,
    });
    await CartModel.clear(userId);

    return res.status(200).json({
      success: true,
      message: "Payment confirmed.",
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
    if (order.user_id !== req.user!.sub && req.user!.role !== "admin") {
      throw new AppError("Order not found.", 404);
    }
    if (!order.items) order = await OrderModel.findById(order.id, true);
    return res.status(200).json({ success: true, data: { order } });
  }),

  /** Admin: all customer orders with search, filters and pagination. */
  adminList: asyncHandler(async (req: Request, res: Response) => {
    const query = listOrderQuerySchema.parse(req.query);
    const { items, total } = await OrderModel.listAll({
      search: query.search || undefined,
      status: query.status,
      paymentStatus: query.payment_status,
      paymentMethod: query.payment_method,
      userId: query.user_id,
      fromDate: query.from_date,
      toDate: query.to_date,
      page: query.page,
      limit: query.limit,
      sortBy: query.sort_by,
      sortDir: query.sort_dir,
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

  /** Admin: update an order's fulfillment status (shipped / completed / cancelled). */
  adminUpdateStatus: asyncHandler(async (req: Request, res: Response) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const body = updateOrderStatusSchema.parse(req.body);

    const existing = await OrderModel.findById(id);
    if (!existing) throw new AppError("Order not found.", 404);

    if (existing.status === "completed") {
      throw new AppError("Completed orders cannot be updated.", 400);
    }
    if (existing.status === "cancelled" && body.status !== "cancelled") {
      throw new AppError("Cancelled orders cannot be updated.", 400);
    }
    if ((body.status === "shipped" || body.status === "completed") && existing.payment_status !== "success") {
      throw new AppError("Only paid orders can be marked as shipped or completed.", 400);
    }
    if (body.status === "cancelled" && existing.status === "shipped") {
      throw new AppError("Shipped orders cannot be cancelled.", 400);
    }
    if (existing.status === body.status) {
      const order = await OrderModel.findById(id, true);
      return res.status(200).json({
        success: true,
        message: "Order status unchanged",
        data: { order },
      });
    }

    const order = await OrderModel.updateStatus(id, body.status, body.note);
    return res.status(200).json({
      success: true,
      message: "Order status updated",
      data: { order },
    });
  }),
};
