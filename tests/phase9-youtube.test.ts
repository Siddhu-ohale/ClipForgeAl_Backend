import { describe, expect, it } from "vitest";
import {
  buildYouTubeDescription,
  decryptToken,
  deriveUploadStatusText,
  encryptToken,
  formatYouTubeError,
  normalizeHashtags,
  publishShortInputSchema,
} from "@/lib/youtube";

describe("Phase 9: YouTube token encryption and publish validation", () => {
  const testSecret = "super-secret-clipforge-test-key-32-chars-min";
  const validClipId = "675f1a2b3c4d5e6f7a8b9c0d";

  it("encrypts and decrypts refresh tokens with AES-256-GCM", () => {
    const refreshToken = "1//0gFakeRefreshTokenExampleValue12345";
    const enc1 = encryptToken(refreshToken, testSecret);
    const enc2 = encryptToken(refreshToken, testSecret);

    expect(enc1.startsWith("v1:")).toBe(true);
    expect(enc1).not.toBe(enc2); // Unique random IV every encryption
    expect(enc1).not.toContain(refreshToken);

    expect(decryptToken(enc1, testSecret)).toBe(refreshToken);
    expect(decryptToken(enc2, testSecret)).toBe(refreshToken);
  });

  it("rejects tampered ciphertext or wrong secret on decrypt", () => {
    const enc = encryptToken("1//0gSecretTokenValue", testSecret);
    expect(() => decryptToken(enc, "wrong-secret-key-at-least-16-chars")).toThrow();

    const parts = enc.split(":");
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -2)}AA`;
    expect(() => decryptToken(tampered, testSecret)).toThrow();
  });

  it("enforces explicit approvalConfirmed === true before publishing", () => {
    const missingApproval = publishShortInputSchema.safeParse({
      clipId: validClipId,
      title: "My Viral Short",
      privacy: "private",
    });
    expect(missingApproval.success).toBe(false);

    const falseApproval = publishShortInputSchema.safeParse({
      clipId: validClipId,
      title: "My Viral Short",
      privacy: "private",
      approvalConfirmed: false,
    });
    expect(falseApproval.success).toBe(false);

    const approved = publishShortInputSchema.safeParse({
      clipId: validClipId,
      title: "My Viral Short",
      hashtags: "#Viral, #Tips",
      privacy: "private",
      approvalConfirmed: true,
    });
    expect(approved.success).toBe(true);
  });

  it("enforces YouTube rules on title length and scheduled privacy", () => {
    const longTitle = publishShortInputSchema.safeParse({
      clipId: validClipId,
      title: "a".repeat(101),
      privacy: "private",
      approvalConfirmed: true,
    });
    expect(longTitle.success).toBe(false);

    const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const scheduledPublic = publishShortInputSchema.safeParse({
      clipId: validClipId,
      title: "Scheduled Short",
      privacy: "public",
      publishAt: futureIso,
      approvalConfirmed: true,
    });
    expect(scheduledPublic.success).toBe(false);

    const scheduledPrivate = publishShortInputSchema.safeParse({
      clipId: validClipId,
      title: "Scheduled Short",
      privacy: "private",
      publishAt: futureIso,
      approvalConfirmed: true,
    });
    expect(scheduledPrivate.success).toBe(true);
  });

  it("normalizes hashtags and ensures #Shorts in description", () => {
    const tags = normalizeHashtags("viral, #AI, Shorts!, viral");
    expect(tags).toEqual(["#viral", "#AI", "#Shorts"]);

    const descNoShorts = buildYouTubeDescription("Hook summary", ["#viral", "#tips"]);
    expect(descNoShorts).toContain("#Shorts");
    expect(descNoShorts).toContain("#viral #tips");
  });

  it("derives status text and translates Google OAuth / quota errors cleanly", () => {
    expect(
      deriveUploadStatusText({
        uploadStatus: "processed",
        privacyStatus: "public",
      })
    ).toBe("Live");

    expect(
      deriveUploadStatusText({
        uploadStatus: "uploaded",
        privacyStatus: "private",
        publishAt: "2027-01-01T10:00:00.000Z",
      })
    ).toBe("Scheduled");

    const expiredErr = formatYouTubeError({
      message: "invalid_grant: Token has been expired or revoked.",
    });
    expect(expiredErr.status).toBe(401);
    expect(expiredErr.code).toBe("YOUTUBE_TOKEN_EXPIRED");
    expect(expiredErr.message).toContain("7 days");

    const quotaErr = formatYouTubeError({
      response: {
        status: 403,
        data: {
          error: {
            code: 403,
            message: "The request cannot be completed because you have exceeded your quota.",
            errors: [{ reason: "quotaExceeded" }],
          },
        },
      },
    });
    expect(quotaErr.status).toBe(429);
    expect(quotaErr.code).toBe("YOUTUBE_QUOTA_EXCEEDED");
  });
});
