import fs from "fs/promises";
import os from "os";
import path from "path";
import { loadBackendEnv } from "../src/lib/loadEnv";

loadBackendEnv();

import { closeMongo, ensureIndexes, getCollections } from "../src/lib/db";
import { probeMedia } from "../src/lib/ffmpeg";
import {
  claimNextJob,
  heartbeatJob,
  isJobCancelRequested,
  markJobCancelled,
  markJobCompleted,
  markJobFailed,
  requeueStaleJobs,
  updateJobProgress,
} from "../src/lib/queue";
import { cleanupTempFile } from "../src/lib/tempUploads";
import type { JobDoc } from "../src/types/db";
import { runAnalyzeStep } from "./pipeline/analyze";
import { downloadSourceVideo } from "./pipeline/downloadSource";
import { runRenderClipsStep } from "./pipeline/renderClips";
import { runRerenderClipPipeline } from "./pipeline/rerenderClip";
import { runTranscribeStep } from "./pipeline/transcribe";

const WORKER_ID = `worker-${process.pid}`;
const POLL_MS = 2000;
const HEARTBEAT_MS = 10_000;

let shuttingDown = false;
let activeProcessing = false;

async function processJob(job: JobDoc) {
  const jobId = job._id!;
  const { projects, sourceVideos } = await getCollections();
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "clipforge-job-"));
  const hbTimer = setInterval(() => {
    void heartbeatJob(jobId).catch(() => {});
  }, HEARTBEAT_MS);

  try {
    const project = await projects.findOne({ _id: job.projectId });
    if (!project) {
      throw new Error("Project not found");
    }

    const sourceVideo = project.sourceVideoId
      ? await sourceVideos.findOne({ _id: project.sourceVideoId })
      : await sourceVideos.findOne({ projectId: job.projectId });

    const isTempSource = sourceVideo?.storageMode === "temp";
    const hasTempSource = Boolean(
      isTempSource &&
        sourceVideo?.localTempPath &&
        (await fs
          .access(sourceVideo.localTempPath)
          .then(() => true)
          .catch(() => false))
    );

    if (
      !sourceVideo ||
      (!hasTempSource && !sourceVideo.cloudinary?.secureUrl?.startsWith("http"))
    ) {
      throw new Error(
        isTempSource
          ? "Temporary source video is missing or already cleaned up."
          : "Source video file is missing for this project"
      );
    }

    if (job.type === "process_project") {
      await projects.updateOne(
        { _id: job.projectId },
        { $set: { status: "processing", updatedAt: new Date() } }
      );
    }

    let sourcePath: string;
    if (hasTempSource && sourceVideo.localTempPath) {
      await updateJobProgress(jobId, {
        status: "processing",
        progress: 8,
        step: "Loading temporary source video...",
      });
      sourcePath = sourceVideo.localTempPath;
    } else {
      await updateJobProgress(jobId, {
        status: "processing",
        progress: 8,
        step: "Downloading source video...",
      });

      sourcePath = await downloadSourceVideo({
        url: sourceVideo.cloudinary.secureUrl,
        destDir: workDir,
        filename: sourceVideo.originalFilename,
        shouldCancel: () => isJobCancelRequested(jobId),
      });
    }

    if (await isJobCancelRequested(jobId)) {
      throw new Error("Job cancelled by user");
    }

    if (job.type === "rerender_clip") {
      if (!job.clipId) {
        throw new Error("clipId missing on rerender_clip job");
      }
      await runRerenderClipPipeline({
        jobId,
        clipId: job.clipId,
        sourceVideoPath: sourcePath,
      });
      await markJobCompleted(jobId, "Clip re-rendered");
      return;
    }

    // Full project pipeline
    const probed = await probeMedia(sourcePath);
    const videoDuration =
      probed.duration > 0 ? probed.duration : sourceVideo.cloudinary.duration;

    const transcript = await runTranscribeStep({
      jobId,
      projectId: job.projectId,
      sourceVideoPath: sourcePath,
      language: project.language,
    });

    if (await isJobCancelRequested(jobId)) {
      throw new Error("Job cancelled by user");
    }

    const { clips, shortfallReason } = await runAnalyzeStep({
      jobId,
      projectId: job.projectId,
      transcript,
      mode: project.mode,
      requestedCount: project.requestedCount,
      maxClips: project.maxClips,
      clipDuration: project.clipDuration,
      videoDuration,
      language: project.language,
      captionTemplate: project.captionTemplate,
    });

    if (await isJobCancelRequested(jobId)) {
      throw new Error("Job cancelled by user");
    }

    await runRenderClipsStep({
      jobId,
      sourceVideoPath: sourcePath,
      clips,
      words: transcript.words,
    });

    await updateJobProgress(jobId, {
      status: "uploading_results",
      progress: 99,
      step: "Saving results",
    });

    await projects.updateOne(
      { _id: job.projectId },
      { $set: { status: "completed", updatedAt: new Date() } }
    );

    const completionMsg = shortfallReason
      ? `Completed (${clips.length} Shorts: ${shortfallReason})`
      : `Completed (${clips.length} Shorts ready)`;
    await markJobCompleted(jobId, completionMsg);

    const { clips: clipsCol, jobs: jobsCol } = await getCollections();
    // Auto-delete large temporary source video after Shorts have been extracted & uploaded to Cloudinary
    if (sourceVideo.storageMode === "temp" && sourceVideo.localTempPath) {
      const pendingRerender = await jobsCol.countDocuments({
        projectId: job.projectId,
        type: "rerender_clip",
        status: { $in: ["queued", "processing", "rendering", "uploading_results"] },
      });
      if (pendingRerender === 0) {
        await cleanupTempFile(sourceVideo.localTempPath);
        await sourceVideos.updateOne(
          { _id: sourceVideo._id },
          {
            $set: { tempCleanedAt: new Date(), updatedAt: new Date() },
            $unset: { localTempPath: "" },
          }
        );
      }
    }
    void clipsCol;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const cancelled =
      /cancelled by user/i.test(msg) || (await isJobCancelRequested(jobId));
    const { clips: clipsCol } = await getCollections();

    if (cancelled) {
      await markJobCancelled(jobId);
      if (job.type === "process_project") {
        await projects.updateOne(
          { _id: job.projectId },
          { $set: { status: "cancelled", updatedAt: new Date() } }
        );
      } else if (job.type === "rerender_clip" && job.clipId) {
        const existingClip = await clipsCol.findOne({ _id: job.clipId });
        if (existingClip) {
          await clipsCol.updateOne(
            { _id: job.clipId },
            {
              $set: {
                status: existingClip.cloudinary?.secureUrl ? "ready" : "failed",
                updatedAt: new Date(),
              },
            }
          );
        }
      }
    } else {
      await markJobFailed(jobId, err);
      if (job.type === "process_project") {
        await projects.updateOne(
          { _id: job.projectId },
          { $set: { status: "failed", updatedAt: new Date() } }
        );
      } else if (job.type === "rerender_clip" && job.clipId) {
        const existingClip = await clipsCol.findOne({ _id: job.clipId });
        if (existingClip) {
          await clipsCol.updateOne(
            { _id: job.clipId },
            {
              $set: {
                status: existingClip.cloudinary?.secureUrl ? "ready" : "failed",
                updatedAt: new Date(),
              },
            }
          );
        }
      }
    }
  } finally {
    clearInterval(hbTimer);
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function pollLoop() {
  if (!process.env.MONGODB_URI) {
    console.log(
      "[worker] [MISSING  ] MONGODB_URI not set yet — waiting before polling jobs."
    );
    return;
  }

  try {
    await ensureIndexes();
    console.log("[worker] [CONNECTED] MongoDB connected & indexes verified.");
  } catch (err) {
    console.error(
      "[worker] [ERROR    ] MongoDB connection failed:",
      err instanceof Error ? err.message : String(err)
    );
    throw err;
  }

  const recovered = await requeueStaleJobs();
  if (recovered > 0) {
    console.log(`[worker] Re-queued ${recovered} stale job(s) on startup.`);
  }
  console.log(`[worker] ${WORKER_ID} ready and polling MongoDB every ${POLL_MS}ms.`);

  while (!shuttingDown) {
    if (!activeProcessing) {
      try {
        const job = await claimNextJob(WORKER_ID);
        if (job) {
          activeProcessing = true;
          console.log(
            `[worker] Claimed job ${job._id?.toString()} (${job.type})`
          );
          await processJob(job);
          activeProcessing = false;
          continue;
        }
      } catch (err) {
        activeProcessing = false;
        console.error(
          "[worker] Poll error:",
          err instanceof Error ? err.message : err
        );
      }
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[worker] Shutting down...");
  await closeMongo();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

void pollLoop();
