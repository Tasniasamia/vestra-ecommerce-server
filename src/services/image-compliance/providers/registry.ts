import { env } from "../../../config/env";
import { GeminiImageEditAdapter, GeminiVisionAdapter } from "./gemini.adapter";
import { OpenAIImageEditAdapter, OpenAIVisionAdapter } from "./openai.adapter";
import type { ImageCorrectionProvider, VisionInspectionProvider } from "./types";

export const AIProviderRegistry = {
  getVisionProvider(): VisionInspectionProvider | null {
    const preferred = env.AI_VISION_PROVIDER;
    if (preferred === "none") return null;

    const candidates: VisionInspectionProvider[] =
      preferred === "openai"
        ? [new OpenAIVisionAdapter(), new GeminiVisionAdapter()]
        : [new GeminiVisionAdapter(), new OpenAIVisionAdapter()];

    return candidates.find((p) => p.isConfigured()) ?? null;
  },

  getImageEditProvider(): ImageCorrectionProvider | null {
    const preferred = env.AI_IMAGE_EDIT_PROVIDER;
    if (preferred === "none") return null;

    const candidates: ImageCorrectionProvider[] =
      preferred === "openai"
        ? [new OpenAIImageEditAdapter(), new GeminiImageEditAdapter()]
        : [new GeminiImageEditAdapter(), new OpenAIImageEditAdapter()];

    return candidates.find((p) => p.isConfigured()) ?? null;
  },
};
