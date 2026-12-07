import { env } from "../config/env";

export interface HoodieValidationResult {
  valid: boolean;
  isSingleProduct: boolean | null;
  detectedProductType: string;
  confidence: number;
  requiresManualReview: boolean;
  provider: string;
  message: string;
}

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const MAX_HOODIE_THUMBNAIL_BYTES = 5 * 1024 * 1024; // 5 MB

const VISION_PROMPT =
  'Analyze this e-commerce product thumbnail image. Respond ONLY with valid JSON: ' +
  '{"isSingleProduct": boolean, "detectedProductType": string, "confidence": number (0 to 1), "isHoodie": boolean, "message": string}. ' +
  'Check whether the image clearly shows ONE single hoodie (front-facing product on a clean background) rather than multiple hoodies or unrelated items.';

function parseAiJson(raw: string): Partial<HoodieValidationResult & { isHoodie?: boolean }> | null {
  try {
    const cleaned = raw.replace(/```json\s*/gi, "").replace(/```/g, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end === -1) return null;
    return JSON.parse(cleaned.slice(start, end + 1)) as Partial<
      HoodieValidationResult & { isHoodie?: boolean }
    >;
  } catch {
    return null;
  }
}

async function analyzeWithGemini(buffer: Buffer, mimeType: string): Promise<HoodieValidationResult | null> {
  if (!env.GEMINI_API_KEY) return null;
  const model = env.AI_VISION_MODEL || "gemini-2.0-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: VISION_PROMPT },
            { inline_data: { mime_type: mimeType, data: buffer.toString("base64") } },
          ],
        },
      ],
    }),
  });

  if (!response.ok) return null;
  const json = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  const parsed = parseAiJson(text);
  if (!parsed) return null;

  const isSingle = Boolean(parsed.isSingleProduct);
  const detected = String(parsed.detectedProductType || "unknown");
  const confidence = Number(parsed.confidence ?? 0);
  const isHoodie = parsed.isHoodie ?? detected.toLowerCase().includes("hoodie");
  const uncertain = confidence < 0.6;

  return {
    valid: uncertain ? true : isSingle && isHoodie,
    isSingleProduct: isSingle,
    detectedProductType: detected,
    confidence,
    requiresManualReview: uncertain,
    provider: "gemini",
    message:
      parsed.message ||
      (isSingle && isHoodie
        ? "Verified single hoodie thumbnail."
        : "Image may not be a single hoodie; please review."),
  };
}

async function analyzeWithOpenAI(buffer: Buffer, mimeType: string): Promise<HoodieValidationResult | null> {
  if (!env.OPENAI_API_KEY) return null;
  const model = env.AI_VISION_MODEL || "gpt-4o-mini";

  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: 200,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: VISION_PROMPT },
            {
              type: "image_url",
              image_url: { url: `data:${mimeType};base64,${buffer.toString("base64")}` },
            },
          ],
        },
      ],
    }),
  });

  if (!response.ok) return null;
  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = json.choices?.[0]?.message?.content ?? "";
  const parsed = parseAiJson(text);
  if (!parsed) return null;

  const isSingle = Boolean(parsed.isSingleProduct);
  const detected = String(parsed.detectedProductType || "unknown");
  const confidence = Number(parsed.confidence ?? 0);
  const isHoodie = parsed.isHoodie ?? detected.toLowerCase().includes("hoodie");
  const uncertain = confidence < 0.6;

  return {
    valid: uncertain ? true : isSingle && isHoodie,
    isSingleProduct: isSingle,
    detectedProductType: detected,
    confidence,
    requiresManualReview: uncertain,
    provider: "openai",
    message:
      parsed.message ||
      (isSingle && isHoodie
        ? "Verified single hoodie thumbnail."
        : "Image may not be a single hoodie; please review."),
  };
}

export const HoodieVisionService = {
  async validateThumbnail(file: Express.Multer.File): Promise<HoodieValidationResult> {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype.toLowerCase())) {
      return {
        valid: false,
        isSingleProduct: null,
        detectedProductType: "invalid_format",
        confidence: 1,
        requiresManualReview: false,
        provider: "file-validator",
        message: "Invalid image format. Only JPG, PNG, and WEBP images are allowed for hoodie thumbnails.",
      };
    }

    if (file.size > MAX_HOODIE_THUMBNAIL_BYTES) {
      return {
        valid: false,
        isSingleProduct: null,
        detectedProductType: "file_too_large",
        confidence: 1,
        requiresManualReview: false,
        provider: "file-validator",
        message: "Hoodie thumbnail must be 5 MB or smaller.",
      };
    }

    try {
      if (env.AI_VISION_PROVIDER === "gemini" && env.GEMINI_API_KEY) {
        const res = await analyzeWithGemini(file.buffer, file.mimetype);
        if (res) return res;
      } else if (env.AI_VISION_PROVIDER === "openai" && env.OPENAI_API_KEY) {
        const res = await analyzeWithOpenAI(file.buffer, file.mimetype);
        if (res) return res;
      }
    } catch (err) {
      console.warn("AI vision hoodie analysis failed, falling back to manual review:", err);
    }

    return {
      valid: true,
      isSingleProduct: null,
      detectedProductType: "unverified",
      confidence: 0,
      requiresManualReview: true,
      provider: "manual-review",
      message:
        "AI vision provider is not configured or unavailable. Image passed format/size checks and is ready for manual admin approval.",
    };
  },
};
