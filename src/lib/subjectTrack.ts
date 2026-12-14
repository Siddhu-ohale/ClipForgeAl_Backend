import { GoogleGenAI, Type, type Schema } from "@google/genai";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { getEnv } from "./env";
import { getFfmpegPath } from "./ffmpeg";

const execFileAsync = promisify(execFile);

export interface SubjectTrackKeyframe {
  t: number; // seconds relative to clip start (0..clipDuration)
  xRatio: number; // 0..1 (horizontal subject/face/body center)
  yRatio: number; // 0..1 (vertical upper-body/face focus, ~0.35 bias)
}

const trackResponseSchema = z.object({
  points: z
    .array(
      z.object({
        frame: z.number().int().nonnegative(),
        xPercent: z.number().min(0).max(100),
        yPercent: z.number().min(0).max(100),
      })
    )
    .min(1),
});

const TRACK_GEMINI_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    points: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          frame: { type: Type.INTEGER },
          xPercent: { type: Type.NUMBER },
          yPercent: { type: Type.NUMBER },
        },
        required: ["frame", "xPercent", "yPercent"],
      },
    },
  },
  required: ["points"],
};

/**
 * Applies temporal smoothing so camera panning follows moving faces/bodies fluidly
 * without jerky frame-to-frame jumps.
 */
export function smoothSubjectTrack(
  points: SubjectTrackKeyframe[]
): SubjectTrackKeyframe[] {
  if (points.length <= 2) return points;
  const sorted = [...points].sort((a, b) => a.t - b.t);
  return sorted.map((curr, idx) => {
    const prev = sorted[Math.max(0, idx - 1)];
    const next = sorted[Math.min(sorted.length - 1, idx + 1)];
    return {
      t: curr.t,
      xRatio: Math.min(
        1,
        Math.max(0, prev.xRatio * 0.25 + curr.xRatio * 0.5 + next.xRatio * 0.25)
      ),
      yRatio: Math.min(
        1,
        Math.max(0, prev.yRatio * 0.25 + curr.yRatio * 0.5 + next.yRatio * 0.25)
      ),
    };
  });
}

/**
 * Evaluates normalized focus ratio [0..1] at a specific timestamp using linear interpolation.
 */
export function sampleTrackRatioAtTime(
  track: SubjectTrackKeyframe[],
  t: number,
  axis: "xRatio" | "yRatio"
): number {
  if (track.length === 0) return axis === "xRatio" ? 0.5 : 0.35;
  if (track.length === 1 || t <= track[0].t) return track[0][axis];
  const last = track[track.length - 1];
  if (t >= last.t) return last[axis];

  for (let i = 0; i < track.length - 1; i++) {
    const a = track[i];
    const b = track[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = Math.max(0.001, b.t - a.t);
      const frac = (t - a.t) / span;
      return a[axis] + (b[axis] - a[axis]) * frac;
    }
  }
  return last[axis];
}

/**
 * Builds an FFmpeg filter expression (single-quoted, comma-escaped) for smooth crop panning.
 * Note: crop offset is computed as ratio * (inputDim - outputDim).
 */
export function buildFfmpegPanExpression(
  track: SubjectTrackKeyframe[],
  axis: "xRatio" | "yRatio",
  inputDimSymbol: "iw" | "ih",
  outputDimSymbol: "ow" | "oh"
): string {
  const maxOffset = `(${inputDimSymbol}-${outputDimSymbol})`;
  if (track.length === 0) {
    return axis === "xRatio" ? `${maxOffset}/2` : `${maxOffset}*0.35`;
  }
  if (track.length === 1) {
    const r = Math.min(1, Math.max(0, track[0][axis])).toFixed(4);
    return `'${maxOffset}*${r}'`;
  }

  // Piecewise linear expression evaluated cleanly by FFmpeg per frame using timestamp `t`
  const sorted = [...track].sort((a, b) => a.t - b.t);
  let expr = `${maxOffset}*${sorted[sorted.length - 1][axis].toFixed(4)}`;

  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const dt = Math.max(0.05, b.t - a.t).toFixed(3);
    const r0 = a[axis].toFixed(4);
    const dr = (b[axis] - a[axis]).toFixed(4);
    const segVal = `${maxOffset}*(${r0}+(${dr})*max(0\\,(t-${a.t.toFixed(3)})/${dt}))`;
    expr = `if(lt(t\\,${b.t.toFixed(3)})\\,${segVal}\\,${expr})`;
  }

  return `'max(0\\,min(${maxOffset}\\,${expr}))'`;
}

