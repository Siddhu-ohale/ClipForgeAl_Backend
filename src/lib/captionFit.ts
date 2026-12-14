import fs from "fs";
import path from "path";
import { parse as parseOpentypeFont, type Font } from "opentype.js";
import type { CaptionTemplate, TranscriptWord } from "@/types/db";

export const CANVAS_WIDTH = 1080;
export const CANVAS_HEIGHT = 1920;
export const SAFE_MARGIN_X = 90;
export const SAFE_MAX_WIDTH = CANVAS_WIDTH - SAFE_MARGIN_X * 2; // 900px
export const SAFE_TOP_Y = Math.round(CANVAS_HEIGHT * 0.55); // 1056px
export const SAFE_BOTTOM_Y = Math.round(CANVAS_HEIGHT * 0.72); // 1382px

const FONT_STEPS = [84, 78, 72, 66, 60, 56, 52] as const;
const MIN_CHUNK_DURATION_SEC = 0.25;
const MAX_CHUNK_DURATION_SEC = 2.5;
const DEVANAGARI_REGEX = /[\u0900-\u097F]/;

export interface FittedCaptionChunk {
  index: number;
  start: number; // relative to clip start (0..clipDuration)
  end: number;
  fontSize: number;
  lines: TranscriptWord[][]; // max 2 lines, word boundaries only
  words: TranscriptWord[]; // relative timestamps
  isDevanagari: boolean;
}

const fontCache = new Map<string, Font>();

export function getFontsDir(): string {
  return path.join(process.cwd(), "assets", "fonts");
}

export function getTemplateFontFilename(
  template: CaptionTemplate,
  hasDevanagari: boolean
): string {
  if (hasDevanagari) {
    return "NotoSansDevanagari-Bold.ttf";
  }
  switch (template) {
    case "bold-viral":
      return "Montserrat-ExtraBold.ttf";
    case "gaming":
      return "BebasNeue-Regular.ttf";
    case "minimal-white":
    case "podcast":
    case "cinematic":
    default:
      return "Inter-Bold.ttf";
  }
}

export function loadBundledFont(fontFilename: string): Font {
  const cached = fontCache.get(fontFilename);
  if (cached) return cached;

  const fullPath = path.join(getFontsDir(), fontFilename);
  const buf = fs.readFileSync(fullPath);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const font = parseOpentypeFont(ab);
  fontCache.set(fontFilename, font);
  return font;
}

export function getBundledFontFamilyName(fontFilename: string): string {
  const font = loadBundledFont(fontFilename);
  const names = font.names as unknown as {
    windows?: { fontFamily?: { en?: string } };
    macintosh?: { fontFamily?: { en?: string } };
    fontFamily?: { en?: string };
  };
  const name =
    names?.windows?.fontFamily?.en ||
    names?.macintosh?.fontFamily?.en ||
    names?.fontFamily?.en ||
    path.basename(fontFilename, path.extname(fontFilename));
  return String(name);
}

export function measureTextWidth(
  text: string,
  fontSize: number,
  font: Font,
  isDevanagari: boolean
): number {
  const raw = font.getAdvanceWidth(text, fontSize);
  // Add outline/stroke allowance (~16px) and 10% safety margin for Devanagari shaping
  const safetyMultiplier = isDevanagari ? 1.1 : 1.02;
  return raw * safetyMultiplier + 16;
}

function tryLayoutWords(
  words: TranscriptWord[],
  fontSize: number,
  font: Font,
  isDevanagari: boolean,
  uppercase: boolean
): TranscriptWord[][] | null {
  const textOf = (ws: TranscriptWord[]) => {
    const joined = ws.map((w) => w.word).join(" ");
    return uppercase ? joined.toUpperCase() : joined;
  };

  if (words.length === 0) return null;

  // Try 1 line first
  if (measureTextWidth(textOf(words), fontSize, font, isDevanagari) <= SAFE_MAX_WIDTH) {
    return [words];
  }

  // Try splitting into 2 lines at word boundaries
  if (words.length >= 2) {
    let bestSplit: TranscriptWord[][] | null = null;
    let bestMaxWidth = Infinity;

    for (let split = 1; split < words.length; split++) {
      const line1 = words.slice(0, split);
      const line2 = words.slice(split);
      const w1 = measureTextWidth(textOf(line1), fontSize, font, isDevanagari);
      const w2 = measureTextWidth(textOf(line2), fontSize, font, isDevanagari);
      const maxW = Math.max(w1, w2);
      if (maxW <= SAFE_MAX_WIDTH && maxW < bestMaxWidth) {
        bestMaxWidth = maxW;
        bestSplit = [line1, line2];
      }
    }
    if (bestSplit) return bestSplit;
  }

  return null;
}

