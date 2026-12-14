import { v2 as cloudinary } from "cloudinary";
import { getEnv } from "./env";
import type { CloudinaryAssetMeta } from "@/types/db";

export type ClipForgeFolder = "originals" | "shorts" | "thumbnails";

const FOLDER_MAP: Record<ClipForgeFolder, string> = {
  originals: "clipforge/originals",
  shorts: "clipforge/shorts",
  thumbnails: "clipforge/thumbnails",
};

export function configureCloudinary() {
  const env = getEnv();
  if (
    !env.CLOUDINARY_CLOUD_NAME ||
    !env.CLOUDINARY_API_KEY ||
    !env.CLOUDINARY_API_SECRET
  ) {
    throw new Error("Cloudinary credentials are not configured in .env.local");
  }
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
    secure: true,
  });
  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    apiKey: env.CLOUDINARY_API_KEY,
    apiSecret: env.CLOUDINARY_API_SECRET,
  };
}

export function resolveCloudinaryFolder(folder: ClipForgeFolder): string {
  return FOLDER_MAP[folder];
}

export function createUploadSignature(options: {
  folder: ClipForgeFolder;
  publicId?: string;
}) {
  const { cloudName, apiKey, apiSecret } = configureCloudinary();
  const timestamp = Math.round(Date.now() / 1000);
  const folderPath = resolveCloudinaryFolder(options.folder);

  const paramsToSign: Record<string, string | number> = {
    folder: folderPath,
    timestamp,
  };
  if (options.publicId) {
    paramsToSign.public_id = options.publicId;
  }

  const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);

  return {
    signature,
    timestamp,
    cloudName,
    apiKey,
    folder: folderPath,
    ...(options.publicId ? { publicId: options.publicId } : {}),
  };
}

export function formatCloudinaryError(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "object" && err !== null && "message" in err
      ? String((err as { message: unknown }).message)
      : String(err);

  if (/maximum|too large|file size|413/i.test(raw)) {
    return `${raw} (Free Cloudinary accounts limit video size, typically 100 MB. Compress the video or upgrade your plan.)`;
  }
  return raw;
}

export async function uploadVideoLarge(
  filePath: string,
  folder: ClipForgeFolder,
  publicId?: string
): Promise<CloudinaryAssetMeta> {
  configureCloudinary();
  const folderPath = resolveCloudinaryFolder(folder);

  try {
    const result = await new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        cloudinary.uploader.upload_large(
          filePath,
          {
            resource_type: "video",
            folder: folderPath,
            chunk_size: 6_000_000,
            ...(publicId ? { public_id: publicId } : {}),
          },
          (error, res) => {
            if (error) reject(error);
            else if (!res) reject(new Error("Empty Cloudinary upload response"));
            else resolve(res as Record<string, unknown>);
          }
        );
      }
    );

    return {
      publicId: String(result.public_id || ""),
      assetId: result.asset_id ? String(result.asset_id) : undefined,
      secureUrl: String(result.secure_url || ""),
      bytes: Number(result.bytes || 0),
      format: String(result.format || "mp4"),
      duration: Number(result.duration || 0),
      width: Number(result.width || 0),
      height: Number(result.height || 0),
    };
  } catch (err) {
    throw new Error(formatCloudinaryError(err));
  }
}

export async function uploadImageFile(
  filePath: string,
  folder: ClipForgeFolder = "thumbnails",
  publicId?: string
): Promise<{ publicId: string; secureUrl: string; bytes: number }> {
  configureCloudinary();
  const folderPath = resolveCloudinaryFolder(folder);
  const res = await cloudinary.uploader.upload(filePath, {
    resource_type: "image",
    folder: folderPath,
    ...(publicId ? { public_id: publicId } : {}),
  });
  return {
    publicId: res.public_id,
    secureUrl: res.secure_url,
    bytes: res.bytes,
  };
}

export async function deleteCloudinaryAsset(
  publicId: string,
  resourceType: "video" | "image" = "video"
): Promise<{ result: string }> {
  configureCloudinary();
  const res = await cloudinary.uploader.destroy(publicId, {
    resource_type: resourceType,
    invalidate: true,
  });
  const status = String((res as { result?: string })?.result || "");
  if (status !== "ok" && status !== "not found") {
    throw new Error(`Cloudinary delete failed for ${publicId}: ${status}`);
  }
  return { result: status };
}