/**
 * Extracts a compact tiled storyboard contact sheet from the clip and asks Gemini Vision
 * to track the main moving person's face/body position across the clip.
 */
/**
 * Extracts tiny 160x90 raw RGB frames via FFmpeg and computes a mathematical
 * motion-centroid track so moving subjects/bodies are followed accurately even
 * when vision models fall back to defaults.
 */
export async function detectMotionTrack(options: {
  sourceVideoPath: string;
  clipStart: number;
  clipDuration: number;
  frameCount?: number;
}): Promise<SubjectTrackKeyframe[]> {
  const count = Math.max(3, Math.min(12, options.frameCount ?? 8));
  const stepSec = Math.max(0.5, options.clipDuration / count);
  const w = 160;
  const h = 90;
  const frameBytes = w * h * 3;

  try {
    const { stdout } = await execFileAsync(
      getFfmpegPath(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        options.clipStart.toFixed(3),
        "-t",
        options.clipDuration.toFixed(3),
        "-i",
        options.sourceVideoPath,
        "-vf",
        `fps=1/${stepSec.toFixed(3)},scale=${w}:${h}`,
        "-frames:v",
        String(count),
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: frameBytes * (count + 2), timeout: 15_000 }
    );

    const buf = stdout as unknown as Buffer;
    const actualFrames = Math.floor(buf.length / frameBytes);
    if (actualFrames < 2) {
      return [];
    }

    const centroids: Array<{
      t: number;
      xRatio: number;
      yRatio: number;
      hasMotion: boolean;
    }> = [];

    for (let f = 0; f < actualFrames; f++) {
      const currOff = f * frameBytes;
      const cmpIdx = f === 0 ? 1 : f - 1;
      const cmpOff = cmpIdx * frameBytes;

      let sumW = 0;
      let sumX = 0;
      let sumY = 0;
      let movingPixels = 0;

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const p = (y * w + x) * 3;
          const diff =
            Math.abs(buf[currOff + p] - buf[cmpOff + p]) +
            Math.abs(buf[currOff + p + 1] - buf[cmpOff + p + 1]) +
            Math.abs(buf[currOff + p + 2] - buf[cmpOff + p + 2]);
          if (diff > 45) {
            movingPixels += 1;
            sumW += diff;
            sumX += (x / (w - 1)) * diff;
            sumY += (y / (h - 1)) * diff;
          }
        }
      }

      const t = Number(Math.min(options.clipDuration, f * stepSec + 0.2).toFixed(2));
      const hasMotion = movingPixels >= w * h * 0.015 && sumW > 0;
      centroids.push({
        t,
        xRatio: hasMotion ? sumX / sumW : 0.5,
        yRatio: hasMotion ? Math.min(0.65, Math.max(0.2, sumY / sumW)) : 0.35,
        hasMotion,
      });
    }

    if (!centroids.some((c) => c.hasMotion)) {
      return [];
    }

    return smoothSubjectTrack(
      centroids.map((c) => ({ t: c.t, xRatio: c.xRatio, yRatio: c.yRatio }))
    );
  } catch {
    return [];
  }
}

/**
 * Combines fast mathematical motion-centroid tracking with Gemini Vision
 * face/body localization to follow moving people & subjects smoothly.
 */
