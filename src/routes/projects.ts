import fsp from "node:fs/promises";
import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { requireApiAuth } from "@/lib/auth";
import { deleteCloudinaryAsset } from "@/lib/cloudinary";
import { getCollections } from "@/lib/db";
import { getEnv } from "@/lib/env";
import { listProjectsPaginated } from "@/lib/projectsList";
import { enqueueJob } from "@/lib/queue";
import {
  serializeClip,
  serializeJob,
  serializeProject,
  serializeSourceVideo,
  serializeTranscript,
} from "@/lib/serializers";
import { transcriptToSrt } from "@/lib/subtitles";
import {
  cleanupTempFile,
  cleanupTempUploadById,
  isPathInsideTempUploadsDir,
} from "@/lib/tempUploads";

const cloudinaryMetaSchema = z.object({
  publicId: z.string().min(1),
  assetId: z.string().optional(),
  secureUrl: z.string().min(1),
  bytes: z.number().nonnegative(),
  format: z.string().min(1),
  duration: z.number().nonnegative().default(0),
  width: z.number().nonnegative().default(0),
  height: z.number().nonnegative().default(0),
});

const customThumbnailSchema = z
  .object({
    publicId: z.string().min(1),
    secureUrl: z.string().url(),
    bytes: z.number().nonnegative(),
    width: z.number().nonnegative().optional(),
    height: z.number().nonnegative().optional(),
  })
  .optional();

const createProjectSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  mode: z.enum(["fixed", "auto"]).default("auto"),
  requestedCount: z.number().int().min(1).max(50).default(5),
  maxClips: z.number().int().min(1).max(50).optional(),
  clipDuration: z.number().int().min(10).max(60).optional(),
  language: z.string().trim().min(1).max(40).default("auto"),
  captionTemplate: z
    .enum(["bold-viral", "minimal-white", "gaming", "podcast", "cinematic"])
    .default("bold-viral"),
  layoutMode: z
    .enum(["smart-portrait", "clean-fit", "crop-fill", "blur-fit"])
    .default("smart-portrait"),
  customThumbnail: customThumbnailSchema,
  permissionConfirmed: z.boolean().default(false),
  sourceVideo: z.object({
    originalFilename: z.string().trim().min(1).max(260),
    storageMode: z.enum(["cloudinary", "temp"]).default("cloudinary"),
    tempUploadId: z.string().trim().optional(),
    localTempPath: z.string().trim().optional(),
    cloudinary: cloudinaryMetaSchema,
    youtubeMeta: z
      .object({
        title: z.string(),
        thumbnail: z.string(),
        url: z.string(),
      })
      .optional(),
  }),
});

const startSchema = z
  .object({
    mode: z.enum(["fixed", "auto"]).optional(),
    requestedCount: z.number().int().min(1).max(50).optional(),
    maxClips: z.number().int().min(1).max(50).optional(),
    clipDuration: z.number().int().min(10).max(60).optional(),
    language: z.string().trim().min(1).max(40).optional(),
    captionTemplate: z
      .enum(["bold-viral", "minimal-white", "gaming", "podcast", "cinematic"])
      .optional(),
    layoutMode: z
      .enum(["smart-portrait", "clean-fit", "crop-fill", "blur-fit"])
      .optional(),
    customThumbnail: customThumbnailSchema,
    permissionConfirmed: z.boolean().optional(),
  })
  .optional();

export const projectsRouter = Router();

projectsRouter.use(requireApiAuth);

projectsRouter.get("/", async (req, res) => {
  const page = Math.max(1, Number(req.query.page || "1"));
  const limit = Math.min(50, Math.max(1, Number(req.query.limit || "12")));
  const statusFilter =
    typeof req.query.status === "string" ? req.query.status.trim() : undefined;

  const data = await listProjectsPaginated({ page, limit, statusFilter });
  res.json(data);
});

