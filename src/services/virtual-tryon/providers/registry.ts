import { env } from "../../../config/env";
import { VirtualTryOnProvider } from "./types";
import { GeminiVirtualTryOnAdapter } from "./gemini.adapter";

let cachedProvider: VirtualTryOnProvider | null = null;

export const VirtualTryOnProviderRegistry = {
  getProvider(): VirtualTryOnProvider | null {
    if (cachedProvider) return cachedProvider;

    const providerName = env.AI_TRYON_PROVIDER;

    switch (providerName) {
      case "gemini": {
        const adapter = new GeminiVirtualTryOnAdapter();
        if (adapter.isConfigured()) {
          cachedProvider = adapter;
          return cachedProvider;
        }
        console.warn("Gemini virtual try-on provider selected but GEMINI_API_KEY is not configured.");
        return null;
      }
      case "openai":
        console.warn("OpenAI virtual try-on provider not yet implemented.");
        return null;
      case "none":
      default:
        return null;
    }
  },

  clearCache(): void {
    cachedProvider = null;
  },
};