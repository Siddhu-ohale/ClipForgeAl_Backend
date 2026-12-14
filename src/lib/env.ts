import { z } from "zod";

const nonEmptyOptional = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

const positiveIntFromEnv = (fallback: number) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (!v || !v.trim()) return fallback;
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
    });

export const envSchema = z.object({
  // Server & URLs
  PORT: positiveIntFromEnv(4000),
  BACKEND_URL: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : "http://localhost:4000")),
  FRONTEND_URL: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : "http://localhost:3000")),
  CORS_ORIGINS: nonEmptyOptional,
  APP_URL: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : "http://localhost:3000")),
  APP_SECRET: nonEmptyOptional,
  ADMIN_PASSWORD: nonEmptyOptional,

  // MongoDB
  MONGODB_URI: nonEmptyOptional,
  MONGODB_DB: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : "clipforge")),

  // Cloudinary
  CLOUDINARY_CLOUD_NAME: nonEmptyOptional,
  CLOUDINARY_API_KEY: nonEmptyOptional,
  CLOUDINARY_API_SECRET: nonEmptyOptional,

  // Groq
  GROQ_API_KEY: nonEmptyOptional,
  GROQ_WHISPER_MODEL: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : "whisper-large-v3-turbo")),

  // Gemini
  GEMINI_API_KEY: nonEmptyOptional,
  GEMINI_MODEL: nonEmptyOptional,

  // Limits
  MAX_VIDEO_SIZE_MB: positiveIntFromEnv(500),
  DEFAULT_CLIP_DURATION: positiveIntFromEnv(30),
  MAX_AUTO_CLIPS: positiveIntFromEnv(20),

  // YouTube
  GOOGLE_CLIENT_ID: nonEmptyOptional,
  GOOGLE_CLIENT_SECRET: nonEmptyOptional,
  GOOGLE_REDIRECT_URI: z
    .string()
    .trim()
    .optional()
    .transform((v) =>
      v && v.length > 0 ? v : "http://localhost:4000/api/youtube/callback"
    ),
});

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(
  raw: Record<string, string | undefined> = process.env
): AppEnv {
  const parsed = envSchema.parse(raw);
  // Keep FRONTEND_URL and APP_URL aligned when only one is provided
  if (!raw.FRONTEND_URL?.trim() && raw.APP_URL?.trim()) {
    parsed.FRONTEND_URL = parsed.APP_URL;
  } else if (raw.FRONTEND_URL?.trim() && !raw.APP_URL?.trim()) {
    parsed.APP_URL = parsed.FRONTEND_URL;
  }
  return parsed;
}

export function getEnv(): AppEnv {
  return parseEnv(process.env);
}

export function maskSecret(value?: string): string {
  if (!value) return "(missing)";
  if (value.length <= 8) return "****";
  const prefix = value.includes("_")
    ? value.slice(0, value.indexOf("_") + 1)
    : value.slice(0, 4);
  const suffix = value.slice(-4);
  return `${prefix}****${suffix}`;
}

export function getConfiguredServices(env: AppEnv = getEnv()) {
  return {
    app: Boolean(env.APP_SECRET && env.ADMIN_PASSWORD),
    mongodb: Boolean(env.MONGODB_URI),
    cloudinary: Boolean(
      env.CLOUDINARY_CLOUD_NAME &&
        env.CLOUDINARY_API_KEY &&
        env.CLOUDINARY_API_SECRET
    ),
    groq: Boolean(env.GROQ_API_KEY),
    gemini: Boolean(env.GEMINI_API_KEY && env.GEMINI_MODEL),
    youtube: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
  };
}
