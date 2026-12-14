import { ObjectId } from "mongodb";
import { getCollections } from "./db";
import type { JobDoc, JobStatus } from "@/types/db";

const TERMINAL_STATUSES: JobStatus[] = ["completed", "failed", "cancelled"];

export function toFriendlyJobError(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw || "Unknown error");

  if (/cancel/i.test(msg)) {
    return "Job cancelled by user.";
  }
  if (/does not contain an audio track/i.test(msg)) {
    return "Video me koi audio track nahi hai. Voice/audio wala video upload karo.";
  }
  if (/ENOENT|ffmpeg/i.test(msg)) {
    return `Video processing error: ${msg}.`;
  }
  if (/(?<![.\d])503(?![.\d])|UNAVAILABLE|high demand/i.test(msg)) {
    return "Gemini AI server abhi busy hai (503). Thodi der baad Retry dabao.";
  }
  if (/(?<![.\d])429(?![.\d])|rate.?limit|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
    return `API rate limit hit hui (${msg}). Thodi der baad Retry dabao.`;
  }
  if (/cloudinary|(?<![.\d])413(?![.\d])|too large|maximum/i.test(msg)) {
    return `Cloudinary upload issue: ${msg}. Agar file 100 MB se badi hai to compress karke upload karo.`;
  }
  if (/ECONNREFUSED|ETIMEDOUT|Mongo/i.test(msg)) {
    return `Database connection error: ${msg}. Check karo ki MongoDB chal raha hai.`;
  }
  return msg;
}

