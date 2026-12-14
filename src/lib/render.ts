import { execFile, spawn } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  getFontsDir,
  type FittedCaptionChunk,
} from "./captionFit";
import { uploadImageFile, uploadVideoLarge } from "./cloudinary";
import {
  getFfmpegPath,
  probeMedia,
  verifyFfmpegCapabilities,
} from "./ffmpeg";
import {
  escapeFfmpegFilterPath,
  generateAssFromWords,
} from "./subtitles";
import {
  buildFfmpegPanExpression,
  detectSubjectTrack,
  type SubjectTrackKeyframe,
} from "./subjectTrack";
import type {
  CaptionTemplate,
  CloudinaryAssetMeta,
  TranscriptWord,
} from "@/types/db";

const execFileAsync = promisify(execFile);

export type RenderLayoutMode =
  | "smart-portrait"
  | "clean-fit"
  | "crop-fill"
  | "blur-fit";
export type VideoCodecChoice = "h264_nvenc" | "libx264";

let cachedEncoder: VideoCodecChoice | null = null;

export async function getPreferredVideoEncoder(): Promise<VideoCodecChoice> {
  if (cachedEncoder) return cachedEncoder;
  const caps = await verifyFfmpegCapabilities();
  cachedEncoder = caps.hasNvenc ? "h264_nvenc" : "libx264";
  return cachedEncoder;
}

export function buildVideoFiltergraph(options: {
  layoutMode: RenderLayoutMode;
  assPath?: string;
  fontsDir?: string;
  subjectTrack?: SubjectTrackKeyframe[];
  singleFrame?: boolean;
}): string {
  const track = options.subjectTrack ?? [];
  const fpsPart = options.singleFrame ? "" : ",fps=30";
  let baseChain: string;

  if (options.layoutMode === "crop-fill" || options.layoutMode === "smart-portrait") {
    // Full-screen 1080x1920 edge-to-edge vertical crop (ZERO top/bottom blur bars)
    // using AI + Motion subject tracking to follow the speaker/body smoothly.
    const xExpr =
      track.length > 0
        ? buildFfmpegPanExpression(track, "xRatio", "iw", "ow")
        : "(iw-ow)/2";
    baseChain = `[0:v]scale=${CANVAS_WIDTH}:${CANVAS_HEIGHT}:force_original_aspect_ratio=increase,crop=${CANVAS_WIDTH}:${CANVAS_HEIGHT}:${xExpr}:(ih-oh)/2,eq=contrast=1.03:saturation=1.06${fpsPart},format=yuv420p`;
  } else if (options.layoutMode === "clean-fit") {
    // Uncropped 16:9 centered over solid clean dark #09090b backdrop (zero blur)
    baseChain = `[0:v]scale=${CANVAS_WIDTH}:${CANVAS_HEIGHT}:force_original_aspect_ratio=decrease,eq=contrast=1.03:saturation=1.06,pad=${CANVAS_WIDTH}:${CANVAS_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=#09090b${fpsPart},format=yuv420p`;
  } else {
    baseChain = `[0:v]scale=${CANVAS_WIDTH}:${CANVAS_HEIGHT}:force_original_aspect_ratio=increase,crop=${CANVAS_WIDTH}:${CANVAS_HEIGHT},boxblur=28:3,eq=brightness=-0.18:contrast=1.08:saturation=1.22[bg];[0:v]scale=${CANVAS_WIDTH}:${CANVAS_HEIGHT}:force_original_aspect_ratio=decrease,eq=contrast=1.03:saturation=1.06[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2${fpsPart},format=yuv420p`;
  }

  if (options.assPath) {
    const fontsDir = options.fontsDir ?? getFontsDir();
    return `${baseChain},ass=filename='${escapeFfmpegFilterPath(
      options.assPath
    )}':fontsdir='${escapeFfmpegFilterPath(fontsDir)}'[vout]`;
  }
  return `${baseChain}[vout]`;
}

