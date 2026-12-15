import { fetchImageBuffer } from "../image-compliance/inspection.service";
import { CloudinaryService } from "../cloudinary.service";
import { MediaModel, type MediaType } from "../../models/media.model";
import { ProductTypeModel } from "../../models/product-type.model";
import { VirtualTryOnModel, type VirtualTryOnRecord } from "../../models/virtual-tryon.model";
import { ImageInspectionService } from "../image-compliance/inspection.service";
import { VirtualTryOnProviderRegistry } from "./providers/registry";
import { AppError } from "../../utils/AppError";
import type { ImageStandardRecord } from "../../models/image-standard.model";

export interface StartGenerationInput {
  productId?: number | null;
  sourceMediaId?: number | null;
  sourceImageUrl: string;
  productType: string;
  categoryId?: number | null;
  modelPreference: "male" | "female" | "any";
  userId: string;
}

export interface GenerationResult {
  record: VirtualTryOnRecord;
  generatedImageUrl: string;
  generatedMediaId: number;
}

export const VirtualTryOnGenerationService = {
  async startGeneration(input: StartGenerationInput): Promise<GenerationResult> {
    const provider = VirtualTryOnProviderRegistry.getProvider();
    if (!provider) {
      throw new AppError(
        "Virtual try-on AI provider is not configured. Set AI_TRYON_PROVIDER and GEMINI_API_KEY in .env.",
        503,
      );
    }

    // Check for in-flight duplicate
    const inFlight = await VirtualTryOnModel.findActiveInFlight({
      sourceImageUrl: input.sourceImageUrl,
      productType: input.productType,
      modelPreference: input.modelPreference,
    });
    if (inFlight) {
      throw new AppError(
        "A virtual try-on generation is already in progress for this image, product type, and model preference. Please wait for it to complete.",
        409,
      );
    }

    // Get product type config for prompt building
    const productTypeConfig = await ProductTypeModel.findByName(input.productType);

    // Create initial record
    const record = await VirtualTryOnModel.create({
      productId: input.productId ?? null,
      sourceMediaId: input.sourceMediaId ?? null,
      sourceImageUrl: input.sourceImageUrl,
      sourceInspectionId: null,
      productType: input.productType,
      categoryId: input.categoryId ?? null,
      modelPreference: input.modelPreference,
      generationStrategy: "image-to-image",
      provider: provider.name,
      model: provider.model,
      promptSummary: `Virtual try-on for ${input.productType} with ${input.modelPreference} model preference`,
      status: "generating",
    });

    try {
      // Download source image
      const { buffer, mimeType } = await fetchImageBuffer(input.sourceImageUrl);

      // Generate try-on image
      const generated = await provider.generateTryOn({
        productImageBuffer: buffer,
        productImageMimeType: mimeType,
        productType: input.productType,
        productTypeConfig: productTypeConfig ?? null,
        categoryId: input.categoryId ?? null,
        modelPreference: input.modelPreference,
      });

      // Upload generated image to Cloudinary
      const originalName = `tryon-${record.id}-${Date.now()}.png`;
      const uploaded = await CloudinaryService.uploadBuffer(generated.buffer, originalName, {
        folder: "vestra/virtual-tryon",
        modelName: "virtual-tryon",
      });

      // Create Media record for generated image.
      // If Media creation fails, clean up the newly uploaded Cloudinary asset.
      let generatedMedia: Awaited<ReturnType<typeof MediaModel.create>>;
      try {
        generatedMedia = await MediaModel.create({
          imageId: uploaded.publicId,
          publicUrl: uploaded.url,
          secureUrl: uploaded.secureUrl,
          resourceType: uploaded.resourceType,
          format: uploaded.format,
          type: (uploaded.resourceType === "image" ? "image" : "file") as MediaType,
          modelName: "virtual-tryon",
          modelId: String(record.id),
          folder: "vestra/virtual-tryon",
          size: uploaded.bytes,
          width: uploaded.width,
          height: uploaded.height,
          originalName,
        });
      } catch (mediaErr) {
        await CloudinaryService.destroy(uploaded.publicId, uploaded.resourceType).catch(() => {});
        throw mediaErr;
      }

      // Update record with generated image info
      const updatedRecord = await VirtualTryOnModel.update(record.id, {
        generatedMediaId: generatedMedia.id,
        generatedImageUrl: uploaded.secureUrl,
        status: "inspection_pending",
      });

      if (!updatedRecord) {
        throw new AppError("Failed to update generation record after image generation.", 500);
      }

      return {
        record: updatedRecord,
        generatedImageUrl: uploaded.secureUrl,
        generatedMediaId: generatedMedia.id,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Generation failed";
      // If Cloudinary upload succeeded but MediaModel.create failed, clean up the uploaded asset
      try {
        await VirtualTryOnModel.update(record.id, {
          status: "failed",
          errorMessage: errMsg,
        });
      } catch {
        // ignore
      }
      throw err;
    }
  },

  /**
   * Build a special "generated model image" standard that allows human models.
   * The standard for generated model images must allow human models (wearable/holding products)
   * while still enforcing product visibility and quality requirements.
   */
  async buildGeneratedImageStandard(productType: string): Promise<ImageStandardRecord> {
    return {
      id: 0,
      name: "Generated Model Thumbnail",
      description: "Standard for AI-generated virtual try-on model images (human model allowed)",
      category_id: null,
      category_slug: null,
      product_type: productType,
      version: 1,
      is_active: true,
      required_product_count: 1,
      allowed_angles: ["front", "angled", "side"],
      allow_human_model: true,
      background_requirement: "clean_neutral",
      require_full_visibility: true,
      aspect_ratio: "4:5",
      aspect_ratio_tolerance: 0.15,
      min_width: 400,
      min_height: 500,
      allowed_objects: ["human", "person", "model", "clothing", "apparel", "accessories"],
      forbidden_objects: [],
      custom_rules: [],
      mandatory_rules: ["Human model must be present or implied", "Product must be clearly visible on the model"],
      reference_images: [],
      min_confidence: 0.5,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  },

  async inspectGeneratedImage(input: {
    recordId: number;
    generatedImageUrl: string;
    productType: string;
  }): Promise<VirtualTryOnRecord> {
    const record = await VirtualTryOnModel.findById(input.recordId);
    if (!record) {
      throw new AppError("Virtual try-on generation record not found.", 404);
    }

    if (!input.generatedImageUrl) {
      throw new AppError("No generated image URL provided for inspection.", 400);
    }

    // Run inspection on the generated image using a generated-model-thumbnail standard
    // (this standard allows human models, unlike source product standards)
    const standard = await this.buildGeneratedImageStandard(input.productType);

    const { buffer, mimeType } = await fetchImageBuffer(input.generatedImageUrl);

    const evaluation = await ImageInspectionService.evaluateBufferAgainstStandard({
      buffer,
      mimeType,
      standard,
    });

    // Update record status based on inspection outcome
    const status: VirtualTryOnRecord["status"] =
      evaluation.status === "approved"
        ? "awaiting_admin_approval"
        : evaluation.status === "rejected"
          ? "inspection_rejected"
          : "inspection_pending";

    const updatedRecord = await VirtualTryOnModel.update(input.recordId, {
      status,
      errorMessage:
        evaluation.status === "rejected"
          ? `Generated image failed inspection: ${evaluation.message}`
          : "",
    });

    if (!updatedRecord) {
      throw new AppError("Failed to update generation record after inspection.", 500);
    }

    return updatedRecord;
  },

  async approveGeneration(
    recordId: number,
    adminId: string,
    note?: string,
  ): Promise<VirtualTryOnRecord> {
    const record = await VirtualTryOnModel.findById(recordId);
    if (!record) {
      throw new AppError("Virtual try-on generation record not found.", 404);
    }

    if (!record.generated_image_url || !record.generated_media_id) {
      throw new AppError("No generated image to approve.", 400);
    }

    const updatedRecord = await VirtualTryOnModel.update(recordId, {
      status: "approved",
      reviewedBy: adminId,
      reviewNote: note ?? "Approved by admin.",
      reviewedAt: true,
    });

    if (!updatedRecord) {
      throw new AppError("Failed to approve generation record.", 500);
    }

    return updatedRecord;
  },

  async rejectGeneration(
    recordId: number,
    adminId: string,
    note?: string,
  ): Promise<VirtualTryOnRecord> {
    const record = await VirtualTryOnModel.findById(recordId);
    if (!record) {
      throw new AppError("Virtual try-on generation record not found.", 404);
    }

    const updatedRecord = await VirtualTryOnModel.update(recordId, {
      status: "rejected",
      reviewedBy: adminId,
      reviewNote: note ?? "Rejected by admin.",
      reviewedAt: true,
    });

    if (!updatedRecord) {
      throw new AppError("Failed to reject generation record.", 500);
    }

    return updatedRecord;
  },

  async retryGeneration(recordId: number): Promise<GenerationResult> {
    const record = await VirtualTryOnModel.findById(recordId);
    if (!record) {
      throw new AppError("Virtual try-on generation record not found.", 404);
    }

    // Start a new generation with same parameters
    return this.startGeneration({
      productId: record.product_id,
      sourceMediaId: record.source_media_id,
      sourceImageUrl: record.source_image_url,
      productType: record.product_type,
      categoryId: record.category_id,
      modelPreference: record.model_preference,
      userId: record.reviewed_by ?? "system",
    });
  },

  async getGeneration(recordId: number): Promise<VirtualTryOnRecord | null> {
    return VirtualTryOnModel.findById(recordId);
  },

  async listGenerations(filters: {
    productId?: number;
    status?: string;
    limit?: number;
  } = {}): Promise<VirtualTryOnRecord[]> {
    return VirtualTryOnModel.list(filters);
  },
};