export async function enqueueJob(params: {
  projectId: ObjectId;
  type: "process_project" | "rerender_clip";
  clipId?: ObjectId;
}): Promise<JobDoc> {
  const { jobs } = await getCollections();
  const now = new Date();
  const doc: JobDoc = {
    projectId: params.projectId,
    type: params.type,
    status: "queued",
    progress: 0,
    step: "Queued",
    attempts: 0,
    cancelRequested: false,
    ...(params.clipId ? { clipId: params.clipId } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const res = await jobs.insertOne(doc);
  return { ...doc, _id: res.insertedId };
}

export async function requeueStaleJobs(
  staleThresholdMs = 2 * 60 * 1000
): Promise<number> {
  const { jobs } = await getCollections();
  const cutoff = new Date(Date.now() - staleThresholdMs);
  const now = new Date();

  const res = await jobs.updateMany(
    {
      status: { $nin: ["queued", ...TERMINAL_STATUSES] },
      cancelRequested: false,
      $or: [
        { heartbeatAt: { $lt: cutoff } },
        { heartbeatAt: { $exists: false }, lockedAt: { $lt: cutoff } },
      ],
    },
    {
      $set: {
        status: "queued",
        step: "Re-queued after worker restart",
        updatedAt: now,
      },
      $unset: {
        lockedBy: "",
        lockedAt: "",
        heartbeatAt: "",
      },
    }
  );

  return res.modifiedCount;
}

export async function claimNextJob(workerId: string): Promise<JobDoc | null> {
  const { jobs } = await getCollections();
  const now = new Date();

  const claimed = await jobs.findOneAndUpdate(
    { status: "queued", cancelRequested: false },
    {
      $set: {
        status: "processing",
        lockedBy: workerId,
        lockedAt: now,
        heartbeatAt: now,
        updatedAt: now,
      },
      $inc: { attempts: 1 },
    },
    {
      sort: { createdAt: 1 },
      returnDocument: "after",
    }
  );

  return claimed ?? null;
}

export async function updateJobProgress(
  jobId: ObjectId,
  patch: {
    status?: JobStatus;
    progress?: number;
    step?: string;
  }
): Promise<void> {
  const { jobs } = await getCollections();
  const now = new Date();
  await jobs.updateOne(
    { _id: jobId },
    {
      $set: {
        ...(patch.status ? { status: patch.status } : {}),
        ...(typeof patch.progress === "number"
          ? { progress: Math.max(0, Math.min(100, Math.round(patch.progress))) }
          : {}),
        ...(patch.step ? { step: patch.step } : {}),
        heartbeatAt: now,
        updatedAt: now,
      },
    }
  );
}

export async function heartbeatJob(jobId: ObjectId): Promise<void> {
  const { jobs } = await getCollections();
  const now = new Date();
  await jobs.updateOne(
    { _id: jobId },
    { $set: { heartbeatAt: now, updatedAt: now } }
  );
}

export async function isJobCancelRequested(jobId: ObjectId): Promise<boolean> {
  const { jobs } = await getCollections();
  const doc = await jobs.findOne(
    { _id: jobId },
    { projection: { cancelRequested: 1 } }
  );
  return Boolean(doc?.cancelRequested);
}

export async function markJobCompleted(
  jobId: ObjectId,
  step = "Completed"
): Promise<void> {
  const { jobs } = await getCollections();
  const now = new Date();
  await jobs.updateOne(
    { _id: jobId },
    {
      $set: {
        status: "completed",
        progress: 100,
        step,
        updatedAt: now,
      },
      $unset: { lockedBy: "", lockedAt: "" },
    }
  );
}

export async function markJobFailed(
  jobId: ObjectId,
  rawError: unknown
): Promise<string> {
  const { jobs } = await getCollections();
  const now = new Date();
  const friendly = toFriendlyJobError(rawError);
  await jobs.updateOne(
    { _id: jobId },
    {
      $set: {
        status: "failed",
        step: "Failed",
        error: friendly,
        updatedAt: now,
      },
      $unset: { lockedBy: "", lockedAt: "" },
    }
  );
  return friendly;
}

export async function markJobCancelled(jobId: ObjectId): Promise<void> {
  const { jobs } = await getCollections();
  const now = new Date();
  await jobs.updateOne(
    { _id: jobId },
    {
      $set: {
        status: "cancelled",
        step: "Cancelled",
        updatedAt: now,
      },
      $unset: { lockedBy: "", lockedAt: "" },
    }
  );
}

export async function requestJobCancel(jobId: ObjectId): Promise<JobDoc | null> {
  const { jobs, projects } = await getCollections();
  const now = new Date();
  const job = await jobs.findOne({ _id: jobId });
  if (!job) return null;

  if (job.status === "queued") {
    const updated = await jobs.findOneAndUpdate(
      { _id: jobId },
      {
        $set: {
          status: "cancelled",
          step: "Cancelled",
          cancelRequested: true,
          updatedAt: now,
        },
      },
      { returnDocument: "after" }
    );
    if (job.type === "process_project") {
      await projects.updateOne(
        { _id: job.projectId },
        { $set: { status: "cancelled", updatedAt: now } }
      );
    }
    return updated ?? null;
  }

  return (
    (await jobs.findOneAndUpdate(
      { _id: jobId },
      { $set: { cancelRequested: true, step: "Cancelling...", updatedAt: now } },
      { returnDocument: "after" }
    )) ?? null
  );
}

export async function retryJob(jobId: ObjectId): Promise<JobDoc | null> {
  const { jobs, projects } = await getCollections();
  const now = new Date();
  const updated = await jobs.findOneAndUpdate(
    { _id: jobId, status: { $in: ["failed", "cancelled"] } },
    {
      $set: {
        status: "queued",
        progress: 0,
        step: "Queued for retry",
        cancelRequested: false,
        updatedAt: now,
      },
      $unset: {
        error: "",
        lockedBy: "",
        lockedAt: "",
        heartbeatAt: "",
      },
    },
    { returnDocument: "after" }
  );

  if (updated && updated.type === "process_project") {
    await projects.updateOne(
      { _id: updated.projectId },
      { $set: { status: "queued", updatedAt: now } }
    );
  }
  return updated ?? null;
}
