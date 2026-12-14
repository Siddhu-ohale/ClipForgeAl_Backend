import { PassThrough, Readable } from "node:stream";
import { ZipArchive } from "archiver";
import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { requireApiAuth } from "@/lib/auth";
import { deleteCloudinaryAsset } from "@/lib/cloudinary";
import { getCollections } from "@/lib/db";
import {
  findNearestWordIndexByEnd,
  findNearestWordIndexByStart,
} from "@/lib/highlights";
import { enqueueJob } from "@/lib/queue";
import {
  serializeClip,
  serializeJob,
  serializeProject,
  serializeSourceVideo,
  serializeTranscript,
} from "@/lib/serializers";

function slugify(s: string, maxLen = 60, fallback = "clipforge-short"): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen) || fallback
  );
}

const patchClipSchema = z.object({
  title: z.string().trim().min(1).max(140).optional(),
  description: z.string().trim().max(600).optional(),
  hashtags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  start: z.number().finite().nonnegative().optional(),
  end: z.number().finite().positive().optional(),
  captionTemplate: z
    .enum(["bold-viral", "minimal-white", "gaming", "podcast", "cinematic"])
    .optional(),
  snapToWords: z.boolean().optional(),
});

const renderBodySchema = z
  .object({
    title: z.string().trim().min(1).max(140).optional(),
    description: z.string().trim().max(600).optional(),
    hashtags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    start: z.number().finite().nonnegative().optional(),
    end: z.number().finite().positive().optional(),
    captionTemplate: z
      .enum(["bold-viral", "minimal-white", "gaming", "podcast", "cinematic"])
      .optional(),
  })
  .optional();

export const clipsRouter = Router();

clipsRouter.use(requireApiAuth);

clipsRouter.get("/", async (req, res) => {
  const projectIdParam =
    typeof req.query.projectId === "string" ? req.query.projectId.trim() : "";
  const categoryParam =
    typeof req.query.category === "string" ? req.query.category.trim() : "";
  const page = Math.max(1, Number(req.query.page || "1"));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || "24")));

  const baseQuery: Record<string, unknown> = { status: "ready" };
  if (projectIdParam) {
    if (!ObjectId.isValid(projectIdParam)) {
      res.status(400).json({ error: "Invalid projectId" });
      return;
    }
    baseQuery.projectId = new ObjectId(projectIdParam);
  }

  const filteredQuery: Record<string, unknown> = { ...baseQuery };
  if (categoryParam && categoryParam !== "All") {
    filteredQuery.category = categoryParam;
  }

  const { clips } = await getCollections();
  const [total, docs, categoryAgg] = await Promise.all([
    clips.countDocuments(filteredQuery),
    clips
      .find(filteredQuery)
      .sort({ score: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    clips
      .aggregate<{ _id: string; count: number }>([
        { $match: baseQuery },
        { $group: { _id: "$category", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ])
      .toArray(),
  ]);

  const totalAll = categoryAgg.reduce((sum, c) => sum + c.count, 0);

  res.json({
    page,
    limit,
    total,
    totalAll,
    categories: categoryAgg.map((c) => ({ name: c._id, count: c.count })),
    clips: docs.map(serializeClip),
  });
});

// Register /zip BEFORE /:id so "zip" is never matched as an ObjectId
clipsRouter.get("/zip", async (req, res) => {
  const projectIdParam =
    typeof req.query.projectId === "string" ? req.query.projectId.trim() : "";
  const idsParam = typeof req.query.ids === "string" ? req.query.ids.trim() : "";

  const query: Record<string, unknown> = {
    status: "ready",
    "cloudinary.secureUrl": { $exists: true },
  };

  if (projectIdParam) {
    if (!ObjectId.isValid(projectIdParam)) {
      res.status(400).json({ error: "Invalid projectId" });
      return;
    }
    query.projectId = new ObjectId(projectIdParam);
  } else if (idsParam) {
    const validIds = idsParam
      .split(",")
      .map((s) => s.trim())
      .filter((s) => ObjectId.isValid(s))
      .map((s) => new ObjectId(s));
    if (validIds.length === 0) {
      res.status(400).json({ error: "No valid clip IDs" });
      return;
    }
    query._id = { $in: validIds };
  }

  const { clips } = await getCollections();
  const clipDocs = await clips
    .find(query)
    .sort({ score: -1, createdAt: 1 })
    .limit(50)
    .toArray();

  if (clipDocs.length === 0) {
    res.status(404).json({ error: "No ready Shorts found to download" });
    return;
  }

  res.status(200).set({
    "Content-Type": "application/zip",
    "Content-Disposition": 'attachment; filename="clipforge-shorts.zip"',
  });

  const archive = new ZipArchive({ zlib: { level: 5 } });
  const passThrough = new PassThrough();
  archive.pipe(passThrough);
  passThrough.pipe(res);

  try {
    for (let i = 0; i < clipDocs.length; i++) {
      const c = clipDocs[i];
      const url = c.cloudinary?.secureUrl;
      if (!url) continue;
      const upstream = await fetch(url);
      if (!upstream.ok || !upstream.body) continue;
      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as import("stream/web").ReadableStream
      );
      const name = `${String(i + 1).padStart(2, "0")}-${slugify(c.title, 50, "short")}.${
        c.cloudinary?.format || "mp4"
      }`;
      archive.append(nodeStream, { name });
    }
    await archive.finalize();
  } catch (err) {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    archive.destroy(errorObj);
    res.destroy(errorObj);
  }
});

clipsRouter.get("/:id", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid clip ID" });
    return;
  }

  const clipId = new ObjectId(id);
  const { clips, projects, sourceVideos, transcripts, jobs } =
    await getCollections();

  const clip = await clips.findOne({ _id: clipId });
  if (!clip) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  const [project, sourceVideo, transcript, activeRenderJob] = await Promise.all([
    projects.findOne({ _id: clip.projectId }),
    sourceVideos.findOne({ projectId: clip.projectId }),
    transcripts.findOne({ projectId: clip.projectId }),
    jobs.findOne(
      {
        clipId,
        type: "rerender_clip",
        status: { $nin: ["completed", "failed", "cancelled"] },
      },
      { sort: { createdAt: -1 } }
    ),
  ]);

  res.json({
    clip: serializeClip(clip),
    project: project ? serializeProject(project) : null,
    sourceVideo: sourceVideo ? serializeSourceVideo(sourceVideo) : null,
    transcript: transcript ? serializeTranscript(transcript) : null,
    activeJobId: activeRenderJob?._id?.toString() ?? null,
  });
});

