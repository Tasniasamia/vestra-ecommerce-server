import {
  ImageComplianceModel,
  type ImageCorrectionRecord,
  type ImageInspectionRecord,
} from "../../models/image-compliance.model";
import { ImageStandardModel, type ImageStandardRecord } from "../../models/image-standard.model";
import { MediaModel } from "../../models/media.model";
import { AppError } from "../../utils/AppError";
import { CloudinaryService, mapMediaType } from "../cloudinary.service";
import { fetchImageBuffer, ImageInspectionService } from "./inspection.service";
import { AIProviderRegistry } from "./providers/registry";

function buildCorrectionPrompt(
  inspection: ImageInspectionRecord,
  standard: ImageStandardRecord | null,
  customNote?: string,
): string {
  const issues = inspection.failed_rules.map((r) => `- [${r.rule}] ${r.reason}`).join("\n");
  const bg = standard?.background_requirement ?? "clean_neutral";
  const count = standard?.required_product_count ?? 1;
  const angles = standard?.allowed_angles?.join(", ") || "front";

  return [
    `Edit this e-commerce product image for a "${inspection.product_type}" so that it strictly satisfies professional e-commerce studio standards.`,
    "Preserve the exact garment/product design, color, fabric texture, logo, and proportions from the original reference image.",
    "",
    "Fix ALL of the following compliance violations:",
    issues || "- Improve studio lighting, framing, and background cleanliness.",
    "",
    "Required target output:",
    `- Show exactly ${count} ${inspection.product_type} item(s), completely visible from edge to edge with balanced padding.`,
    `- Viewing angle: ${angles}.`,
    `- Human model: ${standard?.allow_human_model ? "allowed" : "REMOVE any human model/person; show only the standalone product"}.`,
    `- Background: ${bg === "white" ? "pure clean studio white (#FFFFFF)" : bg === "clean_neutral" ? "clean light neutral studio background (#F4F6F8)" : "clean professional studio background"}.`,
    "- Remove all hangers, extra garments, clutter, props, and watermarks.",
    standard?.aspect_ratio && standard.aspect_ratio !== "any"
      ? `- Compose cleanly for a ${standard.aspect_ratio} e-commerce frame.`
      : null,
    customNote?.trim() ? `- Additional admin instruction: ${customNote.trim()}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export const ImageCorrectionService = {
  /**
   * Generates a corrected image from the original inspection image, uploads it to Cloudinary
   * (without modifying or deleting the original), automatically re-inspects it against the same
   * standard, and moves the inspection to `corrected_awaiting_approval`.
   */
  async requestCorrection(
    inspectionId: number,
    customNote?: string,
  ): Promise<{ inspection: ImageInspectionRecord; correction: ImageCorrectionRecord }> {
    const inspection = await ImageComplianceModel.findInspectionById(inspectionId);
    if (!inspection) {
      throw new AppError("Image inspection record not found.", 404);
    }

    const editProvider = AIProviderRegistry.getImageEditProvider();
    if (!editProvider) {
      throw new AppError(
        "No AI image editing provider is configured. Set GEMINI_API_KEY or OPENAI_API_KEY in backend .env to enable AI image correction.",
        503,
      );
    }

    const standard = inspection.standard_id
      ? await ImageStandardModel.findById(inspection.standard_id)
      : await ImageStandardModel.resolveForProduct(inspection.product_type);

    const prompt = buildCorrectionPrompt(inspection, standard, customNote);

    await ImageComplianceModel.updateInspectionStatus(inspectionId, "correction_in_progress");

    const attempt = await ImageComplianceModel.createCorrectionAttempt({
      inspectionId,
      sourceMediaId: inspection.original_media_id,
      sourceImageUrl: inspection.original_image_url,
      instructionPrompt: prompt,
      provider: editProvider.name,
      model: editProvider.model,
    });

    try {
      // 1. Download original image bytes
      const source = await fetchImageBuffer(inspection.original_image_url);

      // 2. Generate edited/corrected image
      const edited = await editProvider.correct({
        imageBuffer: source.buffer,
        mimeType: source.mimeType,
        instructionPrompt: prompt,
        aspectRatio: standard?.aspect_ratio,
      });

      // 3. Upload corrected image to Cloudinary + save in PostgreSQL media table (original untouched!)
      const ext = edited.mimeType.includes("webp")
        ? "webp"
        : edited.mimeType.includes("jpeg") || edited.mimeType.includes("jpg")
          ? "jpg"
          : "png";
      const fileName = `corrected-inspection-${inspectionId}-v${attempt.attempt_number}.${ext}`;
      const uploaded = await CloudinaryService.uploadBuffer(edited.buffer, fileName, {
        folder: "vestra/products/corrected",
        modelName: "product",
      });

      const media = await MediaModel.create({
        imageId: uploaded.publicId,
        publicUrl: uploaded.url,
        secureUrl: uploaded.secureUrl,
        resourceType: uploaded.resourceType,
        format: uploaded.format,
        type: mapMediaType(uploaded.resourceType, uploaded.format),
        modelName: "product",
        modelId: inspection.product_id ? String(inspection.product_id) : null,
        folder: "vestra/products/corrected",
        size: uploaded.bytes,
        width: uploaded.width,
        height: uploaded.height,
        originalName: fileName,
      });

      // 4. Re-inspect the newly corrected image against the exact same standard
      const reinspection = standard
        ? await ImageInspectionService.evaluateBufferAgainstStandard({
            buffer: edited.buffer,
            mimeType: edited.mimeType,
            standard,
            width: uploaded.width,
            height: uploaded.height,
          })
        : null;

      // 5. Persist completed attempt and move inspection to `corrected_awaiting_approval`
      const completedAttempt = await ImageComplianceModel.completeCorrectionAttempt(attempt.id, {
        status: "completed",
        correctedMediaId: Number(media.id),
        correctedImageUrl: media.secure_url,
        reinspectionResult: reinspection,
      });

      const updatedInspection = await ImageComplianceModel.updateInspectionStatus(
        inspectionId,
        "corrected_awaiting_approval",
      );

      return {
        inspection: updatedInspection!,
        correction: completedAttempt!,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "AI image correction failed.";
      await ImageComplianceModel.completeCorrectionAttempt(attempt.id, {
        status: "failed",
        errorMessage: errMsg,
      });
      // Restore previous status so admin can retry or override
      const fallbackStatus = inspection.failed_rules.some((r) => r.severity === "high")
        ? "rejected"
        : "manual_review";
      await ImageComplianceModel.updateInspectionStatus(inspectionId, fallbackStatus);
      throw new AppError(errMsg, 502);
    }
  },
};