export function fitWordsIntoChunk(
  words: TranscriptWord[],
  options: {
    template: CaptionTemplate;
    uppercase: boolean;
    maxFontSize?: number;
  }
): { fontSize: number; lines: TranscriptWord[][]; isDevanagari: boolean } | null {
  const combined = words.map((w) => w.word).join(" ");
  const isDevanagari = DEVANAGARI_REGEX.test(combined);
  const fontFile = getTemplateFontFilename(options.template, isDevanagari);
  const font = loadBundledFont(fontFile);

  const maxFont = options.maxFontSize ?? 84;
  const candidateSizes = FONT_STEPS.filter((s) => s <= maxFont);
  if (candidateSizes.length === 0) {
    candidateSizes.push(52);
  }

  for (const size of candidateSizes) {
    const lines = tryLayoutWords(
      words,
      size,
      font,
      isDevanagari,
      options.uppercase
    );
    if (lines) {
      return { fontSize: size, lines, isDevanagari };
    }
  }

  return null;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function buildFittedCaptionChunks(
  allWords: TranscriptWord[],
  options: {
    clipStart: number;
    clipEnd: number;
    template: CaptionTemplate;
    uppercase: boolean;
    maxFontSize?: number;
    maxWordsPerChunk?: number;
  }
): FittedCaptionChunk[] {
  const clipDuration = Math.max(0, options.clipEnd - options.clipStart);
  if (clipDuration <= 0) return [];

  const maxWords = Math.min(4, Math.max(1, options.maxWordsPerChunk ?? 4));

  // Filter words overlapping [clipStart, clipEnd] and rebase to 0..clipDuration
  const clipWords: TranscriptWord[] = allWords
    .filter((w) => w.end > options.clipStart && w.start < options.clipEnd)
    .map((w) => {
      const start = round3(Math.max(0, w.start - options.clipStart));
      const end = round3(Math.min(clipDuration, Math.max(start + 0.05, w.end - options.clipStart)));
      return { word: w.word.trim(), start, end };
    })
    .filter((w) => w.word.length > 0);

  if (clipWords.length === 0) return [];

  const rawChunks: Array<{
    words: TranscriptWord[];
    fontSize: number;
    lines: TranscriptWord[][];
    isDevanagari: boolean;
  }> = [];

  let cursor = 0;
  while (cursor < clipWords.length) {
    let chosenCount = Math.min(maxWords, clipWords.length - cursor);

    // Trim chunk early at sentence boundaries or natural pauses > 0.45s
    for (let k = 1; k < chosenCount; k++) {
      const cur = clipWords[cursor + k - 1];
      const nxt = clipWords[cursor + k];
      if (/[.!?]$/.test(cur.word) || nxt.start - cur.end > 0.45) {
        chosenCount = k;
        break;
      }
      if (nxt.end - clipWords[cursor].start > MAX_CHUNK_DURATION_SEC) {
        chosenCount = Math.max(1, k);
        break;
      }
    }

    // Auto-fit font size 84 -> 52; if it still doesn't fit, use fewer words
    let fitted: ReturnType<typeof fitWordsIntoChunk> = null;
    while (chosenCount >= 1) {
      const candidate = clipWords.slice(cursor, cursor + chosenCount);
      fitted = fitWordsIntoChunk(candidate, {
        template: options.template,
        uppercase: options.uppercase,
        maxFontSize: options.maxFontSize,
      });
      if (fitted) break;
      chosenCount -= 1;
    }

    if (!fitted) {
      // Single ultra-long word fallback at minimum 52px
      const single = [clipWords[cursor]];
      rawChunks.push({
        words: single,
        fontSize: Math.min(52, options.maxFontSize ?? 52),
        lines: [single],
        isDevanagari: DEVANAGARI_REGEX.test(single[0].word),
      });
      cursor += 1;
    } else {
      rawChunks.push({
        words: clipWords.slice(cursor, cursor + chosenCount),
        ...fitted,
      });
      cursor += chosenCount;
    }
  }

  // Enforce timing rules: [0.25s, 2.5s], never overlap
  const finalChunks: FittedCaptionChunk[] = [];
  for (let i = 0; i < rawChunks.length; i++) {
    const c = rawChunks[i];
    const nextChunk = rawChunks[i + 1];
    const prevEnd = finalChunks.length > 0 ? finalChunks[finalChunks.length - 1].end : 0;

    const start = Math.max(prevEnd, c.words[0].start);
    let end = Math.max(start, c.words[c.words.length - 1].end);

    if (end - start < MIN_CHUNK_DURATION_SEC) {
      end = start + MIN_CHUNK_DURATION_SEC;
    }
    if (end - start > MAX_CHUNK_DURATION_SEC) {
      end = start + MAX_CHUNK_DURATION_SEC;
    }

    const nextAllowedEnd = nextChunk
      ? Math.min(clipDuration, Math.max(start + 0.05, nextChunk.words[0].start))
      : clipDuration;
    end = Math.min(end, nextAllowedEnd);

    if (end <= start) continue;

    // Rebase individual words safely inside [start, end]
    const rebasedWords = c.words.map((w, idx) => {
      const wStart = idx === 0 ? start : Math.max(start, Math.min(end - 0.04, w.start));
      const wEnd =
        idx === c.words.length - 1
          ? end
          : Math.max(wStart + 0.03, Math.min(end, w.end));
      return {
        word: w.word,
        start: round3(wStart),
        end: round3(wEnd),
      };
    });

    const lineLengths = c.lines.map((l) => l.length);
    const rebuiltLines: TranscriptWord[][] = [];
    let offset = 0;
    for (const len of lineLengths) {
      rebuiltLines.push(rebasedWords.slice(offset, offset + len));
      offset += len;
    }

    finalChunks.push({
      index: finalChunks.length,
      start: round3(start),
      end: round3(end),
      fontSize: c.fontSize,
      lines: rebuiltLines,
      words: rebasedWords,
      isDevanagari: c.isDevanagari,
    });
  }

  return finalChunks;
}
