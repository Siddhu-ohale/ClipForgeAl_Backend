import { GoogleGenAI, Type, type Schema } from "@google/genai";
import type { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "./db";
import { getEnv } from "./env";
import {
  CLIP_CATEGORIES,
  rawHighlightsResponseSchema,
  snapAndRefineHighlights,
  splitTranscriptIntoWindows,
  type RawHighlight,
  type RefineHighlightsResult,
} from "./highlights";
import type {
  CaptionTemplate,
  ClipDoc,
  ProjectMode,
  TranscriptSegment,
  TranscriptWord,
} from "@/types/db";

export interface AnalyzeHighlightsOptions {
  mode: ProjectMode;
  requestedCount: number;
  maxClips: number;
  clipDuration: number;
  videoDuration: number;
  language?: string;
  onStatus?: (message: string) => Promise<void> | void;
  shouldCancel?: () => Promise<boolean> | boolean;
}

export type GenerateJsonFn = (prompt: string) => Promise<string>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientGeminiError(err: unknown): {
  transient: boolean;
  isRateLimit: boolean;
} {
  if (!err || typeof err !== "object") {
    return { transient: false, isRateLimit: false };
  }
  const msg = String((err as { message?: unknown }).message || "");
  const status = (err as { status?: unknown }).status;
  const isRateLimit =
    status === 429 ||
    /\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(msg);
  const isServerBusy =
    status === 503 ||
    status === 500 ||
    /\b503\b|\b500\b|UNAVAILABLE|high demand|timed out/i.test(msg);
  return {
    transient: isRateLimit || isServerBusy,
    isRateLimit,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export function parseAndValidateHighlightsJson(rawText: string): {
  ok: true;
  highlights: RawHighlight[];
} | {
  ok: false;
  error: string;
} {
  const cleaned = stripMarkdownFences(rawText);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(cleaned);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Accept either { highlights: [...] } or a bare array [...]
  const normalized = Array.isArray(parsedJson)
    ? { highlights: parsedJson }
    : parsedJson;

  const validated = rawHighlightsResponseSchema.safeParse(normalized);
  if (!validated.success) {
    const issues = validated.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
      .join("; ");
    return {
      ok: false,
      error: `Zod validation failed: ${issues}`,
    };
  }

  return { ok: true, highlights: validated.data.highlights };
}

export function buildHighlightPrompt(params: {
  compactTranscript: string;
  windowStart: number;
  windowEnd: number;
  mode: ProjectMode;
  targetCount: number;
  clipDuration: number;
  language?: string;
}): string {
  const modeInstruction =
    params.mode === "fixed"
      ? `Find up to ${params.targetCount} distinct, non-overlapping highlight clips from this transcript window. Do NOT invent timestamps outside the transcript if there are not enough moments.`
      : `Auto-detect ALL genuinely strong, self-contained viral/engaging highlight clips up to ${params.targetCount}. Do NOT pad with weak or boring clips just to hit a count.`;

  return [
    "You are an expert short-form video editor selecting viral YouTube Shorts moments from a transcript.",
    modeInstruction,
    `Target clip duration: ~${params.clipDuration} seconds (strictly between 12 and 60 seconds unless the entire transcript is shorter).`,
    `Transcript window covers ${params.windowStart.toFixed(1)}s to ${params.windowEnd.toFixed(1)}s.`,
    params.language && params.language !== "auto"
      ? `Output titles, hooks, descriptions and hashtags appropriate for language: ${params.language}.`
      : "Match the title, description, and hashtags language to the transcript.",
    `Allowed categories (choose exact match): ${CLIP_CATEGORIES.join(", ")}.`,
    "Every highlight MUST have:",
    "- start (number, seconds), end (number, seconds, > start)",
    "- hook (opening hook text, <= 160 chars)",
    "- category (one of the allowed categories)",
    "- title (scroll-stopping, high-CTR Shorts title ideally <= 60 chars using clear curiosity/value hook — no false claims)",
    "- reason (why this moment holds retention as a Short, <= 240 chars)",
    "- score (integer 0-100 quality rating)",
    "- completeSentence (boolean)",
    "- description (2-line keyword-rich YouTube Shorts description with strong search keywords)",
    "- hashtags (array of 5-8 high-discovery hashtags starting with #Shorts plus niche & language tags)",
    'Return valid JSON matching: { "highlights": [ ... ] }',
    "",
    "TRANSCRIPT:",
    params.compactTranscript,
  ].join("\n");
}

const GEMINI_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    highlights: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          end: { type: Type.NUMBER },
          hook: { type: Type.STRING },
          category: {
            type: Type.STRING,
            enum: [...CLIP_CATEGORIES],
          },
          title: { type: Type.STRING },
          reason: { type: Type.STRING },
          score: { type: Type.NUMBER },
          completeSentence: { type: Type.BOOLEAN },
          description: { type: Type.STRING },
          hashtags: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        required: [
          "start",
          "end",
          "hook",
          "category",
          "title",
          "reason",
          "score",
          "completeSentence",
          "description",
          "hashtags",
        ],
      },
    },
  },
  required: ["highlights"],
};

