import type { ObjectId } from "mongodb";
import { deleteCloudinaryAsset } from "../../src/lib/cloudinary";
import { getCollections } from "../../src/lib/db";
import { isJobCancelRequested, updateJobProgress } from "../../src/lib/queue";
import { renderClip } from "../../src/lib/render";

export async function runRerenderClipPipeline(options: {
  jobId: ObjectId;
  clipId: ObjectId;
  sourceVideoPath: string;
}) {
  const { clips, projects, transcripts } = await getCollections();
  const clip = await clips.findOne({ _id: options.clipId });
  if (!clip) {
    throw new Error("Clip not found for re-render");
  }

  const [project, transcript] = await Promise.all([
    projects.findOne({ _id: clip.projectId }),
    transcripts.findOne({ projectId: clip.projectId }),
  ]);
  const layoutMode = project?.layoutMode ?? "smart-portrait";
  const words = transcript?.words ?? [];

  await clips.updateOne(
    { _id: options.clipId },
    { $set: { status: "rendering", updatedAt: new Date() } }
  );

  await updateJobProgress(options.jobId, {
    status: "rendering",
    progress: 25,
    step: "Re-rendering clip with updated trim and captions...",
  });

  const oldPublicId = clip.cloudinary?.publicId;

  try {
    const result = await renderClip({
      sourceVideoPath: options.sourceVideoPath,
      clipStart: clip.start,
      clipEnd: clip.end,
      words,
      template: clip.captionTemplate,
      layoutMode,
      skipUpload: false,
      onProgress: async (pct) => {
        const overall = Math.min(96, 25 + Math.round((pct / 100) * 70));
        await updateJobProgress(options.jobId, {
          status: pct >= 95 ? "uploading_results" : "rendering",
          progress: overall,
          step: `Re-rendering clip (${pct}%)`,
        });
      },
      shouldCancel: () => isJobCancelRequested(options.jobId),
    });

    await clips.updateOne(
      { _id: options.clipId },
      {
        $set: {
          status: "ready",
          ...(result.cloudinary ? { cloudinary: result.cloudinary } : {}),
          ...(result.thumbnailUrl ? { thumbnailUrl: result.thumbnailUrl } : {}),
          ...(result.safeAreaWarning
            ? { safeAreaWarning: result.safeAreaWarning }
            : {}),
          updatedAt: new Date(),
        },
        ...(!result.safeAreaWarning ? { $unset: { safeAreaWarning: "" } } : {}),
      }
    );

    // Delete replaced Cloudinary video asset after new one is saved
    if (oldPublicId && oldPublicId !== result.cloudinary?.publicId) {
      await deleteCloudinaryAsset(oldPublicId, "video").catch(() => {});
    }
  } catch (err) {
    await clips.updateOne(
      { _id: options.clipId },
      { $set: { status: "failed", updatedAt: new Date() } }
    );
    throw err;
  }
}
