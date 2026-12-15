import type { ProductTypeRecord } from "../../../models/product-type.model";

export type TryOnModelPreference = "male" | "female" | "any";

export interface VirtualTryOnInput {
  productImageBuffer: Buffer;
  productImageMimeType: string;
  productType: string;
  productTypeConfig?: ProductTypeRecord | null;
  categoryId?: number | null;
  modelPreference: TryOnModelPreference;
  customPrompt?: string;
}

export interface VirtualTryOnOutput {
  buffer: Buffer;
  mimeType: string;
  provider: string;
  model: string;
  metadata?: Record<string, unknown>;
}

export interface VirtualTryOnProvider {
  readonly name: string;
  readonly model: string;
  isConfigured(): boolean;
  generateTryOn(input: VirtualTryOnInput): Promise<VirtualTryOnOutput>;
}

export function buildVirtualTryOnPrompt(input: VirtualTryOnInput): string {
  const { productType, productTypeConfig, modelPreference, customPrompt } = input;

  const placement = productTypeConfig?.tryon_placement || "worn or carried naturally by the model";
  const category = productTypeConfig?.generation_category || "accessory";

  const genderInstruction =
    modelPreference === "male"
      ? "The model must be male."
      : modelPreference === "female"
        ? "The model must be female."
        : "The model can be male or female.";

  const basePrompt = [
    "You are a professional e-commerce fashion photographer.",
    "Generate a high-quality, realistic product photo showing a human model wearing/using the exact product from the reference image.",
    "",
    `Product Type: ${productType}`,
    `Product Category: ${category}`,
    `Body Placement: ${placement}`,
    genderInstruction,
    "",
    "Critical Requirements:",
    "- Preserve the EXACT product from the reference image: same color, design, pattern, logo, print, texture, shape, and all distinctive details.",
    "- Do NOT invent new logos, patterns, pockets, prints, or product details.",
    "- Do NOT redesign the product. The generated image must represent the actual uploaded product.",
    "- The product must be clearly visible and recognizable.",
    "- The model should look natural and realistic.",
    "- Professional e-commerce photography style: clean background, good lighting, attractive composition.",
    "- High resolution, sharp focus on the product.",
    "",
    "Style: Professional product photography, studio lighting, clean neutral background, commercial quality.",
  ].join("\n");

  if (customPrompt?.trim()) {
    return `${basePrompt}\n\nAdditional Instructions:\n${customPrompt.trim()}`;
  }

  return basePrompt;
}