import fs from "fs";
import fsPromises from "fs/promises";
import os from "os";
import path from "path";
import Groq from "groq-sdk";
import { GoogleGenAI } from "@google/genai";
import type { ObjectId } from "mongodb";
import { getCollections } from "./db";
import { getEnv } from "./env";
import {
  extractAudioMono16k,
  splitAudioIntoChunks,
  type AudioChunk,
} from "./ffmpeg";
import type {
  TranscriptDoc,
  TranscriptSegment,
  TranscriptWord,
} from "@/types/db";

export interface GroqVerboseResponse {
  text?: string;
  language?: string;
  duration?: number;
  words?: Array<{ word: string; start: number; end: number }>;
  segments?: Array<{ id?: number; start: number; end: number; text: string }>;
}

export interface ChunkTranscription {
  index: number;
  startOffsetSec: number;
  overlapSec: number;
  language: string;
  text: string;
  words: TranscriptWord[];
  segments: TranscriptSegment[];
}

export interface TranscribeOptions {
  language?: string;
  transliterateHinglish?: boolean;
  chunkDurationSec?: number;
  overlapSec?: number;
  onStatus?: (message: string, progressHint?: number) => Promise<void> | void;
  shouldCancel?: () => Promise<boolean> | boolean;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function normalizeToken(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
    .trim();
}

function mapWhisperLanguage(language?: string): string | undefined {
  if (!language) return undefined;
  const l = language.trim().toLowerCase();
  if (!l || l === "auto" || l === "hinglish") return undefined;
  if (l === "english") return "en";
  if (l === "hindi") return "hi";
  return l;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(err: unknown): {
  is429: boolean;
  retryAfterMs?: number;
} {
  if (!err || typeof err !== "object") return { is429: false };
  const anyErr = err as {
    status?: number;
    message?: string;
    headers?: { get?: (k: string) => string | null; ["retry-after"]?: string };
  };
  const msg = String(anyErr.message || "");
  const is429 = anyErr.status === 429 || /\b429\b|rate.?limit/i.test(msg);
  if (!is429) return { is429: false };

  let retryAfterSec = 0;
  if (anyErr.headers?.get) {
    retryAfterSec = Number(anyErr.headers.get("retry-after") || 0);
  } else if (anyErr.headers?.["retry-after"]) {
    retryAfterSec = Number(anyErr.headers["retry-after"] || 0);
  }
  return {
    is429: true,
    retryAfterMs:
      Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? retryAfterSec * 1000
        : undefined,
  };
}

export async function transcribeChunkWithRetry(
  chunk: AudioChunk,
  options?: {
    language?: string;
    maxRetries?: number;
    onStatus?: (msg: string) => Promise<void> | void;
    shouldCancel?: () => Promise<boolean> | boolean;
  }
): Promise<ChunkTranscription> {
  const env = getEnv();
  if (!env.GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is not configured in .env.local");
  }

  const groq = new Groq({ apiKey: env.GROQ_API_KEY, maxRetries: 0 });
  const whisperLang = mapWhisperLanguage(options?.language);
  const maxRetries = options?.maxRetries ?? 5;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (await options?.shouldCancel?.()) {
      throw new Error("Job cancelled by user");
    }
    try {
      const response = (await groq.audio.transcriptions.create({
        file: fs.createReadStream(chunk.path),
        model: env.GROQ_WHISPER_MODEL,
        response_format: "verbose_json",
        timestamp_granularities: ["word", "segment"],
        ...(whisperLang ? { language: whisperLang } : {}),
      })) as unknown as GroqVerboseResponse;

      const words: TranscriptWord[] = (response.words || [])
        .map((w) => ({
          word: String(w.word || "").trim(),
          start: Number(w.start || 0),
          end: Number(w.end || 0),
        }))
        .filter((w) => w.word.length > 0);

      const segments: TranscriptSegment[] = (response.segments || [])
        .map((s, idx) => ({
          id: Number(s.id ?? idx),
          start: Number(s.start || 0),
          end: Number(s.end || 0),
          text: String(s.text || "").trim(),
        }))
        .filter((s) => s.text.length > 0);

      return {
        index: chunk.index,
        startOffsetSec: chunk.startOffsetSec,
        overlapSec: chunk.overlapSec,
        language: String(response.language || whisperLang || "unknown"),
        text: String(response.text || "").trim(),
        words,
        segments,
      };
    } catch (err) {
      lastError = err;
      const { is429, retryAfterMs } = isRateLimitError(err);
      const status = (err as { status?: number })?.status;
      const transient = is429 || (typeof status === "number" && status >= 500);

      if (!transient || attempt === maxRetries) {
        throw err;
      }

      const backoffMs =
        retryAfterMs ?? Math.min(60_000, 2000 * Math.pow(2, attempt));
      if (is429) {
        await options?.onStatus?.(
          `Waiting for Groq rate limit (${Math.ceil(backoffMs / 1000)}s)...`
        );
      }
      await sleep(backoffMs);
    }
  }

  throw lastError;
}

export function mergeTranscriptionChunks(chunks: ChunkTranscription[]): {
  language: string;
  words: TranscriptWord[];
  segments: TranscriptSegment[];
  fullText: string;
} {
  if (chunks.length === 0) {
    return { language: "unknown", words: [], segments: [], fullText: "" };
  }

  const sorted = [...chunks].sort((a, b) => a.index - b.index);
  const mergedWords: TranscriptWord[] = [];
  let detectedLanguage = "unknown";

  for (let cIdx = 0; cIdx < sorted.length; cIdx++) {
    const chunk = sorted[cIdx];
    const nextChunk = sorted[cIdx + 1];

    if (
      detectedLanguage === "unknown" &&
      chunk.language &&
      chunk.language !== "unknown"
    ) {
      detectedLanguage = chunk.language;
    }

    const offset = chunk.startOffsetSec;
    const minMidpoint =
      cIdx === 0 ? -Infinity : offset + Math.max(0, chunk.overlapSec) / 2;
    const maxMidpoint = nextChunk
      ? nextChunk.startOffsetSec + Math.max(0, nextChunk.overlapSec) / 2
      : Infinity;

    for (const rawW of chunk.words) {
      const start = round3(Math.max(0, rawW.start + offset));
      const end = round3(Math.max(start, rawW.end + offset));
      const mid = (start + end) / 2;
      const word = rawW.word.trim();
      if (!word) continue;

      if (mid < minMidpoint || mid >= maxMidpoint) {
        continue;
      }

      const prevEnd =
        mergedWords.length > 0 ? mergedWords[mergedWords.length - 1].end : 0;

      // Drop words already covered by previous chunk near boundary
      if (cIdx > 0 && end <= prevEnd + 0.05) {
        continue;
      }

      // Deduplicate boundary repeats if Whisper shifted timestamps across chunks
      if (cIdx > 0 && start <= prevEnd + 0.55) {
        const norm = normalizeToken(word);
        const recent = mergedWords.slice(-6);
        const isDup = recent.some((prev) => {
          if (prev.end < start - 0.5) return false;
          return norm.length > 0 && normalizeToken(prev.word) === norm;
        });
        if (isDup) continue;
      }

      const safeStart = round3(Math.max(prevEnd, start));
      const safeEnd = round3(Math.max(safeStart, end));
      mergedWords.push({ word, start: safeStart, end: safeEnd });
    }
  }

  let mergedSegments: TranscriptSegment[] = [];
  if (sorted.length === 1 && sorted[0].segments.length > 0) {
    mergedSegments = sorted[0].segments.map((s, idx) => ({
      id: idx,
      start: round3(Math.max(0, s.start + sorted[0].startOffsetSec)),
      end: round3(Math.max(0, s.end + sorted[0].startOffsetSec)),
      text: s.text.trim(),
    }));
  } else if (mergedWords.length > 0) {
    // Build clean, non-overlapping segments directly from deduplicated words
    let buf: TranscriptWord[] = [];
    for (let i = 0; i < mergedWords.length; i++) {
      const w = mergedWords[i];
      const prev = buf[buf.length - 1];
      const gap = prev ? w.start - prev.end : 0;
      const prevEndsSentence = prev ? /[.!?]$/.test(prev.word) : false;

      if (buf.length > 0 && (prevEndsSentence || gap > 0.7 || buf.length >= 12)) {
        mergedSegments.push({
          id: mergedSegments.length,
          start: buf[0].start,
          end: buf[buf.length - 1].end,
          text: buf.map((x) => x.word).join(" "),
        });
        buf = [];
      }
      buf.push(w);
    }
    if (buf.length > 0) {
      mergedSegments.push({
        id: mergedSegments.length,
        start: buf[0].start,
        end: buf[buf.length - 1].end,
        text: buf.map((x) => x.word).join(" "),
      });
    }
  }

  const fullText =
    mergedWords.length > 0
      ? mergedWords.map((w) => w.word).join(" ").trim()
      : mergedSegments.map((s) => s.text).join(" ").trim() ||
        sorted.map((c) => c.text).join(" ").trim();

  return {
    language: detectedLanguage,
    words: mergedWords,
    segments: mergedSegments,
    fullText,
  };
}

export async function transliterateTranscriptToHinglish(
  transcript: {
    words: TranscriptWord[];
    segments: TranscriptSegment[];
    fullText: string;
  }
): Promise<{
  words: TranscriptWord[];
  segments: TranscriptSegment[];
  fullText: string;
}> {
  const hasDevanagari = /[\u0900-\u097F]/.test(transcript.fullText);
  if (!hasDevanagari) return transcript;

  const env = getEnv();
  if (!env.GEMINI_API_KEY) return transcript;

  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

  try {
    if (transcript.words.length > 0 && transcript.words.length <= 400) {
      const prompt = [
        "Transliterate each Hindi/Devanagari word in the JSON array into natural Roman Hinglish (Latin letters only, do not translate meaning).",
        `Return ONLY a JSON array of strings of exact length ${transcript.words.length}.`,
        JSON.stringify(transcript.words.map((w) => w.word)),
      ].join("\n");

      const res = await ai.models.generateContent({
        model,
        contents: prompt,
        config: { responseMimeType: "application/json" },
      });
      const parsed = JSON.parse(res.text || "[]") as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === transcript.words.length &&
        parsed.every((item) => typeof item === "string")
      ) {
        const words = transcript.words.map((w, i) => ({
          ...w,
          word: parsed[i].trim() || w.word,
        }));
        const fullText = words.map((w) => w.word).join(" ");
        return { words, segments: transcript.segments, fullText };
      }
    }

    const res = await ai.models.generateContent({
      model,
      contents: `Transliterate this Hindi text into natural Roman Hinglish (Latin script, keep meaning and English words intact). Return only the transliterated text:\n\n${transcript.fullText}`,
    });
    const text = (res.text || "").trim();
    if (text) {
      return { ...transcript, fullText: text };
    }
  } catch {
    // Keep original transcript if transliteration fails
  }

