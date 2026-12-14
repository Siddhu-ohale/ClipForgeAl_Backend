import { getCollections } from "./db";

export interface StorageItem {
  id: string;
  kind: "original" | "short";
  filename: string;
  projectId: string;
  bytes: number;
  format: string;
  duration: number;
  secureUrl: string;
  publicId: string;
  createdAt: string;
}

export interface StorageSummary {
  totalBytes: number;
  count: number;
  items: StorageItem[];
}

export async function getStorageSummary(): Promise<StorageSummary> {
  const { sourceVideos, clips } = await getCollections();
  const [sources, clipDocs] = await Promise.all([
    sourceVideos
      .find({ storageMode: { $ne: "temp" } })
      .sort({ createdAt: -1 })
      .toArray(),
    clips
      .find({ "cloudinary.publicId": { $exists: true } })
      .sort({ createdAt: -1 })
      .toArray(),
  ]);

  const items: StorageItem[] = [];

  for (const s of sources) {
    items.push({
      id: s._id!.toString(),
      kind: "original",
      filename: s.originalFilename,
      projectId: s.projectId.toString(),
      bytes: s.cloudinary.bytes,
      format: s.cloudinary.format,
      duration: s.cloudinary.duration,
      secureUrl: s.cloudinary.secureUrl,
      publicId: s.cloudinary.publicId,
      createdAt: s.createdAt.toISOString(),
    });
  }

  for (const c of clipDocs) {
    if (!c.cloudinary) continue;
    items.push({
      id: c._id!.toString(),
      kind: "short",
      filename: `${c.title || "short"}.${c.cloudinary.format || "mp4"}`,
      projectId: c.projectId.toString(),
      bytes: c.cloudinary.bytes,
      format: c.cloudinary.format,
      duration: c.cloudinary.duration,
      secureUrl: c.cloudinary.secureUrl,
      publicId: c.cloudinary.publicId,
      createdAt: c.createdAt.toISOString(),
    });
  }

  items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const totalBytes = items.reduce((sum, item) => sum + (item.bytes || 0), 0);

  return {
    totalBytes,
    count: items.length,
    items,
  };
}