export async function requestWindowHighlightsWithRetry(
  basePrompt: string,
  generateFn: GenerateJsonFn,
  options?: {
    maxValidationRetries?: number;
    maxRateLimitRetries?: number;
    onStatus?: (msg: string) => Promise<void> | void;
  }
): Promise<RawHighlight[]> {
  const maxValidationRetries = options?.maxValidationRetries ?? 3;
  const maxRateLimitRetries = options?.maxRateLimitRetries ?? 4;

  let prompt = basePrompt;
  let lastValidationError = "";

  for (let valAttempt = 0; valAttempt <= maxValidationRetries; valAttempt++) {
    let rawText = "";
    let rateAttempt = 0;

    while (true) {
      try {
        rawText = await generateFn(prompt);
        break;
      } catch (err) {
        const { transient, isRateLimit } = isTransientGeminiError(err);
        if (transient && rateAttempt < maxRateLimitRetries) {
          rateAttempt += 1;
          const waitMs = Math.min(30_000, 2000 * Math.pow(2, rateAttempt));
          await options?.onStatus?.(
            isRateLimit
              ? `Waiting for Gemini rate limit (${Math.ceil(waitMs / 1000)}s)...`
              : `Gemini server busy, retrying (${Math.ceil(waitMs / 1000)}s)...`
          );
          await sleep(waitMs);
          continue;
        }
        throw err;
      }
    }

    const parsed = parseAndValidateHighlightsJson(rawText);
    if (parsed.ok) {
      return parsed.highlights;
    }

    lastValidationError = parsed.error;
    if (valAttempt === maxValidationRetries) {
      throw new Error(
        `Gemini returned invalid highlights JSON after ${maxValidationRetries} retries: ${lastValidationError}`
      );
    }

    prompt = [
      basePrompt,
      "",
      `CORRECTION REQUIRED (attempt ${valAttempt + 1}): Your previous JSON output failed validation with this error:`,
      lastValidationError,
      `Previous output snippet: ${rawText.slice(0, 400)}`,
      'Return ONLY valid JSON matching { "highlights": [...] } with all required fields and exact category names.',
    ].join("\n");
  }

  throw new Error(lastValidationError || "Failed to generate highlights");
}

function createGeminiCaller(options: {
  responseSchema?: Schema;
  temperature?: number;
  label: string;
}): GenerateJsonFn {
  const env = getEnv();
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured in .env.local");
  }
  const primaryModel = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const fallbackModels = [primaryModel, "gemini-3.1-flash-lite", "gemini-3.5-flash"].filter(
    (m, i, arr) => arr.indexOf(m) === i
  );
  const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
  let modelIndex = 0;

  return async (prompt: string) => {
    const model = fallbackModels[modelIndex % fallbackModels.length];
    try {
      const res = await withTimeout(
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: "application/json",
            ...(options.responseSchema
              ? { responseSchema: options.responseSchema }
              : {}),
            temperature: options.temperature ?? 0.3,
          },
        }),
        35_000,
        options.label
      );
      return res.text || "";
    } catch (err) {
      modelIndex += 1;
      throw err;
    }
  };
}

function createDefaultGeminiGenerator(): GenerateJsonFn {
  return createGeminiCaller({
    responseSchema: GEMINI_RESPONSE_SCHEMA,
    temperature: 0.3,
    label: "Gemini highlight analysis",
  });
}

const seoPackSchema = z.object({
  titles: z.array(z.string().trim().min(1).max(100)).min(1).max(5),
  description: z.string().trim().min(1).max(2000),
  hashtags: z.array(z.string().trim().min(1).max(40)).min(1).max(15),
});

const SEO_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    titles: { type: Type.ARRAY, items: { type: Type.STRING } },
    description: { type: Type.STRING },
    hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ["titles", "description", "hashtags"],
};

