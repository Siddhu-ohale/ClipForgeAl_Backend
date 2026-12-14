import {
  buildFittedCaptionChunks,
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  getBundledFontFamilyName,
  getTemplateFontFilename,
  SAFE_MARGIN_X,
  type FittedCaptionChunk,
} from "./captionFit";
import type {
  CaptionTemplate,
  TranscriptSegment,
  TranscriptWord,
} from "@/types/db";

export function formatSrtTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalMs = Math.round(clamped * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);

  return (
    String(hrs).padStart(2, "0") +
    ":" +
    String(min).padStart(2, "0") +
    ":" +
    String(sec).padStart(2, "0") +
    "," +
    String(ms).padStart(3, "0")
  );
}

function groupWordsIntoCues(
  words: TranscriptWord[],
  maxWordsPerCue = 5
): Array<{ start: number; end: number; text: string }> {
  const cues: Array<{ start: number; end: number; text: string }> = [];
  for (let i = 0; i < words.length; i += maxWordsPerCue) {
    const slice = words.slice(i, i + maxWordsPerCue);
    if (slice.length === 0) continue;
    const start = slice[0].start;
    const end = Math.max(start + 0.25, slice[slice.length - 1].end);
    cues.push({
      start,
      end,
      text: slice.map((w) => w.word).join(" "),
    });
  }
  return cues;
}

export function transcriptToSrt(
  transcript: {
    segments: TranscriptSegment[];
    words: TranscriptWord[];
  },
  options?: { maxWordsPerCue?: number; offsetSec?: number }
): string {
  const offset = options?.offsetSec ?? 0;
  const cues =
    transcript.segments.length > 0
      ? transcript.segments.map((s) => ({
          start: Math.max(0, s.start - offset),
          end: Math.max(0, s.end - offset),
          text: s.text.trim(),
        }))
      : groupWordsIntoCues(
          transcript.words.map((w) => ({
            ...w,
            start: Math.max(0, w.start - offset),
            end: Math.max(0, w.end - offset),
          })),
          options?.maxWordsPerCue ?? 5
        );

  return cues
    .filter((c) => c.text.length > 0 && c.end > c.start)
    .map((c, idx) => {
      return `${idx + 1}\n${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(
        c.end
      )}\n${c.text}`;
    })
    .join("\n\n")
    .concat(cues.length > 0 ? "\n" : "");
}

export interface CaptionTemplateStyle {
  id: CaptionTemplate;
  name: string;
  uppercase: boolean;
  primaryAssColor: string; // &H00BBGGRR
  activeAssColor: string; // &H00BBGGRR
  outlineAssColor: string;
  backAssColor: string;
  outlinePx: number; // 4..6 px
  shadowPx: number;
  bold: boolean;
  previewPrimaryHex: string;
  previewActiveHex: string;
}

export const CAPTION_TEMPLATE_STYLES: Record<
  CaptionTemplate,
  CaptionTemplateStyle
> = {
  "bold-viral": {
    id: "bold-viral",
    name: "Bold Viral",
    uppercase: true,
    primaryAssColor: "&H00FFFFFF",
    activeAssColor: "&H00FF6E8B", // vivid #8B6EFF accent
    outlineAssColor: "&H00000000",
    backAssColor: "&H80000000",
    outlinePx: 5,
    shadowPx: 2,
    bold: true,
    previewPrimaryHex: "#FFFFFF",
    previewActiveHex: "#6D4AFF",
  },
  "minimal-white": {
    id: "minimal-white",
    name: "Minimal White",
    uppercase: false,
    primaryAssColor: "&H00FFFFFF",
    activeAssColor: "&H00FED6DD", // soft #DDD6FE highlight
    outlineAssColor: "&H0018181B",
    backAssColor: "&H66000000",
    outlinePx: 4,
    shadowPx: 1,
    bold: true,
    previewPrimaryHex: "#FFFFFF",
    previewActiveHex: "#DDD6FE",
  },
  gaming: {
    id: "gaming",
    name: "Gaming",
    uppercase: true,
    primaryAssColor: "&H00FFFFFF",
    activeAssColor: "&H00ED3A7C", // electric #7C3AED purple
    outlineAssColor: "&H00000000",
    backAssColor: "&H99000000",
    outlinePx: 6,
    shadowPx: 2,
    bold: true,
    previewPrimaryHex: "#FFFFFF",
    previewActiveHex: "#7C3AED",
  },
  podcast: {
    id: "podcast",
    name: "Podcast",
    uppercase: false,
    primaryAssColor: "&H00FFFFFF",
    activeAssColor: "&H008AFDE6", // crisp warm #E6FD8A / #FDE68A -> BBGGRR: 8AE6FD
    outlineAssColor: "&H00111111",
    backAssColor: "&H80000000",
    outlinePx: 5,
    shadowPx: 2,
    bold: true,
    previewPrimaryHex: "#FFFFFF",
    previewActiveHex: "#FDE68A",
  },
  cinematic: {
    id: "cinematic",
    name: "Cinematic",
    uppercase: false,
    primaryAssColor: "&H00FFFFFF",
    activeAssColor: "&H000B9EF5", // warm amber #F59E0B
    outlineAssColor: "&H00000000",
    backAssColor: "&H80000000",
    outlinePx: 4,
    shadowPx: 2,
    bold: true,
    previewPrimaryHex: "#FFFFFF",
    previewActiveHex: "#F59E0B",
  },
};

