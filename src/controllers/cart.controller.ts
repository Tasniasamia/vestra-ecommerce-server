import type { Request, Response } from "express";
import { z } from "zod";
import { CartModel } from "../models/cart.model";
import { ProductModel } from "../models/product.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";

function assertCustomer(req: { user?: { role?: string } }) {
  if (req.user?.role !== "customer") {
    throw new AppError("Only customers can manage a shopping cart.", 403);
  }
}


const addItemSchema = z.object({
  product_id: z.coerce.number().int().positive(),
  quantity: z.coerce.number().int().min(1).max(50).default(1),
  variant_id: z.string().trim().max(80).optional().default(""),
  size: z.string().trim().max(40).optional().default(""),
  color: z.string().trim().max(40).optional().default(""),
});

const updateItemSchema = z.object({
  quantity: z.coerce.number().int().min(0).max(50),
});

export const CartController = {
  get: asyncHandler(async (req: Request, res: Response) => {
    assertCustomer(req);
    const userId = req.user!.sub;
    const cart = await CartModel.getCart(userId);
    return res.status(200).json({ success: true, data: { cart } });
  }),

  addItem: asyncHandler(async (req: Request, res: Response) => {
    assertCustomer(req);
    const userId = req.user!.sub;
    const body = addItemSchema.parse(req.body);

    const product = await ProductModel.findByIdOrSlug(String(body.product_id), {
      onlyEnabled: true,
    });
    if (!product) throw new AppError("Product not found or unavailable.", 404);

    const unitPrice = product.discount_price ?? product.price;
    if (body.quantity > (product.stock_quantity ?? 0) && (product.stock_quantity ?? 0) > 0) {
      throw new AppError(`Only ${product.stock_quantity} items in stock.`, 400);
    }

    const cart = await CartModel.addItem(userId, {
      productId: product.id,
      quantity: body.quantity,
      variantId: body.variant_id,
      size: body.size,
      color: body.color,
      unitPrice: Number(unitPrice),
    });

    return res.status(200).json({
      success: true,
      message: "Item added to cart.",
      data: { cart },
    });
  }),

  updateItem: asyncHandler(async (req: Request, res: Response) => {
    assertCustomer(req);
    const userId = req.user!.sub;
    const itemId = Number(req.params.itemId);
    if (!Number.isFinite(itemId) || itemId < 1) throw new AppError("Invalid cart item.", 400);
    const body = updateItemSchema.parse(req.body);

    try {
      const cart = await CartModel.updateItem(userId, itemId, body.quantity);
      return res.status(200).json({
        success: true,
        message: body.quantity <= 0 ? "Item removed from cart." : "Cart updated.",
        data: { cart },
      });
    } catch (e) {
      if (e instanceof Error && e.message === "CART_ITEM_NOT_FOUND") {
        throw new AppError("Cart item not found.", 404);
      }
      throw e;
    }
  }),

  removeItem: asyncHandler(async (req: Request, res: Response) => {
    assertCustomer(req);
    const userId = req.user!.sub;
    const itemId = Number(req.params.itemId);
    if (!Number.isFinite(itemId) || itemId < 1) throw new AppError("Invalid cart item.", 400);
    const cart = await CartModel.removeItem(userId, itemId);
    return res.status(200).json({
      success: true,
      message: "Item removed from cart.",
      data: { cart },
    });
  }),

  clear: asyncHandler(async (req: Request, res: Response) => {
    assertCustomer(req);
    const userId = req.user!.sub;
    const cart = await CartModel.clear(userId);
    return res.status(200).json({
      success: true,
      message: "Cart cleared.",
      data: { cart },
    });
  }),
};