projectsRouter.post("/", async (req, res) => {
  const parsed = createProjectSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || "Invalid project payload",
    });
    return;
  }

  const data = parsed.data;
  if (data.sourceVideo.storageMode === "temp") {
    if (
      !data.sourceVideo.localTempPath ||
      !isPathInsideTempUploadsDir(data.sourceVideo.localTempPath)
    ) {
      res.status(400).json({ error: "Invalid temporary video path." });
      return;
    }
  } else if (!/^https?:\/\//i.test(data.sourceVideo.cloudinary.secureUrl)) {
    res.status(400).json({ error: "Invalid Cloudinary video URL." });
    return;
  }

  const env = getEnv();
  const { projects, sourceVideos } = await getCollections();
  const now = new Date();

  const defaultTitle = data.sourceVideo.originalFilename
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .trim();

  const projectId = new ObjectId();
  const sourceVideoId = new ObjectId();

  await projects.insertOne({
    _id: projectId,
    title: data.title || defaultTitle || "Untitled project",
    status: "draft",
    mode: data.mode,
    requestedCount: data.requestedCount,
    maxClips: data.maxClips ?? env.MAX_AUTO_CLIPS,
    clipDuration: data.clipDuration ?? env.DEFAULT_CLIP_DURATION,
    language: data.language,
    captionTemplate: data.captionTemplate,
    layoutMode: data.layoutMode,
    ...(data.customThumbnail ? { customThumbnail: data.customThumbnail } : {}),
    sourceVideoId,
    createdAt: now,
    updatedAt: now,
  });

  await sourceVideos.insertOne({
    _id: sourceVideoId,
    projectId,
    storageMode: data.sourceVideo.storageMode,
    ...(data.sourceVideo.tempUploadId
      ? { tempUploadId: data.sourceVideo.tempUploadId }
      : {}),
    ...(data.sourceVideo.localTempPath
      ? { localTempPath: data.sourceVideo.localTempPath }
      : {}),
    cloudinary: data.sourceVideo.cloudinary,
    originalFilename: data.sourceVideo.originalFilename,
    ...(data.sourceVideo.youtubeMeta
      ? { youtubeMeta: data.sourceVideo.youtubeMeta }
      : {}),
    permissionConfirmed: data.permissionConfirmed,
    createdAt: now,
    updatedAt: now,
  });

  res.status(201).json({
    projectId: projectId.toString(),
    sourceVideoId: sourceVideoId.toString(),
    status: "draft",
  });
});

projectsRouter.get("/:id", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid project ID" });
    return;
  }

  const projectId = new ObjectId(id);
  const { projects, sourceVideos, jobs, transcripts, clips } =
    await getCollections();

  const [project, sourceVideo, jobList, transcript, clipList] =
    await Promise.all([
      projects.findOne({ _id: projectId }),
      sourceVideos.findOne({ projectId }),
      jobs.find({ projectId }).sort({ createdAt: -1 }).limit(10).toArray(),
      transcripts.findOne({ projectId }),
      clips.find({ projectId }).sort({ score: -1, start: 1 }).toArray(),
    ]);

  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  res.json({
    project: serializeProject(project),
    sourceVideo: sourceVideo ? serializeSourceVideo(sourceVideo) : null,
    latestJob: jobList[0] ? serializeJob(jobList[0]) : null,
    jobs: jobList.map(serializeJob),
    transcript: transcript ? serializeTranscript(transcript) : null,
    clips: clipList.map(serializeClip),
  });
});

projectsRouter.delete("/:id", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid project ID" });
    return;
  }

  const projectId = new ObjectId(id);
  const { projects, sourceVideos, transcripts, clips, jobs } =
    await getCollections();

  const [project, sourceList, clipList] = await Promise.all([
    projects.findOne({ _id: projectId }),
    sourceVideos.find({ projectId }).toArray(),
    clips.find({ projectId }).toArray(),
  ]);

  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  for (const s of sourceList) {
    if (s.storageMode === "temp") {
      await cleanupTempFile(s.localTempPath);
      if (s.tempUploadId) await cleanupTempUploadById(s.tempUploadId);
    } else if (s.cloudinary?.publicId) {
      await deleteCloudinaryAsset(s.cloudinary.publicId, "video").catch(
        () => {}
      );
    }
  }
  for (const c of clipList) {
    if (c.cloudinary?.publicId) {
      await deleteCloudinaryAsset(c.cloudinary.publicId, "video").catch(
        () => {}
      );
    }
  }
  if (project.customThumbnail?.publicId) {
    await deleteCloudinaryAsset(project.customThumbnail.publicId, "image").catch(
      () => {}
    );
  }

  await Promise.all([
    projects.deleteOne({ _id: projectId }),
    sourceVideos.deleteMany({ projectId }),
    transcripts.deleteMany({ projectId }),
    clips.deleteMany({ projectId }),
    jobs.deleteMany({ projectId }),
  ]);

  res.json({ ok: true, deletedId: id });
});

