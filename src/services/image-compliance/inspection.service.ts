import {
  ImageComplianceModel,
  type ImageInspectionRecord,
  type InspectionChecks,
  type ReinspectionSummary,
} from "../../models/image-compliance.model";
import { ImageStandardModel, type ImageStandardRecord } from "../../models/image-standard.model";
import { MediaModel } from "../../models/media.model";
import { ComplianceDecisionService } from "./compliance-decision.service";
import { AIProviderRegistry } from "./providers/registry";

const EMPTY_CHECKS: InspectionChecks = {
  isCorrectProduct: null,
  isSingleProduct: null,
  detectedProductCount: null,
  productFullyVisible: null,
  angleAcceptable: null,
  detectedAngle: null,
  hasHumanModel: null,
  backgroundSuitable: null,
  hasUnrelatedObjects: null,
  unrelatedObjects: [],
  aspectRatioValid: null,
  resolutionValid: null,
};

export async function fetchImageBuffer(url: string): Promise<{ buffer: Buffer; mimeType: string }> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Could not download image from URL (${res.status}).`);
  }
  const mimeType = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, mimeType };
}

export const ImageInspectionService = {
  /**
   * Core inspection runner (reused for both initial inspection & post-correction re-inspection).
   */
  async evaluateBufferAgainstStandard(input: {
    buffer: Buffer;
    mimeType: string;
    standard: ImageStandardRecord;
    width?: number | null;
    height?: number | null;
  }): Promise<ReinspectionSummary> {
    const provider = AIProviderRegistry.getVisionProvider();

    if (!provider) {
      return {
        status: "manual_review",
        detectedProductType: "unknown",
        confidence: 0,
        provider: "manual_fallback",
        model: "none",
        checks: { ...EMPTY_CHECKS, width: input.width ?? null, height: input.height ?? null },
        failedRules: [],
        suggestions: [
          "Configure GEMINI_API_KEY or OPENAI_API_KEY in backend .env to enable automated AI visual inspection.",
        ],
        message: `AI vision provider is not configured — queued for manual admin review against "${input.standard.name}".`,
      };
    }

    try {
      // Load up to 2 reference images if configured on the standard
      const referenceBuffers: Array<{ buffer: Buffer; mimeType: string; label?: string }> = [];
      for (const ref of (input.standard.reference_images ?? []).slice(0, 2)) {
        if (!ref.url) continue;
        try {
          const fetched = await fetchImageBuffer(ref.url);
          referenceBuffers.push({ ...fetched, label: ref.label });
        } catch {
          // Ignore unreachable reference image
        }
      }

      const raw = await provider.inspect({
        imageBuffer: input.buffer,
        mimeType: input.mimeType,
        standard: input.standard,
        referenceBuffers,
      });

      const decision = ComplianceDecisionService.evaluate({
        analysis: raw,
        standard: input.standard,
        width: input.width,
        height: input.height,
      });

      return {
        status: decision.status,
        detectedProductType: raw.detectedProductType,
        confidence: raw.confidence,
        provider: provider.name,
        model: provider.model,
        checks: decision.checks,
        failedRules: decision.failedRules,
        suggestions: decision.suggestions,
        message: decision.message,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Vision provider error";
      return {
        status: "manual_review",
        detectedProductType: "unknown",
        confidence: 0,
        provider: provider.name,
        model: provider.model,
        checks: { ...EMPTY_CHECKS, width: input.width ?? null, height: input.height ?? null },
        failedRules: [],
        suggestions: ["Retry inspection or complete manual admin verification."],
        message: `AI inspection unavailable (${errMsg}) — switched to manual review.`,
      };
    }
  },

  /**
   * Inspects an uploaded product image (referenced by media_id and/or image_url) and persists the inspection report.
   */
  async inspectAndPersist(input: {
    mediaId?: number | null;
    imageUrl?: string;
    productId?: number | null;
    productType: string;
    categoryId?: number | null;
    standardId?: number | null;
    imageRole?: "thumbnail" | "gallery";
  }): Promise<ImageInspectionRecord> {
    let resolvedUrl = input.imageUrl?.trim() || "";
    let width: number | null = null;
    let height: number | null = null;

    if (input.mediaId) {
      const media = await MediaModel.findById(input.mediaId);
      if (media) {
        resolvedUrl = resolvedUrl || media.secure_url || media.public_url;
        width = media.width ? Number(media.width) : null;
        height = media.height ? Number(media.height) : null;
      }
    }

    if (!resolvedUrl) {
      throw new Error("A valid media_id or image_url is required for inspection.");
    }

    const standard = input.standardId
      ? await ImageStandardModel.findById(input.standardId)
      : await ImageStandardModel.resolveForProduct(input.productType, input.categoryId);

    // If no active standard exists for this product type, record clean manual_review
    if (!standard) {
      return ImageComplianceModel.createInspection({
        productId: input.productId ?? null,
        imageRole: input.imageRole ?? "thumbnail",
        productType: input.productType,
        originalMediaId: input.mediaId ?? null,
        originalImageUrl: resolvedUrl,
        standardId: null,
        standardVersion: null,
        status: "manual_review",
        provider: "none",
        model: "none",
        detectedProductType: "unknown",
        confidence: 0,
        checks: { ...EMPTY_CHECKS, width, height },
        failedRules: [],
        suggestions: [
          `No active Image Standard is configured for "${input.productType}". Create one in Admin → Image Standards.`,
        ],
        message: `No active image standard configured for "${input.productType}" — manual review.`,
      });
    }

    const { buffer, mimeType } = await fetchImageBuffer(resolvedUrl);
    const evaluation = await this.evaluateBufferAgainstStandard({
      buffer,
      mimeType,
      standard,
      width,
      height,
    });

    return ImageComplianceModel.createInspection({
      productId: input.productId ?? null,
      imageRole: input.imageRole ?? "thumbnail",
      productType: input.productType,
      originalMediaId: input.mediaId ?? null,
      originalImageUrl: resolvedUrl,
      standardId: standard.id,
      standardVersion: standard.version,
      status: evaluation.status,
      provider: evaluation.provider,
      model: evaluation.model,
      detectedProductType: evaluation.detectedProductType,
      confidence: evaluation.confidence,
      checks: evaluation.checks,
      failedRules: evaluation.failedRules,
      suggestions: evaluation.suggestions,
      message: evaluation.message,
    });
  },
};
