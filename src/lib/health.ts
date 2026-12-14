import { v2 as cloudinary } from "cloudinary";
import Groq from "groq-sdk";
import { pingMongo } from "./db";
import { getEnv } from "./env";

export type ServiceState = "connected" | "missing" | "error";

export interface ServiceHealthItem {
  id: "mongodb" | "cloudinary" | "groq" | "gemini";
  name: string;
  state: ServiceState;
  label: string;
  detail?: string;
  latencyMs?: number;
}

export interface HealthReport {
  ok: boolean;
  status: "ok" | "degraded";
  timestamp: string;
  services: ServiceHealthItem[];
}

interface CachedExternal {
  expiresAt: number;
  items: ServiceHealthItem[];
}

const CACHE_TTL_MS = 60_000;
let cachedExternal: CachedExternal | null = null;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out`)),
      ms
    );
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function checkMongoHealth(): Promise<ServiceHealthItem> {
  const { MONGODB_URI } = getEnv();
  if (!MONGODB_URI) {
    return {
      id: "mongodb",
      name: "MongoDB",
      state: "missing",
      label: "MongoDB URI missing",
    };
  }
  const res = await pingMongo();
  if (res.ok) {
    return {
      id: "mongodb",
      name: "MongoDB",
      state: "connected",
      label: "MongoDB connected",
      detail: `db: ${res.dbName}`,
      latencyMs: res.latencyMs,
    };
  }
  return {
    id: "mongodb",
    name: "MongoDB",
    state: "error",
    label: "MongoDB disconnected",
    detail: "Check MONGODB_URI or local MongoDB service",
    latencyMs: res.latencyMs,
  };
}

async function checkCloudinaryHealth(): Promise<ServiceHealthItem> {
  const env = getEnv();
  if (
    !env.CLOUDINARY_CLOUD_NAME ||
    !env.CLOUDINARY_API_KEY ||
    !env.CLOUDINARY_API_SECRET
  ) {
    return {
      id: "cloudinary",
      name: "Cloudinary",
      state: "missing",
      label: "Cloudinary key missing",
    };
  }
  const t0 = Date.now();
  try {
    cloudinary.config({
      cloud_name: env.CLOUDINARY_CLOUD_NAME,
      api_key: env.CLOUDINARY_API_KEY,
      api_secret: env.CLOUDINARY_API_SECRET,
      secure: true,
    });
    await withTimeout(cloudinary.api.ping(), 6000, "Cloudinary ping");
    return {
      id: "cloudinary",
      name: "Cloudinary",
      state: "connected",
      label: "Cloudinary connected",
      latencyMs: Date.now() - t0,
    };
  } catch {
    return {
      id: "cloudinary",
      name: "Cloudinary",
      state: "error",
      label: "Cloudinary error",
      detail: "Unable to reach Cloudinary",
      latencyMs: Date.now() - t0,
    };
  }
}

async function checkGroqHealth(): Promise<ServiceHealthItem> {
  const env = getEnv();
  if (!env.GROQ_API_KEY) {
    return {
      id: "groq",
      name: "Groq Whisper",
      state: "missing",
      label: "Groq key missing",
    };
  }
  const t0 = Date.now();
  try {
    const groq = new Groq({
      apiKey: env.GROQ_API_KEY,
      timeout: 6000,
      maxRetries: 0,
    });
    await withTimeout(groq.models.list(), 6000, "Groq models.list");
    return {
      id: "groq",
      name: "Groq Whisper",
      state: "connected",
      label: "Groq Whisper ready",
      latencyMs: Date.now() - t0,
    };
  } catch {
    return {
      id: "groq",
      name: "Groq Whisper",
      state: "error",
      label: "Groq Whisper error",
      detail: "Unable to verify Groq API key",
      latencyMs: Date.now() - t0,
    };
  }
}

async function checkGeminiHealth(): Promise<ServiceHealthItem> {
  const env = getEnv();
  if (!env.GEMINI_API_KEY) {
    return {
      id: "gemini",
      name: "Gemini AI",
      state: "missing",
      label: "Gemini key missing",
    };
  }
  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      return {
        id: "gemini",
        name: "Gemini AI",
        state: "error",
        label: "Gemini AI error",
        detail: `Model check failed (HTTP ${res.status})`,
        latencyMs: Date.now() - t0,
      };
    }
    return {
      id: "gemini",
      name: "Gemini AI",
      state: "connected",
      label: "Gemini AI ready",
      detail: model,
      latencyMs: Date.now() - t0,
    };
  } catch {
    return {
      id: "gemini",
      name: "Gemini AI",
      state: "error",
      label: "Gemini AI error",
      detail: "Unable to reach Gemini API",
      latencyMs: Date.now() - t0,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkAllServicesHealth(
  forceRefresh = false
): Promise<HealthReport> {
  const mongoPromise = checkMongoHealth();

  let externalItems: ServiceHealthItem[];
  if (!forceRefresh && cachedExternal && cachedExternal.expiresAt > Date.now()) {
    externalItems = cachedExternal.items;
  } else {
    externalItems = await Promise.all([
      checkCloudinaryHealth(),
      checkGroqHealth(),
      checkGeminiHealth(),
    ]);
    cachedExternal = {
      expiresAt: Date.now() + CACHE_TTL_MS,
      items: externalItems,
    };
  }

  const mongo = await mongoPromise;
  const services = [mongo, ...externalItems];
  const allConnected = services.every((s) => s.state === "connected");

  return {
    ok: mongo.state === "connected",
    status: allConnected ? "ok" : "degraded",
    timestamp: new Date().toISOString(),
    services,
  };
}
