import { env } from "../../../config/env";
import {
  buildVisionInspectionPrompt,
  parseStrictJson,
  type ImageCorrectionInput,
  type ImageCorrectionOutput,
  type ImageCorrectionProvider,
  type RawVisionAnalysis,
  type VisionInspectionInput,
  type VisionInspectionProvider,
} from "./types";

export class GeminiVisionAdapter implements VisionInspectionProvider {
  readonly name = "gemini";
  readonly model: string;

  constructor(model?: string) {
    this.model = model || env.AI_VISION_MODEL || "gemini-2.5-flash";
  }

  isConfigured(): boolean {
    return Boolean(env.GEMINI_API_KEY);
  }

  async inspect(input: VisionInspectionInput): Promise<RawVisionAnalysis> {
    if (!env.GEMINI_API_KEY) {
      throw new Error("GEMINI_API_KEY is not configured.");
    }

    const parts: Array<Record<string, unknown>> = [
      { text: buildVisionInspectionPrompt(input.standard) },
      {
        inline_data: {
          mime_type: input.mimeType,
          data: input.imageBuffer.toString("base64"),
        },
      },
    ];

    if (input.referenceBuffers && input.referenceBuffers.length > 0) {
      parts.push({
        text: "Reference example images of compliant product photography follow below:",
      });
      for (const ref of input.referenceBuffers.slice(0, 2)) {
        parts.push({
          inline_data: {
            mime_type: ref.mimeType,
            data: ref.buffer.toString("base64"),
          },
        });
      }
    }

    const candidateModels = Array.from(
      new Set([this.model, "gemini-flash-lite-latest", "gemini-3.1-flash-lite"]),
    );

    let response: Response | null = null;
    let lastErrText = "";
    let lastStatus = 0;

    for (const candidateModel of candidateModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        candidateModel,
      )}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
          },
        }),
      });

      if (res.ok) {
        response = res;
        break;
      }

      lastStatus = res.status;
      lastErrText = await res.text().catch(() => "");
      // Retry next fallback model on transient 503/429/404
      if (res.status !== 503 && res.status !== 404 && res.status !== 429) {
        break;
      }
    }

    if (!response) {
      throw new Error(
        `Gemini vision request failed (${lastStatus}): ${lastErrText.slice(0, 200)}`,
      );
    }

    const payload = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = payload.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    const parsed = parseStrictJson<Partial<RawVisionAnalysis>>(text);
    if (!parsed) {
      throw new Error("Gemini vision returned unparseable JSON.");
    }

    return {
      detectedProductType: String(parsed.detectedProductType || "unknown"),
      isCorrectProduct: Boolean(parsed.isCorrectProduct),
      detectedProductCount: Number(parsed.detectedProductCount ?? 0),
      productFullyVisible: Boolean(parsed.productFullyVisible),
      detectedAngle: String(parsed.detectedAngle || "unknown"),
      angleAcceptable: parsed.angleAcceptable !== false,
      hasHumanModel: Boolean(parsed.hasHumanModel),
      backgroundSuitable: Boolean(parsed.backgroundSuitable),
      backgroundDescription: String(parsed.backgroundDescription || ""),
      hasUnrelatedObjects: Boolean(parsed.hasUnrelatedObjects),
      unrelatedObjects: Array.isArray(parsed.unrelatedObjects)
        ? parsed.unrelatedObjects.map(String)
        : [],
      customRuleViolations: Array.isArray(parsed.customRuleViolations)
        ? parsed.customRuleViolations.map(String)
        : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions.map(String) : [],
      confidence: Math.max(0, Math.min(1, Number(parsed.confidence ?? 0))),
      summary: String(parsed.summary || "Inspection completed by Gemini."),
    };
  }
}

export class GeminiImageEditAdapter implements ImageCorrectionProvider {
  readonly name = "gemini";
  readonly model: string;

  constructor(model?: string) {
    this.model = model || env.AI_IMAGE_EDIT_MODEL || "gemini-2.5-flash-image";
  }

  isConfigured(): boolean {
    return Boolean(env.GEMINI_API_KEY);
  }

  async correct(input: ImageCorrectionInput): Promise<ImageCorrectionOutput> {
    if (!env.GEMINI_API_KEY) {
      throw new Error("GEMINI_API_KEY is not configured for image correction.");
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model,
    )}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: input.instructionPrompt },
              {
                inline_data: {
                  mime_type: input.mimeType,
                  data: input.imageBuffer.toString("base64"),
                },
              },
            ],
          },
        ],
        generationConfig: {
          responseModalities: ["IMAGE", "TEXT"],
        },
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`Gemini image edit failed (${response.status}): ${errText.slice(0, 240)}`);
    }

    const payload = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { mimeType?: string; data?: string };
            inline_data?: { mime_type?: string; data?: string };
          }>;
        };
      }>;
    };

    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      const inline = part.inlineData ?? part.inline_data;
      const b64 = inline?.data;
      const mime =
        (part.inlineData?.mimeType ?? part.inline_data?.mime_type) || "image/png";
      if (b64) {
        return {
          buffer: Buffer.from(b64, "base64"),
          mimeType: mime,
          provider: this.name,
          model: this.model,
        };
      }
    }

    throw new Error(
      "Gemini returned text suggestions only without a generated image. Original image remains unchanged.",
    );
  }
}
