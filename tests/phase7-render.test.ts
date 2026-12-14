import { describe, it, expect } from "vitest";
import {
  buildFittedCaptionChunks,
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  SAFE_MAX_WIDTH,
} from "@/lib/captionFit";
import {
  CAPTION_TEMPLATE_STYLES,
  escapeFfmpegFilterPath,
  generateAssFromWords,
} from "@/lib/subtitles";
import { buildFfmpegRenderArgs } from "@/lib/render";
import {
  buildFfmpegPanExpression,
  sampleTrackRatioAtTime,
  smoothSubjectTrack,
} from "@/lib/subjectTrack";
import type { CaptionTemplate, TranscriptWord } from "@/types/db";

describe("Phase 7: caption auto-fit, ASS templates, and FFmpeg command builder", () => {
  it("auto-fits font size 84->52, reduces words if needed, and keeps chunks non-overlapping", () => {
    const words: TranscriptWord[] = [
      { word: "Short", start: 10.0, end: 10.2 },
      { word: "hook.", start: 10.2, end: 10.5 },
      { word: "Extraordinarily", start: 10.6, end: 11.1 },
      { word: "unbelievable", start: 11.1, end: 11.6 },
      { word: "transformation", start: 11.6, end: 12.2 },
      { word: "happening", start: 12.2, end: 12.7 },
    ];

    const chunks = buildFittedCaptionChunks(words, {
      clipStart: 10,
      clipEnd: 15,
      template: "bold-viral",
      uppercase: true,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      expect(c.fontSize).toBeGreaterThanOrEqual(52);
      expect(c.fontSize).toBeLessThanOrEqual(84);
      expect(c.lines.length).toBeLessThanOrEqual(2);
      expect(c.end - c.start).toBeGreaterThanOrEqual(0.24);
      expect(c.end - c.start).toBeLessThanOrEqual(2.5);
      if (i > 0) {
        expect(c.start).toBeGreaterThanOrEqual(chunks[i - 1].end);
      }
    }
    expect(SAFE_MAX_WIDTH).toBe(900);
  });

  it("handles Hindi Devanagari words with Noto Sans Devanagari", () => {
    const words: TranscriptWord[] = [
      { word: "नमस्ते", start: 0.1, end: 0.5 },
      { word: "दोस्तों", start: 0.5, end: 0.9 },
      { word: "आज", start: 0.9, end: 1.2 },
      { word: "सीखते", start: 1.2, end: 1.7 },
    ];

    const ass = generateAssFromWords(words, {
      clipStart: 0,
      clipEnd: 3,
      template: "bold-viral",
    });

    expect(ass.chunks.some((c) => c.isDevanagari)).toBe(true);
    expect(ass.fontFamily).toContain("Noto Sans Devanagari");
    expect(ass.assContent).toContain("PlayResX: 1080");
    expect(ass.assContent).toContain("PlayResY: 1920");
    expect(ass.assContent).toContain(",90,90,560,1");
  });

  it("generates ASS for all 5 original templates and escapes Windows FFmpeg paths", () => {
    const words: TranscriptWord[] = [
      { word: "Never", start: 0.1, end: 0.4 },
      { word: "quit", start: 0.4, end: 0.8 },
    ];

    const templates = Object.keys(CAPTION_TEMPLATE_STYLES) as CaptionTemplate[];
    expect(templates).toHaveLength(5);

    for (const tpl of templates) {
      const { assContent } = generateAssFromWords(words, {
        clipStart: 0,
        clipEnd: 2,
        template: tpl,
      });
      expect(assContent).toContain("[V4+ Styles]");
      expect(assContent).toContain("Dialogue: 0,");
    }

    const escaped = escapeFfmpegFilterPath("C:\\Projects\\YT Shorts\\assets\\fonts");
    expect(escaped).toBe("C\\:/Projects/YT Shorts/assets/fonts");
  });

  it("builds 1080x1920 H.264/AAC FFmpeg args with loudnorm, faststart, and ass filter", () => {
    const args = buildFfmpegRenderArgs({
      inputPath: "C:\\Projects\\YT Shorts\\in.mp4",
      outputPath: "C:\\Projects\\YT Shorts\\out.mp4",
      clipStart: 5.5,
      clipDuration: 15,
      hasAudio: true,
      codec: "libx264",
      layoutMode: "blur-fit",
      assPath: "C:\\temp\\cap.ass",
      fontsDir: "C:\\Projects\\YT Shorts\\assets\\fonts",
    });

    const joined = args.join(" ");
    expect(joined).toContain(`scale=${CANVAS_WIDTH}:${CANVAS_HEIGHT}`);
    expect(joined).toContain("boxblur=28:3");
    expect(joined).toContain("fps=30,format=yuv420p");
    expect(joined).toContain("ass=filename='C\\:/temp/cap.ass':fontsdir='C\\:/Projects/YT Shorts/assets/fonts'");
    expect(joined).toContain("loudnorm=I=-14:TP=-1.5:LRA=11");
    expect(joined).toContain("-c:v libx264");
    expect(joined).toContain("-c:a aac");
    expect(joined).toContain("-movflags +faststart");
    expect(joined).toContain("-progress pipe:1");

    const cropArgs = buildFfmpegRenderArgs({
      inputPath: "C:\\Projects\\YT Shorts\\in.mp4",
      outputPath: "C:\\Projects\\YT Shorts\\out.mp4",
      clipStart: 0,
      clipDuration: 15,
      hasAudio: false,
      codec: "libx264",
      layoutMode: "crop-fill",
    }).join(" ");
    expect(cropArgs).toContain("force_original_aspect_ratio=increase,crop=1080:1920");
    expect(cropArgs).toContain("-an");

    const track = smoothSubjectTrack([
      { t: 0, xRatio: 0.2, yRatio: 0.3 },
      { t: 2, xRatio: 0.8, yRatio: 0.4 },
      { t: 4, xRatio: 0.6, yRatio: 0.35 },
    ]);
    expect(track).toHaveLength(3);
    expect(sampleTrackRatioAtTime(track, 1, "xRatio")).toBeGreaterThan(0.3);

    const smartArgs = buildFfmpegRenderArgs({
      inputPath: "C:\\Projects\\YT Shorts\\in.mp4",
      outputPath: "C:\\Projects\\YT Shorts\\out.mp4",
      clipStart: 0,
      clipDuration: 15,
      hasAudio: true,
      codec: "libx264",
      layoutMode: "smart-portrait",
      subjectTrack: track,
    }).join(" ");
    expect(smartArgs).toContain("scale=1080:1920");
    expect(smartArgs).toContain("if(lt(t\\,");
    expect(smartArgs).not.toContain("boxblur");

    const cleanFitArgs = buildFfmpegRenderArgs({
      inputPath: "C:\\Projects\\YT Shorts\\in.mp4",
      outputPath: "C:\\Projects\\YT Shorts\\out.mp4",
      clipStart: 0,
      clipDuration: 15,
      hasAudio: true,
      codec: "libx264",
      layoutMode: "clean-fit",
    }).join(" ");
    expect(cleanFitArgs).toContain("pad=1080:1920");
    expect(cleanFitArgs).not.toContain("boxblur");
    expect(buildFfmpegPanExpression(track, "xRatio", "iw", "ow")).toContain("if(lt(t\\,");
  });
});
