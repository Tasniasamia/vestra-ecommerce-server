import { Router } from "express";
import { MediaController } from "../controllers/media.controller";
import { requireAuth } from "../middlewares/auth.middleware";
import { uploadMultipleFiles, uploadSingleFile } from "../middlewares/upload.middleware";

const router = Router();

router.post("/upload", requireAuth, uploadSingleFile, MediaController.uploadFile);
router.post("/upload-multiple", requireAuth, uploadMultipleFiles, MediaController.uploadMultiple);
router.get("/", MediaController.list);
router.get("/:id", MediaController.getById);
router.delete("/:id", requireAuth, MediaController.deleteById);

export default router;
