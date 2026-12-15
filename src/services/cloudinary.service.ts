import path from "path";
import { v2 as cloudinary, type UploadApiResponse } from "cloudinary";
import { env } from "../config/env";
import type { MediaType } from "../models/media.model";
import { AppError } from "../utils/AppError";

const isConfigured = Boolean(
  env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET,
);

if (isConfigured) {
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
    secure: true,
  });
}

export interface CloudinaryUploadResult {
  publicId: string;
  url: string;
  secureUrl: string;
  resourceType: string;
  format: string;
  bytes: number;
  width: number;
  height: number;
}

export function mapMediaType(resourceType: string, format: string): MediaType {
  const fmt = format.toLowerCase();
  if (resourceType === "image") return "image";
  if (resourceType === "video") return "video";
  if (resourceType === "raw" && fmt === "pdf") return "pdf";
  return "file";
}

function sanitizeBaseName(filename: string): string {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  const cleaned = base.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "file";
}

export const CloudinaryService = {
  async uploadBuffer(
    buffer: Buffer,
    originalName: string,
    options: { folder?: string; modelName: string },
  ): Promise<CloudinaryUploadResult> {
    if (!isConfigured) {
      throw new AppError(
        "Cloudinary is not configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in .env.",
        500,
      );
    }

    const folder = options.folder?.trim() || options.modelName;
    const publicId = `${Date.now()}_${sanitizeBaseName(originalName)}`;

    const result = await new Promise<UploadApiResponse>((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          public_id: publicId,
          resource_type: "auto",
          overwrite: false,
        },
        (error, res) => {
          if (error || !res) {
            return reject(error ?? new Error("Cloudinary upload returned an empty response."));
          }
          resolve(res);
        },
      );
      uploadStream.end(buffer);
    });

    if (!result.public_id || !result.secure_url) {
      throw new AppError("Cloudinary upload returned incomplete metadata.", 500);
    }

    return {
      publicId: result.public_id,
      url: result.url,
      secureUrl: result.secure_url,
      resourceType: result.resource_type,
      format: result.format ?? "",
      bytes: result.bytes ?? 0,
      width: result.width ?? 0,
      height: result.height ?? 0,
    };
  },

  async destroy(publicId: string, resourceType = "image"): Promise<void> {
    if (!isConfigured) return;
    await cloudinary.uploader.destroy(publicId, {
      resource_type: resourceType || "image",
    });
  },
};
