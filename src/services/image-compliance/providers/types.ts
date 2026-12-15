import type { ImageStandardRecord } from "../../../models/image-standard.model";

export interface RawVisionAnalysis {
  detectedProductType: string;
  isCorrectProduct: boolean;
  detectedProductCount: number;
  productFullyVisible: boolean;
  detectedAngle: string;
  angleAcceptable: boolean;
  hasHumanModel: boolean;
  backgroundSuitable: boolean;
  backgroundDescription: string;
  hasUnrelatedObjects: boolean;
  unrelatedObjects: string[];
  customRuleViolations: string[];
  suggestions: string[];
  confidence: number;
  summary: string;
}

export interface VisionInspectionInput {
  imageBuffer: Buffer;
  mimeType: string;
  standard: ImageStandardRecord;
  referenceBuffers?: Array<{ buffer: Buffer; mimeType: string; label?: string }>;
}

export interface VisionInspectionProvider {
  readonly name: string;
  readonly model: string;
  isConfigured(): boolean;
  inspect(input: VisionInspectionInput): Promise<RawVisionAnalysis>;
}

export interface ImageCorrectionInput {
  imageBuffer: Buffer;
  mimeType: string;
  instructionPrompt: string;
  aspectRatio?: string;
}

export interface ImageCorrectionOutput {
  buffer: Buffer;
  mimeType: string;
  provider: string;
  model: string;
}

export interface ImageCorrectionProvider {
  readonly name: string;
  readonly model: string;
  isConfigured(): boolean;
  correct(input: ImageCorrectionInput): Promise<ImageCorrectionOutput>;
}

export function buildVisionInspectionPrompt(standard: ImageStandardRecord): string {
  const rulesText = [
    `Target product type: "${standard.product_type}"`,
    `Required exact number of products in image: ${standard.required_product_count}`,
    `Allowed viewing angles: ${standard.allowed_angles.join(", ") || "any"}`,
    `Human model allowed: ${standard.allow_human_model ? "YES" : "NO (reject if a human person/model is wearing or holding the product)"}`,
    `Background requirement: ${standard.background_requirement}`,
    `Entire product must be fully visible (not cropped/cut off): ${standard.require_full_visibility ? "YES" : "NO"}`,
    standard.allowed_objects.length > 0
      ? `Allowed objects: ${standard.allowed_objects.join(", ")}`
      : null,
    standard.forbidden_objects.length > 0
      ? `Forbidden objects: ${standard.forbidden_objects.join(", ")}`
      : null,
    standard.custom_rules.length > 0
      ? `Custom quality rules:\n- ${standard.custom_rules.join("\n- ")}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  return [
    "You are a strict e-commerce product image compliance inspector.",
    "Inspect the uploaded product image against the following standard rules:",
    rulesText,
    "",
    "Respond ONLY with valid JSON matching this exact schema (no markdown fences, no commentary):",
    JSON.stringify({
      detectedProductType: "string (e.g. hoodie, shoes, t-shirt, jacket, unknown)",
      isCorrectProduct: true,
      detectedProductCount: 1,
      productFullyVisible: true,
      detectedAngle: "front | back | side | angled | top | unknown",
      angleAcceptable: true,
      hasHumanModel: false,
      backgroundSuitable: true,
      backgroundDescription: "short description of the background",
      hasUnrelatedObjects: false,
      unrelatedObjects: ["list of any forbidden/unrelated objects found, empty array if none"],
      customRuleViolations: ["list of any custom rules violated, empty array if none"],
      suggestions: ["actionable fixes if any rule failed, empty array if compliant"],
      confidence: 0.92,
      summary: "one-sentence factual summary of what is in the image",
    }),
    "",
    "Be strictly factual. Do not invent compliance. If uncertain, set confidence below 0.6.",
  ].join("\n");
}

export function parseStrictJson<T>(raw: string): T | null {
  try {
    const cleaned = raw.replace(/```json\s*/gi, "").replace(/```/g, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end === -1) return null;
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}