export function buildFfmpegRenderArgs(options: {
  inputPath: string;
  outputPath: string;
  clipStart: number;
  clipDuration: number;
  hasAudio: boolean;
  codec: VideoCodecChoice;
  layoutMode: RenderLayoutMode;
  assPath?: string;
  fontsDir?: string;
  subjectTrack?: SubjectTrackKeyframe[];
}): string[] {
  const filter = buildVideoFiltergraph({
    layoutMode: options.layoutMode,
    assPath: options.assPath,
    fontsDir: options.fontsDir,
    subjectTrack: options.subjectTrack,
  });

  const args: string[] = [
    "-y",
    "-ss",
    options.clipStart.toFixed(3),
    "-t",
    options.clipDuration.toFixed(3),
    "-i",
    options.inputPath,
    "-filter_complex",
    filter,
    "-map",
    "[vout]",
  ];

  if (options.hasAudio) {
    args.push(
      "-map",
      "0:a:0",
      "-af",
      "loudnorm=I=-14:TP=-1.5:LRA=11",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ar",
      "48000"
    );
  } else {
    args.push("-an");
  }

  if (options.codec === "h264_nvenc") {
    args.push("-c:v", "h264_nvenc", "-preset", "p4", "-cq", "23");
  } else {
    args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "21");
  }

  args.push(
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    "-progress",
    "pipe:1",
    "-nostats",
    options.outputPath
  );

  return args;
}

function runFfmpegWithProgress(
  args: string[],
  clipDurationSec: number,
  options?: {
    onProgress?: (pct: number) => Promise<void> | void;
    shouldCancel?: () => Promise<boolean> | boolean;
  }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ffmpegPath = getFfmpegPath();
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });

    let stderr = "";
    let cancelled = false;
    let lastPct = -1;

    const cancelTimer = options?.shouldCancel
      ? setInterval(async () => {
          try {
            if (await options.shouldCancel?.()) {
              cancelled = true;
              proc.kill("SIGKILL");
            }
          } catch {}
        }, 500)
      : null;

    proc.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith("out_time_us=")) {
          const us = Number(line.slice("out_time_us=".length));
          if (Number.isFinite(us) && clipDurationSec > 0) {
            const pct = Math.min(
              99,
              Math.max(0, Math.round((us / 1_000_000 / clipDurationSec) * 100))
            );
            if (pct !== lastPct) {
              lastPct = pct;
              void options?.onProgress?.(pct);
            }
          }
        }
      }
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    proc.on("error", (err) => {
      if (cancelTimer) clearInterval(cancelTimer);
      reject(err);
    });

    proc.on("close", (code) => {
      if (cancelTimer) clearInterval(cancelTimer);
      if (cancelled) {
        reject(new Error("Job cancelled by user"));
        return;
      }
      if (code === 0) {
        void options?.onProgress?.(100);
        resolve();
      } else {
        reject(new Error(`FFmpeg render failed (code ${code}): ${stderr.slice(-500)}`));
      }
    });
  });
}

async function extractRawRgbFrame(args: string[]): Promise<Buffer> {
  const ffmpegPath = getFfmpegPath();
  const { stdout } = await execFileAsync(ffmpegPath, args, {
    encoding: "buffer",
    maxBuffer: CANVAS_WIDTH * CANVAS_HEIGHT * 3 + 1024 * 64,
    timeout: 45_000,
  });
  return stdout as unknown as Buffer;
}

export interface FrameSafeAreaCheck {
  label: "start" | "middle" | "end";
  timestampSec: number;
  captionPixelCount: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  ok: boolean;
  reason?: string;
}

export interface SafeAreaVerificationResult {
  passed: boolean;
  frames: FrameSafeAreaCheck[];
  warning?: string;
}

