import { Router } from "express";
import { ObjectId } from "mongodb";
import { requireApiAuth } from "@/lib/auth";
import { getCollections } from "@/lib/db";
import { requestJobCancel, retryJob } from "@/lib/queue";
import { serializeJob, serializeProject } from "@/lib/serializers";

export const jobsRouter = Router();

jobsRouter.use(requireApiAuth);

jobsRouter.get("/:id", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }

  const jobId = new ObjectId(id);
  const { jobs, projects, clips } = await getCollections();
  const job = await jobs.findOne({ _id: jobId });
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  const [project, totalClips, readyClips] = await Promise.all([
    projects.findOne({ _id: job.projectId }),
    clips.countDocuments({ projectId: job.projectId }),
    clips.countDocuments({ projectId: job.projectId, status: "ready" }),
  ]);

  res.json({
    job: serializeJob(job),
    project: project ? serializeProject(project) : null,
    clipsCount: totalClips,
    readyClipsCount: readyClips,
  });
});

jobsRouter.post("/:id/cancel", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }

  const updated = await requestJobCancel(new ObjectId(id));
  if (!updated) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  res.json({ job: serializeJob(updated) });
});

jobsRouter.post("/:id/retry", async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }

  const updated = await retryJob(new ObjectId(id));
  if (!updated) {
    res.status(400).json({
      error: "Only failed or cancelled jobs can be retried.",
    });
    return;
  }

  res.json({ job: serializeJob(updated) });
});
