import { describe, it, expect } from "vitest";
import { maskSecret, parseEnv, getConfiguredServices } from "@/lib/env";
import { verifyFfmpegCapabilities } from "@/lib/ffmpeg";

describe("Phase 1: env and ffmpeg setup", () => {
  it("parses defaults and masks secrets safely", () => {
    const env = parseEnv({
      APP_SECRET: "a".repeat(64),
      GROQ_API_KEY: "gsk_1234567890abcdef",
    });

    expect(env.APP_URL).toBe("http://localhost:3000");
    expect(env.MONGODB_DB).toBe("clipforge");
    expect(env.MAX_VIDEO_SIZE_MB).toBe(500);
    expect(env.DEFAULT_CLIP_DURATION).toBe(30);
    expect(env.MAX_AUTO_CLIPS).toBe(20);
    expect(maskSecret(env.GROQ_API_KEY)).toBe("gsk_****cdef");

    const services = getConfiguredServices(env);
    expect(services.groq).toBe(true);
    expect(services.mongodb).toBe(false);
  });

  it("verifies bundled ffmpeg with libass support", async () => {
    const caps = await verifyFfmpegCapabilities();
    expect(caps.version.toLowerCase()).toContain("ffmpeg version");
    expect(caps.hasLibass).toBe(true);
  });
});
