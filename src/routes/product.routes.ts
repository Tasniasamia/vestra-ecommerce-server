import { Router } from "express";
import { ProductController } from "../controllers/product.controller";
import { ProductInteractionController } from "../controllers/product-interaction.controller";
import { optionalAuth, requireAuth, requirePermission } from "../middlewares/auth.middleware";
import { uploadSingleFile } from "../middlewares/upload.middleware";

const router = Router();

router.get("/", optionalAuth, ProductController.listPublic);
router.get("/admin", requireAuth, requirePermission("products", "view"), ProductController.listAdmin);
router.post(
  "/validate-hoodie-thumbnail",
  requireAuth,
  requirePermission("products", "update"),
  uploadSingleFile,
  ProductController.validateHoodieThumbnail,
);

// Product Likes & Comments nested under /products/:id
router.get("/:id/likes", optionalAuth, ProductInteractionController.getLikeStatus);
router.post("/:id/like", requireAuth, ProductInteractionController.likeProduct);
router.delete("/:id/like", requireAuth, ProductInteractionController.unlikeProduct);

router.get("/:id/comments", ProductInteractionController.listComments);
router.post("/:id/comments", requireAuth, ProductInteractionController.createComment);

router.get("/:id", optionalAuth, ProductController.getByIdOrSlug);
router.post("/", requireAuth, requirePermission("products", "create"), ProductController.create);
router.put("/:id", requireAuth, requirePermission("products", "update"), ProductController.update);
router.patch(
  "/:id/status",
  requireAuth,
  requirePermission("products", "update"),
  ProductController.toggleStatus,
);
router.delete(
  "/:id",
  requireAuth,
  requirePermission("products", "delete"),
  ProductController.delete,
);

export default router;
