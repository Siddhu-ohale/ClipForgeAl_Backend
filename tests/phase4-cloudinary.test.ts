import { describe, it, expect, beforeEach, afterAll } from "vitest";
import {
  createUploadSignature,
  formatCloudinaryError,
  resolveCloudinaryFolder,
} from "@/lib/cloudinary";
import {
  extractVideoExtension,
  isPathInsideTempUploadsDir,
  resolveSafeTempPaths,
} from "@/lib/tempUploads";

const origName = process.env.CLOUDINARY_CLOUD_NAME;
const origKey = process.env.CLOUDINARY_API_KEY;
const origSecret = process.env.CLOUDINARY_API_SECRET;

describe("Phase 4: Cloudinary signing and helpers", () => {
  beforeEach(() => {
    process.env.CLOUDINARY_CLOUD_NAME = "demo-cloud";
    process.env.CLOUDINARY_API_KEY = "1234567890";
    process.env.CLOUDINARY_API_SECRET = "super-secret-value";
  });

  afterAll(() => {
    process.env.CLOUDINARY_CLOUD_NAME = origName;
    process.env.CLOUDINARY_API_KEY = origKey;
    process.env.CLOUDINARY_API_SECRET = origSecret;
  });

  it("creates signed upload params without exposing apiSecret", () => {
    const res = createUploadSignature({ folder: "originals" });
    expect(res.cloudName).toBe("demo-cloud");
    expect(res.apiKey).toBe("1234567890");
    expect(res.folder).toBe("clipforge/originals");
    expect(res.signature).toMatch(/^[a-f0-9]{40}$/);
    expect(JSON.stringify(res)).not.toContain("super-secret-value");
  });

  it("maps folders and formats file-size errors clearly", () => {
    expect(resolveCloudinaryFolder("shorts")).toBe("clipforge/shorts");
    expect(resolveCloudinaryFolder("thumbnails")).toBe("clipforge/thumbnails");
    const msg = formatCloudinaryError(new Error("File size too large (413)"));
    expect(msg).toContain("100 MB");
  });

  it("validates video extensions and safe temp upload paths", () => {
    expect(extractVideoExtension("podcast_2gb.mp4")).toBe("mp4");
    expect(extractVideoExtension("My.Video.MOV")).toBe("mov");
    expect(extractVideoExtension("bad.txt")).toBe("");
    expect(extractVideoExtension("script.exe")).toBe("");

    const paths = resolveSafeTempPaths("tmp_12345678_abc", "mp4");
    expect(isPathInsideTempUploadsDir(paths.finalPath)).toBe(true);
    expect(isPathInsideTempUploadsDir("C:\\Windows\\System32\\evil.mp4")).toBe(false);
    expect(() => resolveSafeTempPaths("../escape", "mp4")).toThrow();
  });
});