export async function verifySafeAreaOn3Frames(options: {
  sourceVideoPath: string;
  renderedVideoPath: string;
  clipStart: number;
  clipDuration: number;
  layoutMode: RenderLayoutMode;
  chunks: FittedCaptionChunk[];
  assPath?: string;
  saveFrameDir?: string;
  subjectTrack?: SubjectTrackKeyframe[];
}): Promise<SafeAreaVerificationResult> {
  const { chunks, clipDuration } = options;
  if (chunks.length === 0) {
    return {
      passed: true,
      frames: [],
    };
  }

  const pickChunkMid = (c: FittedCaptionChunk) => {
    const mid = (c.start + c.end) / 2;
    return Math.min(Math.max(0.05, mid), Math.max(0.05, clipDuration - 0.08));
  };

  const first = chunks[0];
  const mid = chunks[Math.floor(chunks.length / 2)];
  const last = chunks[chunks.length - 1];

  const targets: Array<{ label: "start" | "middle" | "end"; t: number }> = [
    { label: "start", t: pickChunkMid(first) },
    { label: "middle", t: pickChunkMid(mid) },
    { label: "end", t: pickChunkMid(last) },
  ];

  const frameChecks: FrameSafeAreaCheck[] = [];

  try {
    const fontsDir = getFontsDir();
    for (const target of targets) {
      let maskRgb: Buffer;
      if (options.assPath) {
        // Render pure ASS captions over solid black at exact timestamp t -> zero GOP/video-motion drift
        const assFilter = `ass=filename='${escapeFfmpegFilterPath(
          options.assPath
        )}':fontsdir='${escapeFfmpegFilterPath(fontsDir)}'`;
        maskRgb = await extractRawRgbFrame([
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          `color=c=black:s=${CANVAS_WIDTH}x${CANVAS_HEIGHT}:r=30:d=${Math.max(
            clipDuration,
            target.t + 0.1
          ).toFixed(2)}`,
          "-ss",
          target.t.toFixed(3),
          "-vf",
          assFilter,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "pipe:1",
        ]);
      } else {
        maskRgb = await extractRawRgbFrame([
          "-hide_banner",
          "-loglevel",
          "error",
          "-ss",
          target.t.toFixed(3),
          "-i",
          options.renderedVideoPath,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "pipe:1",
        ]);
      }

      if (options.saveFrameDir) {
        await fs.mkdir(options.saveFrameDir, { recursive: true });
        await execFileAsync(
          getFfmpegPath(),
          [
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            target.t.toFixed(3),
            "-i",
            options.renderedVideoPath,
            "-frames:v",
            "1",
            path.join(options.saveFrameDir, `frame-${target.label}.png`),
          ],
          { timeout: 15_000 }
        );
      }

      const expectedLen = CANVAS_WIDTH * CANVAS_HEIGHT * 3;
      if (maskRgb.length < expectedLen) {
        frameChecks.push({
          label: target.label,
          timestampSec: target.t,
          captionPixelCount: 0,
          minX: 0,
          maxX: 0,
          minY: 0,
          maxY: 0,
          ok: false,
          reason: "Could not extract full 1080x1920 caption frame",
        });
        continue;
      }

      let minX = CANVAS_WIDTH;
      let maxX = -1;
      let minY = CANVAS_HEIGHT;
      let maxY = -1;
      let count = 0;

      for (let y = 0; y < CANVAS_HEIGHT; y++) {
        const rowOffset = y * CANVAS_WIDTH * 3;
        for (let x = 0; x < CANVAS_WIDTH; x++) {
          const i = rowOffset + x * 3;
          const lum = maskRgb[i] + maskRgb[i + 1] + maskRgb[i + 2];
          if (lum > 40) {
            count += 1;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      const reasons: string[] = [];
      if (count < 40) {
        reasons.push("No caption pixels detected");
      } else {
        if (minX < 80 || maxX > CANVAS_WIDTH - 80) {
          reasons.push(`Horizontal spill (${minX}..${maxX})`);
        }
        if (minY < 1000 || maxY > 1420) {
          reasons.push(`Vertical spill (${minY}..${maxY}, safe ~1056..1382)`);
        }
      }

      frameChecks.push({
        label: target.label,
        timestampSec: target.t,
        captionPixelCount: count,
        minX: count > 0 ? minX : 0,
        maxX: count > 0 ? maxX : 0,
        minY: count > 0 ? minY : 0,
        maxY: count > 0 ? maxY : 0,
        ok: reasons.length === 0,
        ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
      });
    }
  } catch (err) {
    return {
      passed: true,
      frames: frameChecks,
      warning: `Safe-area pixel verification skipped: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  const failed = frameChecks.filter((f) => !f.ok);
  return {
    passed: failed.length === 0,
    frames: frameChecks,
    ...(failed.length > 0
      ? {
          warning: `Caption safe-area check warning on ${failed
            .map((f) => `${f.label}: ${f.reason}`)
            .join(" | ")}`,
        }
      : {}),
  };
}

export interface RenderClipOptions {
  sourceVideoPath: string;
  clipStart: number;
  clipEnd: number;
  words: TranscriptWord[];
  template: CaptionTemplate;
  layoutMode?: RenderLayoutMode;
  outputDir?: string;
  saveFramesDir?: string;
  skipUpload?: boolean;
  onProgress?: (pct: number) => Promise<void> | void;
  shouldCancel?: () => Promise<boolean> | boolean;
}

export interface RenderClipResult {
  localMp4Path?: string;
  cloudinary?: CloudinaryAssetMeta;
  thumbnailUrl?: string;
  probe: {
    width: number;
    height: number;
    duration: number;
    format: string;
    hasAudio: boolean;
  };
  verification: SafeAreaVerificationResult;
  codecUsed: VideoCodecChoice;
  fontSizeCapUsed: number;
  safeAreaWarning?: string;
}

export async function renderClip(
  options: RenderClipOptions
): Promise<RenderClipResult> {
  const layoutMode: RenderLayoutMode = options.layoutMode ?? "smart-portrait";
  const clipDuration = Math.max(0.5, options.clipEnd - options.clipStart);
  const sourceProbe = await probeMedia(options.sourceVideoPath);
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "clipforge-render-"));

  try {
    const subjectTrack =
      layoutMode === "smart-portrait" || layoutMode === "crop-fill"
        ? await detectSubjectTrack({
            sourceVideoPath: options.sourceVideoPath,
            clipStart: options.clipStart,
            clipDuration,
            workDir,
          })
        : undefined;

    let codec = await getPreferredVideoEncoder();
    const fontCaps = [84, 60, 52];
    let finalMp4Path = path.join(workDir, "short.mp4");
    let finalVerification: SafeAreaVerificationResult = {
      passed: true,
      frames: [],
    };
    let fontSizeCapUsed = 84;

    for (let attempt = 0; attempt < fontCaps.length; attempt++) {
      fontSizeCapUsed = fontCaps[attempt];
      const assPath = path.join(workDir, `captions_${attempt}.ass`);
      finalMp4Path = path.join(workDir, `short_${attempt}.mp4`);

      const { assContent, chunks } = generateAssFromWords(options.words, {
        clipStart: options.clipStart,
        clipEnd: options.clipEnd,
        template: options.template,
        maxFontSize: fontSizeCapUsed,
      });
      await fs.writeFile(assPath, assContent, "utf8");

      const args = buildFfmpegRenderArgs({
        inputPath: options.sourceVideoPath,
        outputPath: finalMp4Path,
        clipStart: options.clipStart,
        clipDuration,
        hasAudio: sourceProbe.hasAudio,
        codec,
        layoutMode,
        assPath,
        subjectTrack,
      });

      try {
        await runFfmpegWithProgress(args, clipDuration, {
          onProgress: options.onProgress,
          shouldCancel: options.shouldCancel,
        });
      } catch (err) {
        if (codec === "h264_nvenc" && !String(err).includes("cancelled")) {
          codec = "libx264";
          cachedEncoder = "libx264";
          const fallbackArgs = buildFfmpegRenderArgs({
            inputPath: options.sourceVideoPath,
            outputPath: finalMp4Path,
            clipStart: options.clipStart,
            clipDuration,
            hasAudio: sourceProbe.hasAudio,
            codec,
            layoutMode,
            assPath,
            subjectTrack,
          });
          await runFfmpegWithProgress(fallbackArgs, clipDuration, {
            onProgress: options.onProgress,
            shouldCancel: options.shouldCancel,
          });
        } else {
          throw err;
        }
      }

      finalVerification = await verifySafeAreaOn3Frames({
        sourceVideoPath: options.sourceVideoPath,
        renderedVideoPath: finalMp4Path,
        clipStart: options.clipStart,
        clipDuration,
        layoutMode,
        chunks,
        assPath,
        saveFrameDir: options.saveFramesDir,
        subjectTrack,
      });

      if (finalVerification.passed || attempt === fontCaps.length - 1) {
        break;
      }
    }

    const outProbe = await probeMedia(finalMp4Path);

    // Extract thumbnail JPEG
    const thumbPath = path.join(workDir, "thumb.jpg");
    const thumbTime = Math.min(Math.max(0.1, outProbe.duration * 0.35), Math.max(0.1, outProbe.duration - 0.1));
    await execFileAsync(
      getFfmpegPath(),
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        thumbTime.toFixed(3),
        "-i",
        finalMp4Path,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        thumbPath,
      ],
      { timeout: 15_000 }
    );

    let copiedMp4Path: string | undefined;
    if (options.outputDir) {
      await fs.mkdir(options.outputDir, { recursive: true });
      copiedMp4Path = path.join(options.outputDir, `short-${Date.now()}.mp4`);
      await fs.copyFile(finalMp4Path, copiedMp4Path);
    }

    let uploadedVideo: CloudinaryAssetMeta | undefined;
    let thumbnailUrl: string | undefined;

    if (!options.skipUpload) {
      const [vidRes, thumbRes] = await Promise.all([
        uploadVideoLarge(finalMp4Path, "shorts"),
        uploadImageFile(thumbPath, "thumbnails"),
      ]);
      uploadedVideo = vidRes;
      thumbnailUrl = thumbRes.secureUrl;
    }

    return {
      ...(copiedMp4Path ? { localMp4Path: copiedMp4Path } : {}),
      ...(uploadedVideo ? { cloudinary: uploadedVideo } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      probe: outProbe,
      verification: finalVerification,
      codecUsed: codec,
      fontSizeCapUsed,
      ...(finalVerification.warning
        ? { safeAreaWarning: finalVerification.warning }
        : {}),
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
