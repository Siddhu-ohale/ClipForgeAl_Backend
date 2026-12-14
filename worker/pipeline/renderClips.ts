import type { ObjectId } from "mongodb";
import { getCollections } from "../../src/lib/db";
import { isJobCancelRequested, updateJobProgress } from "../../src/lib/queue";
import { renderClip } from "../../src/lib/render";
import type { ClipDoc, TranscriptWord } from "../../src/types/db";

export async function runRenderClipsStep(options: {
  jobId: ObjectId;
  sourceVideoPath: string;
  clips: ClipDoc[];
  words: TranscriptWord[];
}): Promise<number> {
  const { clips: clipsCollection, projects } = await getCollections();
  const total = options.clips.length;
  if (total === 0) return 0;

  const project = await projects.findOne({ _id: options.clips[0].projectId });
  const layoutMode = project?.layoutMode ?? "smart-portrait";

  let readyCount = 0;

  // Render strictly one clip at a time (16 GB RAM budget)
  for (let i = 0; i < total; i++) {
    if (await isJobCancelRequested(options.jobId)) {
      throw new Error("Job cancelled by user");
    }

    const clip = options.clips[i];
    const clipId = clip._id!;
    const basePct = 60 + Math.round((i / total) * 35);
    const spanPct = Math.max(1, Math.round(35 / total));

    await clipsCollection.updateOne(
      { _id: clipId },
      { $set: { status: "rendering", updatedAt: new Date() } }
    );

    await updateJobProgress(options.jobId, {
      status: "rendering",
      progress: basePct,
      step: `Rendering Short ${i + 1} of ${total}`,
    });

    try {
      const result = await renderClip({
        sourceVideoPath: options.sourceVideoPath,
        clipStart: clip.start,
        clipEnd: clip.end,
        words: options.words,
        template: clip.captionTemplate,
        layoutMode,
        skipUpload: false,
        onProgress: async (clipPct) => {
          const overall = Math.min(97, basePct + Math.round((clipPct / 100) * spanPct));
          await updateJobProgress(options.jobId, {
            status: clipPct >= 95 ? "uploading_results" : "rendering",
            progress: overall,
            step: `Rendering Short ${i + 1} of ${total} (${clipPct}%)`,
          });
        },
        shouldCancel: () => isJobCancelRequested(options.jobId),
      });

      await clipsCollection.updateOne(
        { _id: clipId },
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
      readyCount += 1;
    } catch (err) {
      await clipsCollection.updateOne(
        { _id: clipId },
        { $set: { status: "failed", updatedAt: new Date() } }
      );
      throw err;
    }
  }

  return readyCount;
}
