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

export class OpenAIVisionAdapter implements VisionInspectionProvider {
  readonly name = "openai";
  readonly model: string;

  constructor(model?: string) {
    this.model = model || env.AI_VISION_MODEL || "gpt-4o-mini";
  }

  isConfigured(): boolean {
    return Boolean(env.OPENAI_API_KEY);
  }

  async inspect(input: VisionInspectionInput): Promise<RawVisionAnalysis> {
    if (!env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY is not configured.");
    }

    const content: Array<Record<string, unknown>> = [
      { type: "text", text: buildVisionInspectionPrompt(input.standard) },
      {
        type: "image_url",
        image_url: {
          url: `data:${input.mimeType};base64,${input.imageBuffer.toString("base64")}`,
        },
      },
    ];

    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content }],
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`OpenAI vision request failed (${response.status}): ${errText.slice(0, 200)}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = payload.choices?.[0]?.message?.content ?? "";
    const parsed = parseStrictJson<Partial<RawVisionAnalysis>>(text);
    if (!parsed) {
      throw new Error("OpenAI vision returned unparseable JSON.");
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
      summary: String(parsed.summary || "Inspection completed by OpenAI."),
    };
  }
}

export class OpenAIImageEditAdapter implements ImageCorrectionProvider {
  readonly name = "openai";
  readonly model: string;

  constructor(model?: string) {
    this.model = model || env.AI_IMAGE_EDIT_MODEL || "gpt-image-1";
  }

  isConfigured(): boolean {
    return Boolean(env.OPENAI_API_KEY);
  }

  async correct(input: ImageCorrectionInput): Promise<ImageCorrectionOutput> {
    if (!env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY is not configured for image editing.");
    }

    const formData = new FormData();
    formData.append("model", this.model);
    formData.append("prompt", input.instructionPrompt);
    formData.append("size", "1024x1024");
    const ext = input.mimeType.includes("png") ? "png" : input.mimeType.includes("webp") ? "webp" : "jpg";
    const blob = new Blob([new Uint8Array(input.imageBuffer)], { type: input.mimeType });
    formData.append("image", blob, `source.${ext}`);

    const response = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`OpenAI image edit failed (${response.status}): ${errText.slice(0, 240)}`);
    }

    const payload = (await response.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const item = payload.data?.[0];
    if (item?.b64_json) {
      return {
        buffer: Buffer.from(item.b64_json, "base64"),
        mimeType: "image/png",
        provider: this.name,
        model: this.model,
      };
    }
    if (item?.url) {
      const imgRes = await fetch(item.url);
      if (imgRes.ok) {
        return {
          buffer: Buffer.from(await imgRes.arrayBuffer()),
          mimeType: imgRes.headers.get("content-type") || "image/png",
          provider: this.name,
          model: this.model,
        };
      }
    }

    throw new Error("OpenAI did not return a generated image.");
  }
}
