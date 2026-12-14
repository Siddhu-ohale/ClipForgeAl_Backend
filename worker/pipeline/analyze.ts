import type { ObjectId } from "mongodb";
import {
  analyzeTranscriptHighlights,
  saveClipsToMongo,
} from "../../src/lib/gemini";
import { isJobCancelRequested, updateJobProgress } from "../../src/lib/queue";
import type {
  CaptionTemplate,
  ClipDoc,
  ProjectMode,
  TranscriptDoc,
} from "../../src/types/db";

export async function runAnalyzeStep(options: {
  jobId: ObjectId;
  projectId: ObjectId;
  transcript: TranscriptDoc;
  mode: ProjectMode;
  requestedCount: number;
  maxClips: number;
  clipDuration: number;
  videoDuration: number;
  language?: string;
  captionTemplate: CaptionTemplate;
}): Promise<{ clips: ClipDoc[]; shortfallReason?: string }> {
  await updateJobProgress(options.jobId, {
    status: "analyzing",
    progress: 48,
    step: "Finding best moments",
  });

  const analysis = await analyzeTranscriptHighlights(
    {
      segments: options.transcript.segments,
      words: options.transcript.words,
      fullText: options.transcript.fullText,
    },
    {
      mode: options.mode,
      requestedCount: options.requestedCount,
      maxClips: options.maxClips,
      clipDuration: options.clipDuration,
      videoDuration: options.videoDuration,
      language: options.language,
      onStatus: async (msg) => {
        await updateJobProgress(options.jobId, {
          status: "analyzing",
          progress: 54,
          step: msg,
        });
      },
      shouldCancel: () => isJobCancelRequested(options.jobId),
    }
  );

  await updateJobProgress(options.jobId, {
    status: "generating",
    progress: 58,
    step: `Selected ${analysis.clips.length} highlights`,
  });

  const savedClips = await saveClipsToMongo(
    options.projectId,
    analysis.clips,
    options.captionTemplate
  );

  return {
    clips: savedClips,
    shortfallReason: analysis.shortfallReason,
  };
}
