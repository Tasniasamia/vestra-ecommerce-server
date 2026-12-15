import type { Request, Response } from "express";
import { z } from "zod";
import { CartModel } from "../models/cart.model";
import { CouponModel } from "../models/coupon.model";
import { OrderModel } from "../models/order.model";
import { PaymentMethodModel, toPaymentMethodResponse } from "../models/payment-method.model";
import { UserModel } from "../models/user.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import { decryptCredentials } from "../utils/secret-crypto";
import { env } from "../config/env";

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

    // SSLCommerz / Stripe-style: return a checkout URL (sandbox placeholder if no keys)
    const creds = decryptCredentials(method.credentials);
    const storeId = creds.store_id || creds.storeId || "";
    const storePass = creds.store_passwd || creds.store_password || creds.password || "";
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";

    if (method.code === "sslcommerz") {
      // Real integration needs store credentials; provide structured response
      // for frontend to redirect or show instructions.
      const sessionId = `SSL-${order.order_number}`;
      const checkoutUrl =
        storeId && storePass
          ? `${frontendUrl}/checkout/pay?order=${order.order_number}&gateway=sslcommerz`
          : `${frontendUrl}/checkout/pay?order=${order.order_number}&gateway=sslcommerz&demo=1`;

      await OrderModel.setCheckoutUrl(order.id, checkoutUrl, sessionId);

      return res.status(201).json({
        success: true,
        message: "Order created. Continue to payment gateway.",
        data: {
          order: await OrderModel.findById(order.id, true),
          payment: {
            mode: "sslcommerz",
            redirect_url: checkoutUrl,
            status: "pending",
            credentials_configured: Boolean(storeId && storePass),
          },
        },
      });
    }

    // Generic online gateway
    const checkoutUrl = `${frontendUrl}/checkout/pay?order=${order.order_number}&gateway=${method.code}`;
    await OrderModel.setCheckoutUrl(order.id, checkoutUrl, `${method.code}-${order.order_number}`);

    return res.status(201).json({
      success: true,
      message: "Order created. Continue to payment.",
      data: {
        order: await OrderModel.findById(order.id, true),
        payment: {
          mode: method.code,
          redirect_url: checkoutUrl,
          status: "pending",
        },
      },
    });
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
};
