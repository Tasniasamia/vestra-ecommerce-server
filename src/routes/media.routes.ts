import { Router } from "express";
import { MediaController } from "../controllers/media.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";
import { uploadMultipleFiles, uploadSingleFile } from "../middlewares/upload.middleware";

const router = Router();

router.post(
  "/upload",
  requireAuth,
  requirePermission("products", "create"),
  uploadSingleFile,
  MediaController.uploadFile,
);
router.post(
  "/upload-multiple",
  requireAuth,
  requirePermission("products", "create"),
  uploadMultipleFiles,
  MediaController.uploadMultiple,
);
router.get("/", MediaController.list);
router.get("/:id", MediaController.getById);
router.delete("/:id", requireAuth, requirePermission("products", "delete"), MediaController.deleteById);

export default router;