clipsRouter.patch("/:id", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid clip ID" });
    return;
  }

  const parsed = patchClipSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || "Invalid clip update",
    });
    return;
  }

  const clipId = new ObjectId(id);
  const { clips, transcripts, sourceVideos } = await getCollections();
  const existing = await clips.findOne({ _id: clipId });
  if (!existing) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  const [transcript, sourceVideo] = await Promise.all([
    transcripts.findOne({ projectId: existing.projectId }),
    sourceVideos.findOne({ projectId: existing.projectId }),
  ]);

  const maxDuration = sourceVideo?.cloudinary?.duration || 36000;
  let nextStart = parsed.data.start ?? existing.start;
  let nextEnd = parsed.data.end ?? existing.end;

  if (parsed.data.snapToWords && transcript?.words?.length) {
    const sIdx = findNearestWordIndexByStart(transcript.words, nextStart);
    const eIdx = findNearestWordIndexByEnd(transcript.words, nextEnd);
    if (sIdx >= 0) nextStart = transcript.words[sIdx].start;
    if (eIdx >= 0) nextEnd = transcript.words[eIdx].end;
  }

  nextStart = Math.max(0, Math.min(nextStart, maxDuration - 3));
  nextEnd = Math.min(maxDuration, Math.max(nextStart + 3, nextEnd));
  if (nextEnd - nextStart > 60) {
    nextEnd = nextStart + 60;
  }

  const duration = Math.round((nextEnd - nextStart) * 100) / 100;
  const hashtags = parsed.data.hashtags
    ? parsed.data.hashtags
        .map((t) => {
          const clean = t.trim().replace(/^#+/, "").replace(/\s+/g, "");
          return clean ? `#${clean}` : "";
        })
        .filter(Boolean)
    : undefined;

  const updated = await clips.findOneAndUpdate(
    { _id: clipId },
    {
      $set: {
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data.description !== undefined
          ? { description: parsed.data.description }
          : {}),
        ...(hashtags ? { hashtags } : {}),
        ...(parsed.data.captionTemplate
          ? { captionTemplate: parsed.data.captionTemplate }
          : {}),
        start: Math.round(nextStart * 100) / 100,
        end: Math.round(nextEnd * 100) / 100,
        duration,
        editedByUser: true,
        updatedAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );

  res.json({ clip: serializeClip(updated ?? existing) });
});

