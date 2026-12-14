import { z } from "zod";
import type {
  ClipCategory,
  ProjectMode,
  TranscriptSegment,
  TranscriptWord,
} from "@/types/db";

export const CLIP_CATEGORIES: readonly ClipCategory[] = [
  "Funny",
  "Educational",
  "Motivational",
  "Emotional",
  "Gaming",
  "Podcast",
  "Interview",
  "Storytelling",
  "Interesting Facts",
  "Reactions",
  "News and Commentary",
  "Other",
] as const;

export const rawHighlightSchema = z.object({
  start: z.number().finite().nonnegative(),
  end: z.number().finite().positive(),
  hook: z.string().trim().min(1).max(200),
  category: z.enum([
    "Funny",
    "Educational",
    "Motivational",
    "Emotional",
    "Gaming",
    "Podcast",
    "Interview",
    "Storytelling",
    "Interesting Facts",
    "Reactions",
    "News and Commentary",
    "Other",
  ]),
  title: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(300),
  score: z.number().min(0).max(100),
  completeSentence: z.boolean().default(true),
  description: z.string().trim().min(1).max(500),
  hashtags: z.array(z.string().trim().min(1).max(50)).min(1).max(15),
});

export const rawHighlightsResponseSchema = z.object({
  highlights: z.array(rawHighlightSchema),
});

export type RawHighlight = z.infer<typeof rawHighlightSchema>;

export interface RefinedHighlight extends RawHighlight {
  duration: number;
}

export interface RefineHighlightsOptions {
  words: TranscriptWord[];
  videoDuration: number;
  targetDuration: number;
  mode: ProjectMode;
  requestedCount: number;
  maxClips: number;
  minAutoScore?: number;
}

export interface RefineHighlightsResult {
  clips: RefinedHighlight[];
  shortfallReason?: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function normalizeHashtags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    const clean = t.trim().replace(/^#+/, "").replace(/\s+/g, "");
    if (!clean) continue;
    const formatted = `#${clean}`;
    const key = formatted.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(formatted);
    }
  }
  return out.length > 0 ? out : ["#Shorts"];
}

