import { describe, it, expect } from "vitest";
import {
  computeOverlapRatio,
  snapAndRefineHighlights,
  splitTranscriptIntoWindows,
  type RawHighlight,
} from "@/lib/highlights";
import {
  parseAndValidateHighlightsJson,
  requestWindowHighlightsWithRetry,
} from "@/lib/gemini";
import type { TranscriptWord } from "@/types/db";

function makeSentenceWords(
  sentences: Array<{ text: string; start: number; step?: number }>
): TranscriptWord[] {
  const words: TranscriptWord[] = [];
  for (const s of sentences) {
    const tokens = s.text.split(/\s+/);
    const step = s.step ?? 0.4;
    let t = s.start;
    for (const tok of tokens) {
      words.push({
        word: tok,
        start: Math.round(t * 100) / 100,
        end: Math.round((t + step * 0.85) * 100) / 100,
      });
      t += step;
    }
  }
  return words;
}

describe("Phase 6: highlights selection rules and Gemini retries", () => {
  it("snaps start to sentence start, extends end to finish sentence, and clamps to video duration", () => {
    const words = makeSentenceWords([
      { start: 0, text: "Intro welcome everyone." },
      { start: 2.0, text: "Wait until you hear this crazy story about building an app overnight." },
      { start: 9.0, text: "We shipped everything before sunrise and thousands of users joined immediately." },
      { start: 16.0, text: "That single decision changed the entire company forever." },
    ]);

    const raw: RawHighlight[] = [
      {
        // Starts mid-sentence ("crazy" around 3.6s) and ends mid-sentence ("thousands" around 11.4s)
        start: 3.6,
        end: 11.4,
        hook: "Crazy overnight app story",
        category: "Storytelling",
        title: "How we shipped an app overnight",
        reason: "Strong hook and payoff",
        score: 88,
        completeSentence: true,
        description: "Story about shipping fast.",
        hashtags: ["Shorts", "#Startup"],
      },
    ];

    const res = snapAndRefineHighlights(raw, {
      words,
      videoDuration: 22,
      targetDuration: 18,
      mode: "auto",
      requestedCount: 5,
      maxClips: 10,
    });

    expect(res.clips.length).toBe(1);
    const clip = res.clips[0];
    // Should snap back to "Wait" (2.0s)
    expect(clip.start).toBe(2.0);
    // Should extend past 11.4s to finish the sentence ("immediately." ends at 13.34s)
    expect(clip.end).toBeCloseTo(13.34, 2);
    expect(clip.end).toBeLessThanOrEqual(22);
    expect(clip.duration).toBeLessThanOrEqual(60);
    expect(clip.hashtags).toEqual(["#Shorts", "#Startup"]);
  });

  it("enforces 60s hard cap and removes >30% overlaps keeping higher score", () => {
    const words: TranscriptWord[] = [];
    for (let i = 0; i < 200; i++) {
      words.push({
        word: i % 15 === 14 ? "done." : "word",
        start: i * 0.5,
        end: i * 0.5 + 0.4,
      });
    }

    const raw: RawHighlight[] = [
      {
        start: 2,
        end: 85, // exceeds 60s hard cap
        hook: "Long clip",
        category: "Podcast",
        title: "Main insight from podcast",
        reason: "High value",
        score: 91,
        completeSentence: true,
        description: "Podcast clip",
        hashtags: ["#Podcast"],
      },
      {
        start: 10,
        end: 40, // heavily overlaps clip 1 (>30%)
        hook: "Overlapping clip",
        category: "Podcast",
        title: "Another title",
        reason: "Lower score overlap",
        score: 72,
        completeSentence: true,
        description: "Overlapping",
        hashtags: ["#Podcast"],
      },
      {
        start: 62,
        end: 92, // separate clip later in video
        hook: "Second insight",
        category: "Educational",
        title: "Second independent lesson",
        reason: "Distinct topic",
        score: 84,
        completeSentence: true,
        description: "Educational clip",
        hashtags: ["#Learning"],
      },
    ];

    const res = snapAndRefineHighlights(raw, {
      words,
      videoDuration: 100,
      targetDuration: 30,
      mode: "auto",
      requestedCount: 5,
      maxClips: 10,
    });

    expect(res.clips.length).toBe(2);
    expect(res.clips[0].score).toBe(91);
    expect(res.clips[0].duration).toBeLessThanOrEqual(60);
    expect(res.clips[1].score).toBe(84);
    expect(computeOverlapRatio(res.clips[0], res.clips[1])).toBeLessThanOrEqual(0.3);
  });

  it("respects auto vs fixed modes without inventing clips", () => {
    const words = makeSentenceWords([
      {
        start: 0,
        text: "One great tip that saves hours every single week for creators who batch film their scripts in advance and edit with automated tools.",
        step: 0.6,
      },
      {
        start: 20,
        text: "Weak filler chatter without any strong hook or insight here just filling time before wrapping up the recording session today.",
        step: 0.6,
      },
    ]);

    const raw: RawHighlight[] = [
      {
        start: 0,
        end: 14,
        hook: "Save hours weekly",
        category: "Educational",
        title: "Creator time-saving tip",
        reason: "Actionable",
        score: 85,
        completeSentence: true,
        description: "Tip",
        hashtags: ["#Creator"],
      },
      {
        start: 20,
        end: 34,
        hook: "Filler",
        category: "Other",
        title: "Low score filler",
        reason: "Weak",
        score: 35,
        completeSentence: true,
        description: "Filler",
        hashtags: ["#Other"],
      },
    ];

    const autoRes = snapAndRefineHighlights(raw, {
      words,
      videoDuration: 40,
      targetDuration: 15,
      mode: "auto",
      requestedCount: 5,
      maxClips: 20,
    });
    expect(autoRes.clips.length).toBe(1);
    expect(autoRes.clips[0].score).toBe(85);

    const fixedRes = snapAndRefineHighlights(raw, {
      words,
      videoDuration: 40,
      targetDuration: 15,
      mode: "fixed",
      requestedCount: 5,
      maxClips: 20,
    });
    expect(fixedRes.clips.length).toBe(2);
    expect(fixedRes.shortfallReason).toBeTruthy();
  });

  it("splits long transcripts into overlapping compact windows", () => {
    const words: TranscriptWord[] = [
      { word: "Start", start: 10, end: 11 },
      { word: "middle", start: 1220, end: 1221 },
      { word: "end", start: 2450, end: 2451 },
    ];
    const windows = splitTranscriptIntoWindows([], words, 2500, 1200, 60);
    expect(windows.length).toBe(3);
    expect(windows[0].compactText).toContain("[10.00-11.00] Start");
    expect(windows[1].compactText).toContain("middle");
    expect(windows[2].compactText).toContain("end");
  });

  it("retries up to 3 times with correction prompt on invalid JSON/Zod output (mocked)", async () => {
    let calls = 0;
    const mockedGen = async (prompt: string) => {
      calls += 1;
      if (calls === 1) return "not valid json {";
      if (calls === 2) {
        expect(prompt).toContain("CORRECTION REQUIRED");
        return JSON.stringify({ highlights: [{ start: 10, end: 5 }] }); // fails zod
      }
      return JSON.stringify({
        highlights: [
          {
            start: 1,
            end: 16,
            hook: "Recovered hook",
            category: "Educational",
            title: "Recovered valid highlight",
            reason: "Good",
            score: 82,
            completeSentence: true,
            description: "Valid after retry",
            hashtags: ["#Shorts"],
          },
        ],
      });
    };

    const res = await requestWindowHighlightsWithRetry("base prompt", mockedGen);
    expect(calls).toBe(3);
    expect(res.length).toBe(1);
    expect(res[0].title).toBe("Recovered valid highlight");

    const invalidCheck = parseAndValidateHighlightsJson('{"highlights": [{"start": -1}]}');
    expect(invalidCheck.ok).toBe(false);
  });
});