export async function generateYouTubeSeoPack(input: {
  currentTitle: string;
  hook: string;
  category: string;
  transcriptSnippet: string;
  language?: string;
}): Promise<{
  titles: string[];
  description: string;
  hashtags: string[];
}> {
  const callGemini = createGeminiCaller({
    responseSchema: SEO_RESPONSE_SCHEMA,
    temperature: 0.65,
    label: "Gemini Shorts SEO optimizer",
  });

  const prompt = [
    "You are a top YouTube Shorts growth strategist optimizing metadata for maximum organic click-through and search discovery (without making fake promises).",
    `Category: ${input.category}`,
    `Opening hook: ${input.hook}`,
    `Current title: ${input.currentTitle}`,
    input.language && input.language !== "auto"
      ? `Target language/style: ${input.language} (match natural Hindi/Hinglish/English phrasing as appropriate).`
      : "Match the clip transcript language.",
    `Transcript excerpt: ${input.transcriptSnippet.slice(0, 1200)}`,
    "",
    "Generate:",
    "1. titles: 3 distinct punchy, mobile-friendly YouTube Shorts titles (ideally 40-62 characters, max 90) with curiosity gap or clear payoff.",
    "2. description: 2-3 concise lines summarizing the payoff with natural searchable keywords + question to boost comments.",
    "3. hashtags: 8-12 relevant discovery hashtags starting with #Shorts plus topic/niche/language tags.",
    'Return valid JSON matching { "titles": [...], "description": "...", "hashtags": [...] }.',
  ].join("\n");

  const raw = await callGemini(prompt);
  const parsed = seoPackSchema.parse(JSON.parse(stripMarkdownFences(raw)));
  return parsed;
}

export async function analyzeTranscriptHighlights(
  transcript: {
    segments: TranscriptSegment[];
    words: TranscriptWord[];
    fullText: string;
  },
  options: AnalyzeHighlightsOptions,
  customGenerator?: GenerateJsonFn
): Promise<RefineHighlightsResult & { rawCandidateCount: number; windowsCount: number }> {
  const generateFn = customGenerator ?? createDefaultGeminiGenerator();

  const windows = splitTranscriptIntoWindows(
    transcript.segments,
    transcript.words,
    options.videoDuration
  );

  const rawCandidates: RawHighlight[] = [];
  const targetPerWindow =
    options.mode === "fixed"
      ? Math.max(1, options.requestedCount)
      : Math.max(1, options.maxClips);

  for (let i = 0; i < windows.length; i++) {
    if (await options.shouldCancel?.()) {
      throw new Error("Job cancelled by user");
    }
    const win = windows[i];
    await options.onStatus?.(
      windows.length > 1
        ? `Analyzing transcript highlights (${i + 1}/${windows.length})...`
        : "Finding best moments with Gemini AI..."
    );

    const prompt = buildHighlightPrompt({
      compactTranscript: win.compactText,
      windowStart: win.startSec,
      windowEnd: win.endSec,
      mode: options.mode,
      targetCount: targetPerWindow,
      clipDuration: options.clipDuration,
      language: options.language,
    });

    const found = await requestWindowHighlightsWithRetry(prompt, generateFn, {
      onStatus: options.onStatus,
    });
    rawCandidates.push(...found);
  }

  const refined = snapAndRefineHighlights(rawCandidates, {
    words: transcript.words,
    videoDuration: options.videoDuration,
    targetDuration: options.clipDuration,
    mode: options.mode,
    requestedCount: options.requestedCount,
    maxClips: options.maxClips,
  });

  return {
    ...refined,
    rawCandidateCount: rawCandidates.length,
    windowsCount: windows.length,
  };
}

export async function saveClipsToMongo(
  projectId: ObjectId,
  highlights: RefineHighlightsResult["clips"],
  captionTemplate: CaptionTemplate
): Promise<ClipDoc[]> {
  const { clips } = await getCollections();
  await clips.deleteMany({ projectId });

  if (highlights.length === 0) return [];

  const now = new Date();
  const docs: ClipDoc[] = highlights.map((h) => ({
    projectId,
    start: h.start,
    end: h.end,
    duration: h.duration,
    title: h.title,
    description: h.description,
    hashtags: h.hashtags,
    category: h.category,
    hook: h.hook,
    reason: h.reason,
    score: h.score,
    status: "pending",
    captionTemplate,
    editedByUser: false,
    createdAt: now,
    updatedAt: now,
  }));

  await clips.insertMany(docs);
  return clips.find({ projectId }).sort({ score: -1 }).toArray();
}