clipsRouter.delete("/:id", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid clip ID" });
    return;
  }

  const clipId = new ObjectId(id);
  const { clips } = await getCollections();
  const existing = await clips.findOne({ _id: clipId });
  if (!existing) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  if (existing.cloudinary?.publicId) {
    await deleteCloudinaryAsset(existing.cloudinary.publicId, "video").catch(
      () => {}
    );
  }
  await clips.deleteOne({ _id: clipId });

  res.json({ ok: true, deletedId: id });
});

clipsRouter.get("/:id/download", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid clip ID" });
    return;
  }

  const { clips } = await getCollections();
  const clip = await clips.findOne({ _id: new ObjectId(id) });
  if (!clip?.cloudinary?.secureUrl) {
    res.status(404).json({ error: "Rendered clip video not available yet" });
    return;
  }

  const upstream = await fetch(clip.cloudinary.secureUrl);
  if (!upstream.ok || !upstream.body) {
    res.status(502).json({ error: "Failed to fetch clip from Cloudinary" });
    return;
  }

  const filename = `${slugify(clip.title)}.${clip.cloudinary.format || "mp4"}`;
  res.status(200).set({
    "Content-Type": "video/mp4",
    "Content-Disposition": `attachment; filename="${filename}"`,
    ...(clip.cloudinary.bytes
      ? { "Content-Length": String(clip.cloudinary.bytes) }
      : {}),
  });

  const nodeStream = Readable.fromWeb(
    upstream.body as unknown as import("stream/web").ReadableStream
  );
  nodeStream.pipe(res);
});

clipsRouter.post("/:id/render", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid clip ID" });
    return;
  }

  const body =
    req.body && Object.keys(req.body as Record<string, unknown>).length > 0
      ? req.body
      : undefined;

  const parsed = renderBodySchema.safeParse(body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || "Invalid render options",
    });
    return;
  }

  const clipId = new ObjectId(id);
  const { clips, jobs, sourceVideos } = await getCollections();
  const clip = await clips.findOne({ _id: clipId });
  if (!clip) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  const existingActive = await jobs.findOne({
    clipId,
    type: "rerender_clip",
    status: { $nin: ["completed", "failed", "cancelled"] },
  });
  if (existingActive) {
    res.json({
      clip: serializeClip(clip),
      job: serializeJob(existingActive),
    });
    return;
  }

  const sourceVideo = await sourceVideos.findOne({ projectId: clip.projectId });
  if (sourceVideo?.storageMode === "temp" && !sourceVideo.localTempPath) {
    res.status(400).json({
      error:
        "Large temporary source video was auto-deleted after Shorts extraction. Metadata edits can still be saved via Save details.",
    });
    return;
  }
  const maxDuration = sourceVideo?.cloudinary?.duration || 36000;

  let nextStart = parsed.data?.start ?? clip.start;
  let nextEnd = parsed.data?.end ?? clip.end;
  nextStart = Math.max(0, Math.min(nextStart, maxDuration - 3));
  nextEnd = Math.min(maxDuration, Math.max(nextStart + 3, nextEnd));
  if (nextEnd - nextStart > 60) nextEnd = nextStart + 60;

  const updated = await clips.findOneAndUpdate(
    { _id: clipId },
    {
      $set: {
        ...(parsed.data?.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data?.description !== undefined
          ? { description: parsed.data.description }
          : {}),
        ...(parsed.data?.hashtags ? { hashtags: parsed.data.hashtags } : {}),
        ...(parsed.data?.captionTemplate
          ? { captionTemplate: parsed.data.captionTemplate }
          : {}),
        start: Math.round(nextStart * 100) / 100,
        end: Math.round(nextEnd * 100) / 100,
        duration: Math.round((nextEnd - nextStart) * 100) / 100,
        status: "rendering",
        editedByUser: true,
        updatedAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );

  const job = await enqueueJob({
    projectId: clip.projectId,
    type: "rerender_clip",
    clipId,
  });

  res.status(201).json({
    clip: serializeClip(updated ?? clip),
    job: serializeJob(job),
  });
});