export function findNearestWordIndexByStart(
  words: TranscriptWord[],
  timeSec: number
): number {
  if (words.length === 0) return -1;
  let bestIdx = 0;
  let bestDist = Math.abs(words[0].start - timeSec);
  for (let i = 1; i < words.length; i++) {
    const d = Math.abs(words[i].start - timeSec);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function findNearestWordIndexByEnd(
  words: TranscriptWord[],
  timeSec: number
): number {
  if (words.length === 0) return -1;
  let bestIdx = 0;
  let bestDist = Math.abs(words[0].end - timeSec);
  for (let i = 1; i < words.length; i++) {
    const d = Math.abs(words[i].end - timeSec);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function isSentenceEndingWord(word: string): boolean {
  return /[.!?]["')\]]*$/.test(word.trim());
}

/**
 * Moves start index backward (up to 8s) to the beginning of the sentence.
 */
function moveBackToSentenceStart(
  words: TranscriptWord[],
  startIdx: number,
  maxLookbackSec = 8
): number {
  const originTime = words[startIdx].start;
  let idx = startIdx;
  while (idx > 0) {
    const prev = words[idx - 1];
    const curr = words[idx];
    if (originTime - prev.start > maxLookbackSec) {
      break;
    }
    if (isSentenceEndingWord(prev.word) || curr.start - prev.end > 0.85) {
      return idx;
    }
    idx -= 1;
  }
  return idx;
}

/**
 * Extends end index forward (max +8s) until the sentence finishes.
 */
function extendToSentenceEnd(
  words: TranscriptWord[],
  endIdx: number,
  maxDurationLimitSec: number,
  startSec: number,
  videoDuration: number,
  maxExtendSec = 8
): number {
  const originEnd = words[endIdx].end;
  let idx = endIdx;
  if (isSentenceEndingWord(words[idx].word)) {
    return idx;
  }
  while (idx + 1 < words.length) {
    const next = words[idx + 1];
    if (next.end - originEnd > maxExtendSec) break;
    if (next.end > videoDuration) break;
    if (next.end - startSec > maxDurationLimitSec) break;
    idx += 1;
    if (isSentenceEndingWord(next.word)) {
      return idx;
    }
    if (idx + 1 < words.length && words[idx + 1].start - next.end > 0.9) {
      return idx;
    }
  }
  return idx;
}

function jaccardSimilarity(a: string, b: string): number {
  const tokA = new Set(
    a
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, "")
      .split(/\s+/)
      .filter(Boolean)
  );
  const tokB = new Set(
    b
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, "")
      .split(/\s+/)
      .filter(Boolean)
  );
  if (tokA.size === 0 || tokB.size === 0) return 0;
  let intersection = 0;
  for (const t of tokA) {
    if (tokB.has(t)) intersection++;
  }
  const union = tokA.size + tokB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function computeOverlapRatio(
  a: { start: number; end: number },
  b: { start: number; end: number }
): number {
  const overlap = Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
  if (overlap <= 0) return 0;
  const minLen = Math.min(a.end - a.start, b.end - b.start);
  if (minLen <= 0) return 1;
  return overlap / minLen;
}

function isNearDuplicate(a: RefinedHighlight, b: RefinedHighlight): boolean {
  const closeStart = Math.abs(a.start - b.start) < 4;
  const closeEnd = Math.abs(a.end - b.end) < 4;
  if (closeStart && closeEnd) return true;
  if (jaccardSimilarity(a.title, b.title) >= 0.65) return true;
  if (jaccardSimilarity(a.hook, b.hook) >= 0.7) return true;
  return false;
}

export function snapAndRefineHighlights(
  rawHighlights: RawHighlight[],
  options: RefineHighlightsOptions
): RefineHighlightsResult {
  const videoDuration = Math.max(0, options.videoDuration);
  if (videoDuration <= 0 || rawHighlights.length === 0) {
    return {
      clips: [],
      shortfallReason:
        options.mode === "fixed"
          ? "No usable transcript moments were found in the video."
          : undefined,
    };
  }

  const hardCapSec = 60;
  const targetDuration = Math.min(
    hardCapSec,
    Math.max(10, options.targetDuration || 30)
  );
  const minClipSec = Math.min(videoDuration, Math.max(8, Math.floor(targetDuration * 0.45)));
  const maxClipSec = Math.min(hardCapSec, Math.max(targetDuration + 8, minClipSec));
  const words = [...options.words].sort((a, b) => a.start - b.start);
  const minAutoScore = options.minAutoScore ?? 55;

  const refined: RefinedHighlight[] = [];

  for (const item of rawHighlights) {
    let start = Math.max(0, Math.min(item.start, videoDuration));
    let end = Math.max(0, Math.min(item.end, videoDuration));
    if (end <= start) continue;

    if (words.length > 0) {
      let sIdx = findNearestWordIndexByStart(words, start);
      sIdx = moveBackToSentenceStart(words, sIdx, 8);
      start = Math.max(0, Math.min(words[sIdx].start, videoDuration));

      let eIdx = findNearestWordIndexByEnd(words, end);
      if (eIdx < sIdx) eIdx = sIdx;
      eIdx = extendToSentenceEnd(
        words,
        eIdx,
        hardCapSec,
        start,
        videoDuration,
        8
      );
      end = Math.min(videoDuration, words[eIdx].end);

      // Enforce hard cap 60s and maxClipSec by pulling end back to sentence/word boundary
      if (end - start > maxClipSec) {
        const cappedTarget = start + Math.min(hardCapSec, targetDuration);
        let capIdx = findNearestWordIndexByEnd(words, cappedTarget);
        if (capIdx <= sIdx) capIdx = Math.min(words.length - 1, sIdx + 1);
        while (capIdx > sIdx && words[capIdx].end - start > hardCapSec) {
          capIdx -= 1;
        }
        end = Math.min(videoDuration, words[capIdx].end);
      }

      // If clip is shorter than minClipSec and video has room, expand to word boundary
      if (end - start < minClipSec) {
        const desiredEnd = Math.min(videoDuration, start + targetDuration);
        const expandIdx = findNearestWordIndexByEnd(words, desiredEnd);
        if (expandIdx > eIdx && words[expandIdx].end - start <= hardCapSec) {
          eIdx = extendToSentenceEnd(
            words,
            expandIdx,
            hardCapSec,
            start,
            videoDuration,
            4
          );
          end = Math.min(videoDuration, words[eIdx].end);
        }
        // If still short near the end of the video, step start backward
        if (end - start < minClipSec && start > 0) {
          const desiredStart = Math.max(0, end - targetDuration);
          let backIdx = findNearestWordIndexByStart(words, desiredStart);
          backIdx = moveBackToSentenceStart(words, backIdx, 4);
          if (end - words[backIdx].start <= hardCapSec) {
            start = Math.max(0, words[backIdx].start);
          }
        }
      }
    } else {
      // No word timestamps fallback: clamp duration cleanly
      if (end - start > hardCapSec) {
        end = Math.min(videoDuration, start + targetDuration);
      } else if (end - start < minClipSec) {
        end = Math.min(videoDuration, start + targetDuration);
        if (end - start < minClipSec) {
          start = Math.max(0, end - targetDuration);
        }
      }
    }

    // Final hard clamp to real video duration and <= 60s
    start = round2(Math.max(0, Math.min(start, videoDuration)));
    end = round2(Math.min(videoDuration, start + hardCapSec, Math.max(start, end)));
    const duration = round2(end - start);
    if (duration < 3) continue;

    refined.push({
      ...item,
      start,
      end,
      duration,
      score: Math.round(Math.max(0, Math.min(100, item.score))),
      hashtags: normalizeHashtags(item.hashtags),
    });
  }

  // Sort by score descending so overlap/duplicate removal keeps the highest-scoring clip
  refined.sort((a, b) => b.score - a.score);

  const deduped: RefinedHighlight[] = [];
  for (const candidate of refined) {
    const conflicts = deduped.some(
      (kept) =>
        computeOverlapRatio(candidate, kept) > 0.3 ||
        isNearDuplicate(candidate, kept)
    );
    if (!conflicts) {
      deduped.push(candidate);
    }
  }

  if (options.mode === "auto") {
    const cap = Math.max(1, options.maxClips);
    const good = deduped
      .filter((c) => c.score >= minAutoScore)
      .slice(0, cap);
    return { clips: good };
  }

  // Fixed count mode: return up to requestedCount, never invent clips
  const requested = Math.max(1, options.requestedCount);
  const selected = deduped.slice(0, requested);
  let shortfallReason: string | undefined;
  if (selected.length < requested) {
    shortfallReason =
      videoDuration < requested * 10
        ? `Only ${selected.length} of ${requested} requested Shorts could be extracted because the video is ${Math.round(videoDuration)}s long without inventing overlapping clips.`
        : `Found ${selected.length} distinct non-overlapping highlights instead of ${requested} after removing overlaps and near-duplicates.`;
  }

  return {
    clips: selected,
    shortfallReason,
  };
}

export interface TranscriptWindow {
  index: number;
  startSec: number;
  endSec: number;
  compactText: string;
}

export function formatCompactTranscript(
  segments: TranscriptSegment[],
  words: TranscriptWord[],
  rangeStart = 0,
  rangeEnd = Infinity
): string {
  if (segments.length > 0) {
    const lines = segments
      .filter((s) => s.end >= rangeStart && s.start <= rangeEnd && s.text.trim())
      .map(
        (s) =>
          `[${round2(s.start).toFixed(2)}-${round2(s.end).toFixed(2)}] ${s.text.trim()}`
      );
    if (lines.length > 0) return lines.join("\n");
  }

  const inRange = words.filter(
    (w) => w.end >= rangeStart && w.start <= rangeEnd && w.word.trim()
  );
  const lines: string[] = [];
  for (let i = 0; i < inRange.length; i += 10) {
    const chunk = inRange.slice(i, i + 10);
    lines.push(
      `[${round2(chunk[0].start).toFixed(2)}-${round2(
        chunk[chunk.length - 1].end
      ).toFixed(2)}] ${chunk.map((w) => w.word).join(" ")}`
    );
  }
  return lines.join("\n");
}

export function splitTranscriptIntoWindows(
  segments: TranscriptSegment[],
  words: TranscriptWord[],
  videoDuration: number,
  windowDurationSec = 1200, // 20 min windows
  overlapSec = 60
): TranscriptWindow[] {
  const effectiveDuration =
    videoDuration > 0
      ? videoDuration
      : words.length > 0
      ? words[words.length - 1].end
      : segments.length > 0
      ? segments[segments.length - 1].end
      : 0;

  if (effectiveDuration <= windowDurationSec) {
    return [
      {
        index: 0,
        startSec: 0,
        endSec: effectiveDuration,
        compactText: formatCompactTranscript(segments, words),
      },
    ];
  }

  const windows: TranscriptWindow[] = [];
  let start = 0;
  let index = 0;
  while (start < effectiveDuration) {
    const end = Math.min(effectiveDuration, start + windowDurationSec);
    const compactText = formatCompactTranscript(segments, words, start, end);
    if (compactText.trim().length > 0) {
      windows.push({ index, startSec: start, endSec: end, compactText });
    }
    if (end >= effectiveDuration) break;
    start += windowDurationSec - overlapSec;
    index += 1;
  }
  return windows;
}
