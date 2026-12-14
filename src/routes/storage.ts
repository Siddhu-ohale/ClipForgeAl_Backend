import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { requireApiAuth } from "@/lib/auth";
import { deleteCloudinaryAsset } from "@/lib/cloudinary";
import { getCollections } from "@/lib/db";
import { getStorageSummary } from "@/lib/storage";
import { cleanupTempFile, cleanupTempUploadById } from "@/lib/tempUploads";

const deleteSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["original", "short"]),
});

export const storageRouter = Router();

storageRouter.get("/", requireApiAuth, async (_req, res) => {
  const summary = await getStorageSummary();
  res.json(summary);
});

storageRouter.delete("/", requireApiAuth, async (req, res) => {
  const parsed = deleteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid delete payload" });
    return;
  }

  const { id, kind } = parsed.data;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid asset ID" });
    return;
  }

  const objectId = new ObjectId(id);
  const { sourceVideos, clips, projects } = await getCollections();

  if (kind === "original") {
    const doc = await sourceVideos.findOne({ _id: objectId });
    if (!doc) {
      res.status(404).json({ error: "Source video not found" });
      return;
    }
    if (doc.storageMode === "temp") {
      await cleanupTempFile(doc.localTempPath);
      if (doc.tempUploadId) await cleanupTempUploadById(doc.tempUploadId);
    } else if (doc.cloudinary?.publicId) {
      await deleteCloudinaryAsset(doc.cloudinary.publicId, "video");
    }
    await sourceVideos.deleteOne({ _id: objectId });
    await projects.updateOne(
      { _id: doc.projectId, sourceVideoId: objectId },
      { $unset: { sourceVideoId: "" }, $set: { updatedAt: new Date() } }
    );
    res.json({
      ok: true,
      deletedId: id,
      publicId: doc.cloudinary.publicId,
    });
    return;
  }

  const clip = await clips.findOne({ _id: objectId });
  if (!clip) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }
  if (clip.cloudinary?.publicId) {
    await deleteCloudinaryAsset(clip.cloudinary.publicId, "video");
  }
  await clips.deleteOne({ _id: objectId });
  res.json({
    ok: true,
    deletedId: id,
    publicId: clip.cloudinary?.publicId ?? null,
  });
});
