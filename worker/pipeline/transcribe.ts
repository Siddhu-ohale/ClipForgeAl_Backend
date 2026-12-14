import type { ObjectId } from "mongodb";
import { getCollections } from "../../src/lib/db";
import { saveTranscriptToMongo, transcribeVideoFile } from "../../src/lib/groq";
import { isJobCancelRequested, updateJobProgress } from "../../src/lib/queue";

export async function runTranscribeStep(options: {
  jobId: ObjectId;
  projectId: ObjectId;
  sourceVideoPath: string;
  language?: string;
}) {
  const { transcripts } = await getCollections();
  const existing = await transcripts.findOne({ projectId: options.projectId });
  if (existing && existing.words.length > 0) {
    await updateJobProgress(options.jobId, {
      status: "transcribing",
      progress: 45,
      step: "Transcript loaded",
    });
    return existing;
  }

  await updateJobProgress(options.jobId, {
    status: "transcribing",
    progress: 15,
    step: "Extracting audio from video...",
  });

  const result = await transcribeVideoFile(options.sourceVideoPath, {
    language: options.language,
    transliterateHinglish: options.language === "hinglish",
    onStatus: async (msg, pct) => {
      await updateJobProgress(options.jobId, {
        status: "transcribing",
        progress: pct ?? 30,
        step: msg,
      });
    },
    shouldCancel: () => isJobCancelRequested(options.jobId),
  });

  const saved = await saveTranscriptToMongo(options.projectId, result);
  await updateJobProgress(options.jobId, {
    status: "transcribing",
    progress: 45,
    step: "Transcribed",
  });
  return saved;
}
