import { env } from "../../../config/env";
import {
  VirtualTryOnProvider,
  VirtualTryOnInput,
  VirtualTryOnOutput,
  buildVirtualTryOnPrompt,
} from "./types";

export class GeminiVirtualTryOnAdapter implements VirtualTryOnProvider {
  readonly name = "gemini";
  readonly model: string;

  constructor(model?: string) {
    this.model = model || env.AI_TRYON_MODEL || "gemini-3.1-flash-image";
  }

  isConfigured(): boolean {
    return Boolean(env.GEMINI_API_KEY);
  }

  async generateTryOn(input: VirtualTryOnInput): Promise<VirtualTryOnOutput> {
    if (!env.GEMINI_API_KEY) {
      throw new Error("GEMINI_API_KEY is not configured for virtual try-on generation.");
    }

    const prompt = buildVirtualTryOnPrompt(input);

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
              { text: prompt },
              {
                inline_data: {
                  mime_type: input.productImageMimeType,
                  data: input.productImageBuffer.toString("base64"),
                },
              },
            ],
          },
        ],
        generationConfig: {
          responseModalities: ["IMAGE", "TEXT"],
          temperature: 0.2,
        },
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `Gemini virtual try-on generation failed (${response.status}): ${errText.slice(0, 240)}`,
      );
    }

    const payload = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { mimeType?: string; data?: string };
            inline_data?: { mime_type?: string; data?: string };
            text?: string;
          }>;
        };
      }>;
    };

    const parts = payload.candidates?.[0]?.content?.parts ?? [];

    // First, check if there's an image in the response
    for (const part of parts) {
      const inline = part.inlineData ?? part.inline_data;
      const b64 = inline?.data;
      const mime = (part.inlineData?.mimeType ?? part.inline_data?.mime_type) || "image/png";
      if (b64) {
        return {
          buffer: Buffer.from(b64, "base64"),
          mimeType: mime,
          provider: this.name,
          model: this.model,
          metadata: {
            promptLength: prompt.length,
            productType: input.productType,
            modelPreference: input.modelPreference,
          },
        };
      }
    }

    // If no image, check for text response (error case)
    const textParts = parts.filter((p) => p.text).map((p) => p.text).join("\n");
    if (textParts) {
      throw new Error(
        `Gemini returned text instead of image: ${textParts.slice(0, 200)}`,
      );
    }

    throw new Error(
      "Gemini virtual try-on returned no image data. The model may not support image generation with image input.",
    );
  }
}