import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ALLOWED_VIDEO_EXTENSIONS = new Set(["mp4", "mov", "mkv", "webm"]);
const SAFE_UPLOAD_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;

export function getTempUploadsDir(): string {
  return path.join(os.tmpdir(), "clipforge-uploads");
}

export function isValidTempUploadId(uploadId: string): boolean {
  return SAFE_UPLOAD_ID_RE.test(uploadId);
}

export function extractVideoExtension(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return ALLOWED_VIDEO_EXTENSIONS.has(ext) ? ext : "";
}

export function resolveSafeTempPaths(uploadId: string, ext: string): {
  dir: string;
  partPath: string;
  finalPath: string;
} {
  if (!isValidTempUploadId(uploadId)) {
    throw new Error("Invalid temporary upload ID.");
  }
  const cleanExt = ext.toLowerCase().replace(/^\./, "");
  if (!ALLOWED_VIDEO_EXTENSIONS.has(cleanExt)) {
    throw new Error("Unsupported video extension for temporary upload.");
  }
  const dir = getTempUploadsDir();
  return {
    dir,
    partPath: path.join(dir, `${uploadId}.${cleanExt}.part`),
    finalPath: path.join(dir, `${uploadId}.${cleanExt}`),
  };
}

export function isPathInsideTempUploadsDir(candidatePath: string): boolean {
  const base = path.resolve(getTempUploadsDir());
  const resolved = path.resolve(candidatePath);
  return resolved.startsWith(base + path.sep);
}

export async function findTempFileByUploadId(
  uploadId: string
): Promise<string | null> {
  if (!isValidTempUploadId(uploadId)) return null;
  const dir = getTempUploadsDir();
  for (const ext of ALLOWED_VIDEO_EXTENSIONS) {
    const candidate = path.join(dir, `${uploadId}.${ext}`);
    try {
      await fsp.access(candidate);
      return candidate;
    } catch {
      // try next extension
    }
  }
  return null;
}

export async function cleanupTempUploadById(uploadId: string): Promise<void> {
  if (!isValidTempUploadId(uploadId)) return;
  const dir = getTempUploadsDir();
  for (const ext of ALLOWED_VIDEO_EXTENSIONS) {
    await fsp.unlink(path.join(dir, `${uploadId}.${ext}`)).catch(() => {});
    await fsp.unlink(path.join(dir, `${uploadId}.${ext}.part`)).catch(() => {});
  }
}

export async function cleanupTempFile(filePath?: string): Promise<void> {
  if (!filePath || !isPathInsideTempUploadsDir(filePath)) return;
  await fsp.unlink(filePath).catch(() => {});
  await fsp.unlink(`${filePath}.part`).catch(() => {});
}