  return transcript;
}

export async function transcribeVideoFile(
  videoPath: string,
  options?: TranscribeOptions
): Promise<{
  language: string;
  segments: TranscriptSegment[];
  words: TranscriptWord[];
  fullText: string;
  chunkCount: number;
  durationSec: number;
}> {
  const workDir = await fsPromises.mkdtemp(
    path.join(os.tmpdir(), "clipforge-transcribe-")
  );

  try {
    const audioPath = path.join(workDir, "audio.mp3");
    await options?.onStatus?.("Extracting audio from video...", 15);
    const probe = await extractAudioMono16k(videoPath, audioPath);

    await options?.onStatus?.("Preparing audio chunks...", 22);
    const chunks = await splitAudioIntoChunks(
      audioPath,
      path.join(workDir, "chunks"),
      {
        chunkDurationSec: options?.chunkDurationSec ?? 600,
        overlapSec: options?.overlapSec ?? 1,
      }
    );

    const results: ChunkTranscription[] = [];
    for (let i = 0; i < chunks.length; i++) {
      if (await options?.shouldCancel?.()) {
        throw new Error("Job cancelled by user");
      }
      const pct = 25 + Math.round(((i + 1) / chunks.length) * 20);
      await options?.onStatus?.(
        `Transcribing audio (${i + 1}/${chunks.length})...`,
        pct
      );
      const chunkRes = await transcribeChunkWithRetry(chunks[i], {
        language: options?.language,
        onStatus: (msg) => options?.onStatus?.(msg, pct),
        shouldCancel: options?.shouldCancel,
      });
      results.push(chunkRes);
    }

    let merged = mergeTranscriptionChunks(results);
    if (options?.transliterateHinglish || options?.language === "hinglish") {
      const transliterated = await transliterateTranscriptToHinglish(merged);
      merged = { ...merged, ...transliterated };
    }

    return {
      ...merged,
      chunkCount: chunks.length,
      durationSec: probe.duration,
    };
  } finally {
    await fsPromises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function saveTranscriptToMongo(
  projectId: ObjectId,
  data: {
    language: string;
    segments: TranscriptSegment[];
    words: TranscriptWord[];
    fullText: string;
  }
): Promise<TranscriptDoc> {
  const { transcripts } = await getCollections();
  const now = new Date();
  await transcripts.updateOne(
    { projectId },
    {
      $set: {
        language: data.language,
        segments: data.segments,
        words: data.words,
        fullText: data.fullText,
        updatedAt: now,
      },
      $setOnInsert: {
        projectId,
        createdAt: now,
      },
    },
    { upsert: true }
  );

  const saved = await transcripts.findOne({ projectId });
  if (!saved) {
    throw new Error("Failed to read saved transcript from MongoDB");
  }
  return saved;
}
