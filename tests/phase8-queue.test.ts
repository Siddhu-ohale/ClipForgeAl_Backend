import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId } from "mongodb";

const mockJobsCollection = {
  insertOne: vi.fn(),
  updateMany: vi.fn(),
  findOneAndUpdate: vi.fn(),
  updateOne: vi.fn(),
  findOne: vi.fn(),
};

const mockProjectsCollection = {
  updateOne: vi.fn(),
};

vi.mock("@/lib/db", () => ({
  getCollections: async () => ({
    jobs: mockJobsCollection,
    projects: mockProjectsCollection,
  }),
}));

import {
  claimNextJob,
  requeueStaleJobs,
  requestJobCancel,
  retryJob,
  toFriendlyJobError,
} from "@/lib/queue";

describe("Phase 8: job queue and error formatting (mocked MongoDB)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("formats technical errors into readable Hinglish-assisted messages", () => {
    expect(toFriendlyJobError(new Error("429 Too Many Requests"))).toContain(
      "rate limit"
    );
    const ffmpegErr = toFriendlyJobError(
      new Error("Command failed: ffmpeg.exe -filter_complex (0.4292)")
    );
    expect(ffmpegErr).toContain("Video processing error");
    expect(ffmpegErr).not.toContain("rate limit");
    expect(
      toFriendlyJobError(new Error("This video does not contain an audio track"))
    ).toContain("audio track");
    expect(toFriendlyJobError(new Error("ECONNREFUSED 127.0.0.1:27017"))).toContain(
      "MongoDB"
    );
  });

  it("claims queued jobs atomically with findOneAndUpdate", async () => {
    const fakeJob = {
      _id: new ObjectId(),
      projectId: new ObjectId(),
      type: "process_project",
      status: "processing",
      progress: 0,
      step: "Queued",
      attempts: 1,
      cancelRequested: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mockJobsCollection.findOneAndUpdate.mockResolvedValue(fakeJob);

    const claimed = await claimNextJob("worker-123");
    expect(claimed?._id).toEqual(fakeJob._id);
    expect(mockJobsCollection.findOneAndUpdate).toHaveBeenCalledWith(
      { status: "queued", cancelRequested: false },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: "processing",
          lockedBy: "worker-123",
        }),
        $inc: { attempts: 1 },
      }),
      expect.objectContaining({ sort: { createdAt: 1 }, returnDocument: "after" })
    );
  });

  it("re-queues stale jobs older than 2 minutes", async () => {
    mockJobsCollection.updateMany.mockResolvedValue({ modifiedCount: 2 });
    const count = await requeueStaleJobs(120_000);
    expect(count).toBe(2);
    expect(mockJobsCollection.updateMany).toHaveBeenCalledTimes(1);
  });

  it("cancels queued jobs immediately and supports retry", async () => {
    const jobId = new ObjectId();
    const projectId = new ObjectId();

    mockJobsCollection.findOne.mockResolvedValue({
      _id: jobId,
      projectId,
      type: "process_project",
      status: "queued",
      cancelRequested: false,
    });
    mockJobsCollection.findOneAndUpdate.mockResolvedValue({
      _id: jobId,
      projectId,
      type: "process_project",
      status: "cancelled",
      cancelRequested: true,
    });

    const cancelled = await requestJobCancel(jobId);
    expect(cancelled?.status).toBe("cancelled");
    expect(mockProjectsCollection.updateOne).toHaveBeenCalled();

    mockJobsCollection.findOneAndUpdate.mockResolvedValue({
      _id: jobId,
      projectId,
      type: "process_project",
      status: "queued",
      progress: 0,
      cancelRequested: false,
    });
    const retried = await retryJob(jobId);
    expect(retried?.status).toBe("queued");
  });
});