projectsRouter.post("/:id/start", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid project ID" });
    return;
  }

  const body =
    req.body && Object.keys(req.body as Record<string, unknown>).length > 0
      ? req.body
      : undefined;

  const parsed = startSchema.safeParse(body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || "Invalid start options",
    });
    return;
  }

  const projectId = new ObjectId(id);
  const { projects, sourceVideos, jobs } = await getCollections();

  const project = await projects.findOne({ _id: projectId });
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const sourceVideo = project.sourceVideoId
    ? await sourceVideos.findOne({ _id: project.sourceVideoId })
    : await sourceVideos.findOne({ projectId });

  const hasTempFile =
    sourceVideo?.storageMode === "temp" &&
    Boolean(sourceVideo.localTempPath) &&
    (await fsp
      .access(sourceVideo.localTempPath!)
      .then(() => true)
      .catch(() => false));

  if (!hasTempFile && !sourceVideo?.cloudinary?.secureUrl?.startsWith("http")) {
    res.status(400).json({ error: "Upload a video file before generating Shorts." });
    return;
  }

  const confirmed =
    parsed.data?.permissionConfirmed ?? sourceVideo?.permissionConfirmed;
  if (!confirmed) {
    res.status(400).json({
      error: "You must confirm that you own or have permission to edit this video.",
    });
    return;
  }

  const activeJob = await jobs.findOne({
    projectId,
    type: "process_project",
    status: { $nin: ["completed", "failed", "cancelled"] },
  });
  if (activeJob) {
    res.json({
      project: serializeProject(project),
      job: serializeJob(activeJob),
    });
    return;
  }

  const now = new Date();
  await sourceVideos.updateOne(
    { _id: sourceVideo!._id },
    { $set: { permissionConfirmed: true, updatedAt: now } }
  );

  const updatedProject = await projects.findOneAndUpdate(
    { _id: projectId },
    {
      $set: {
        status: "queued",
        ...(parsed.data?.mode ? { mode: parsed.data.mode } : {}),
        ...(parsed.data?.requestedCount
          ? { requestedCount: parsed.data.requestedCount }
          : {}),
        ...(parsed.data?.maxClips ? { maxClips: parsed.data.maxClips } : {}),
        ...(parsed.data?.clipDuration
          ? { clipDuration: parsed.data.clipDuration }
          : {}),
        ...(parsed.data?.language ? { language: parsed.data.language } : {}),
        ...(parsed.data?.captionTemplate
          ? { captionTemplate: parsed.data.captionTemplate }
          : {}),
        ...(parsed.data?.layoutMode
          ? { layoutMode: parsed.data.layoutMode }
          : {}),
        ...(parsed.data?.customThumbnail
          ? { customThumbnail: parsed.data.customThumbnail }
          : {}),
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  const job = await enqueueJob({ projectId, type: "process_project" });

  res.status(201).json({
    project: serializeProject(updatedProject ?? project),
    job: serializeJob(job),
  });
});

projectsRouter.get("/:id/transcript", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid project ID" });
    return;
  }

  const projectId = new ObjectId(id);
  const { transcripts } = await getCollections();
  const doc = await transcripts.findOne({ projectId });

  if (!doc) {
    res.status(404).json({ error: "Transcript not found for this project" });
    return;
  }

  if (req.query.format === "srt") {
    const srt = transcriptToSrt({
      segments: doc.segments,
      words: doc.words,
    });
    res
      .status(200)
      .set({
        "Content-Type": "application/x-subrip; charset=utf-8",
        "Content-Disposition": `attachment; filename="transcript-${id}.srt"`,
      })
      .send(srt);
    return;
  }

  res.json({
    projectId: id,
    language: doc.language,
    segments: doc.segments,
    words: doc.words,
    fullText: doc.fullText,
    updatedAt: doc.updatedAt.toISOString(),
  });
});