export function formatAssTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalCs = Math.round(clamped * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);

  return (
    `${hrs}:` +
    `${String(min).padStart(2, "0")}:` +
    `${String(sec).padStart(2, "0")}.` +
    `${String(cs).padStart(2, "0")}`
  );
}

export function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}");
}

/**
 * Escapes Windows paths (backslashes + drive colons) for FFmpeg filter strings.
 */
export function escapeFfmpegFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'");
}

export function generateAssFromWords(
  words: TranscriptWord[],
  options: {
    clipStart: number;
    clipEnd: number;
    template: CaptionTemplate;
    maxFontSize?: number;
  }
): {
  assContent: string;
  chunks: FittedCaptionChunk[];
  fontFamily: string;
} {
  const style =
    CAPTION_TEMPLATE_STYLES[options.template] ??
    CAPTION_TEMPLATE_STYLES["bold-viral"];

  const chunks = buildFittedCaptionChunks(words, {
    clipStart: options.clipStart,
    clipEnd: options.clipEnd,
    template: style.id,
    uppercase: style.uppercase,
    maxFontSize: options.maxFontSize,
  });

  const hasDevanagari = chunks.some((c) => c.isDevanagari);
  const fontFile = getTemplateFontFilename(style.id, hasDevanagari);
  const fontFamily = getBundledFontFamilyName(fontFile);

  // Alignment=2 (bottom-center). With 1920px height and MarginV=560:
  // baseline sits at y = 1360px (70.8% from top), keeping 1-2 lines strictly inside 55%-72%.
  const marginV = 560;
  const defaultFontSize = chunks[0]?.fontSize ?? 72;

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${CANVAS_WIDTH}`,
    `PlayResY: ${CANVAS_HEIGHT}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${fontFamily},${defaultFontSize},${style.primaryAssColor},${style.activeAssColor},${style.outlineAssColor},${style.backAssColor},${style.bold ? -1 : 0},0,0,0,100,100,0,0,1,${style.outlinePx},${style.shadowPx},2,${SAFE_MARGIN_X},${SAFE_MARGIN_X},${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const events: string[] = [];

  for (const chunk of chunks) {
    const flatWords = chunk.lines.flat();
    for (let wIdx = 0; wIdx < flatWords.length; wIdx++) {
      const current = flatWords[wIdx];
      const next = flatWords[wIdx + 1];
      const evStart = wIdx === 0 ? chunk.start : current.start;
      const evEnd = next ? Math.max(evStart + 0.02, next.start) : chunk.end;
      if (evEnd <= evStart) continue;

      let globalIdx = 0;
      const renderedLines = chunk.lines.map((line) =>
        line
          .map((w) => {
            const rawWord = style.uppercase ? w.word.toUpperCase() : w.word;
            const escaped = escapeAssText(rawWord);
            const isActive = globalIdx === wIdx;
            globalIdx += 1;
            if (isActive) {
              return `{\\c${style.activeAssColor}&\\fscx110\\fscy110\\t(0,95,\\fscx100\\fscy100)}${escaped}{\\c${style.primaryAssColor}&\\fscx100\\fscy100}`;
            }
            return escaped;
          })
          .join(" ")
      );

      const dialogueText = `{\\fs${chunk.fontSize}}${renderedLines.join("\\N")}`;
      events.push(
        `Dialogue: 0,${formatAssTimestamp(evStart)},${formatAssTimestamp(
          evEnd
        )},Default,,0,0,0,,${dialogueText}`
      );
    }
  }

  return {
    assContent: [...header, ...events, ""].join("\n"),
    chunks,
    fontFamily,
  };
}