export async function detectSubjectTrack(options: {
  sourceVideoPath: string;
  clipStart: number;
  clipDuration: number;
  workDir: string;
}): Promise<SubjectTrackKeyframe[]> {
  const fallback: SubjectTrackKeyframe[] = [{ t: 0, xRatio: 0.5, yRatio: 0.35 }];
  const motionTrack = await detectMotionTrack(options);

  const env = getEnv();
  if (!env.GEMINI_API_KEY) {
    return motionTrack.length > 0 ? motionTrack : fallback;
  }

  const maxFrames = 6;
  const stepSec = Math.max(1.2, options.clipDuration / maxFrames);
  const timestamps: number[] = [];
  for (let t = 0.25; t < options.clipDuration && timestamps.length < maxFrames; t += stepSec) {
    timestamps.push(Number(t.toFixed(2)));
  }
  if (timestamps.length === 0) {
    timestamps.push(0);
  }

  const framePaths: string[] = [];

  try {
    const parts: Array<
      | { text: string }
      | { inlineData: { mimeType: string; data: string } }
    > = [
      {
        text: [
          `Analyze ${timestamps.length} sequential frames from a horizontal video clip for smart vertical 9:16 panning.`,
          "For EACH frame index, find the main speaking person's FACE/UPPER BODY (or primary moving object if no person is visible).",
          "Return exact xPercent (0=left edge, 100=right edge) and yPercent (0=top edge, 100=bottom edge) matching where the subject actually is in that specific frame.",
        ].join("\n"),
      },
    ];

    for (let idx = 0; idx < timestamps.length; idx++) {
      const framePath = path.join(options.workDir, `track-frame-${idx}.jpg`);
      framePaths.push(framePath);
      await execFileAsync(
        getFfmpegPath(),
        [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-ss",
          (options.clipStart + timestamps[idx]).toFixed(3),
          "-i",
          options.sourceVideoPath,
          "-frames:v",
          "1",
          "-vf",
          "scale=320:-2",
          "-q:v",
          "5",
          framePath,
        ],
        { timeout: 10_000 }
      );
      const imgBytes = await fs.readFile(framePath);
      parts.push({ text: `Frame ${idx} (t=${timestamps[idx]}s):` });
      parts.push({
        inlineData: {
          mimeType: "image/jpeg",
          data: imgBytes.toString("base64"),
        },
      });
    }

    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";

    const res = await Promise.race([
      ai.models.generateContent({
        model,
        contents: [{ role: "user", parts }],
        config: {
          responseMimeType: "application/json",
          responseSchema: TRACK_GEMINI_SCHEMA,
          temperature: 0.1,
        },
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Subject tracking timeout")), 20_000)
      ),
    ]);

    const rawText = (res.text || "").trim();
    const cleaned = rawText.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    const parsed = trackResponseSchema.parse(JSON.parse(cleaned));

    const visionPoints: SubjectTrackKeyframe[] = timestamps.map((t, idx) => {
      const match =
        parsed.points.find((p) => p.frame === idx) ??
        parsed.points[Math.min(idx, parsed.points.length - 1)];
      return {
        t,
        xRatio: Math.min(1, Math.max(0, (match?.xPercent ?? 50) / 100)),
        yRatio: Math.min(1, Math.max(0, (match?.yPercent ?? 35) / 100)),
      };
    });

    // If Vision stayed flat near 0.5 while motion track clearly detected movement, trust motion track
    const visionSpread =
      Math.max(...visionPoints.map((p) => p.xRatio)) -
      Math.min(...visionPoints.map((p) => p.xRatio));
    if (visionSpread < 0.04 && motionTrack.length >= 2) {
      return motionTrack;
    }

    if (motionTrack.length >= 2) {
      const blended = visionPoints.map((vp) => {
        const mx = sampleTrackRatioAtTime(motionTrack, vp.t, "xRatio");
        const my = sampleTrackRatioAtTime(motionTrack, vp.t, "yRatio");
        return {
          t: vp.t,
          xRatio: vp.xRatio * 0.65 + mx * 0.35,
          yRatio: vp.yRatio * 0.75 + my * 0.25,
        };
      });
      return smoothSubjectTrack(blended);
    }

    return smoothSubjectTrack(visionPoints);
  } catch {
    return motionTrack.length > 0 ? motionTrack : fallback;
  } finally {
    await Promise.all(framePaths.map((p) => fs.unlink(p).catch(() => {})));
  }
}
