import { execFileSync } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import { getFfmpegPath, splitAudioIntoChunks } from "@/lib/ffmpeg";
import { mergeTranscriptionChunks } from "@/lib/groq";
import { formatSrtTimestamp, transcriptToSrt } from "@/lib/subtitles";

describe("Phase 5: audio chunking, transcript merging, and SRT", () => {
  it("merges chunk words and segments with offsets and overlap deduplication", () => {
    const merged = mergeTranscriptionChunks([
      {
        index: 0,
        startOffsetSec: 0,
        overlapSec: 0,
        language: "en",
        text: "Hello world this is great",
        words: [
          { word: "Hello", start: 0.1, end: 0.4 },
          { word: "world", start: 0.5, end: 0.9 },
          { word: "this", start: 1.2, end: 1.5 },
          { word: "is", start: 1.6, end: 1.8 },
          { word: "great", start: 1.9, end: 2.3 },
        ],
        segments: [
          { id: 0, start: 0.1, end: 2.3, text: "Hello world this is great" },
        ],
      },
      {
        index: 1,
        startOffsetSec: 1.5,
        overlapSec: 1,
        language: "en",
        text: "is great and super fast",
        words: [
          // "is" and "great" fall in the overlap around 1.5..2.3s
          { word: "is", start: 0.1, end: 0.3 },
          { word: "great", start: 0.4, end: 0.8 },
          { word: "and", start: 1.0, end: 1.3 },
          { word: "super", start: 1.4, end: 1.8 },
          { word: "fast", start: 1.9, end: 2.4 },
        ],
        segments: [
          { id: 0, start: 0.1, end: 2.4, text: "is great and super fast" },
        ],
      },
    ]);

    expect(merged.language).toBe("en");
    expect(merged.words.map((w) => w.word)).toEqual([
      "Hello",
      "world",
      "this",
      "is",
      "great",
      "and",
      "super",
      "fast",
    ]);
    // Verify non-decreasing, non-overlapping timestamps
    for (let i = 1; i < merged.words.length; i++) {
      expect(merged.words[i].start).toBeGreaterThanOrEqual(
        merged.words[i - 1].end
      );
    }
    expect(merged.words[5].start).toBe(2.5); // 1.5 + 1.0
    expect(merged.segments.length).toBe(1);
    expect(merged.segments[0].text).toBe("Hello world this is great and super fast");
  });

  it("formats SRT timestamps and generates valid SRT output", () => {
    expect(formatSrtTimestamp(0)).toBe("00:00:00,000");
    expect(formatSrtTimestamp(65.432)).toBe("00:01:05,432");

    const srt = transcriptToSrt({
      segments: [
        { id: 0, start: 0.5, end: 2.25, text: "First line here." },
        { id: 1, start: 2.5, end: 5.0, text: "Second line." },
      ],
      words: [],
    });

    expect(srt).toContain("1\n00:00:00,500 --> 00:00:02,250\nFirst line here.");
    expect(srt).toContain("2\n00:00:02,500 --> 00:00:05,000\nSecond line.");

    const wordFallback = transcriptToSrt(
      {
        segments: [],
        words: [
          { word: "One", start: 1.0, end: 1.3 },
          { word: "two", start: 1.4, end: 1.7 },
          { word: "three", start: 1.8, end: 2.1 },
        ],
      },
      { maxWordsPerCue: 2 }
    );
    expect(wordFallback).toContain("1\n00:00:01,000 --> 00:00:01,700\nOne two");
    expect(wordFallback).toContain("2\n00:00:01,800 --> 00:00:02,100\nthree");
  });

  it("splits longer audio into overlapping MP3 chunks using bundled FFmpeg", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cf-chunk-test-"));
    try {
      const audioPath = path.join(tmpDir, "tone.mp3");
      execFileSync(
        getFfmpegPath(),
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=5",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-b:a",
          "32k",
          audioPath,
        ],
        { stdio: "pipe" }
      );

      const chunks = await splitAudioIntoChunks(
        audioPath,
        path.join(tmpDir, "chunks"),
        { chunkDurationSec: 2, overlapSec: 0.5 }
      );

      expect(chunks.length).toBe(3);
      expect(chunks[0].startOffsetSec).toBe(0);
      expect(chunks[1].startOffsetSec).toBe(2);
      expect(chunks[2].startOffsetSec).toBe(4);
      for (const c of chunks) {
        expect(c.bytes).toBeGreaterThan(100);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
