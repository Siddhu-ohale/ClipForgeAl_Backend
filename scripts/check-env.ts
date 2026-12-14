import { MongoClient } from "mongodb";
import { v2 as cloudinary } from "cloudinary";
import Groq from "groq-sdk";
import { GoogleGenAI } from "@google/genai";
import { maskSecret, parseEnv } from "../src/lib/env";
import { loadBackendEnv } from "../src/lib/loadEnv";

loadBackendEnv();

type CheckResult = {
  service: string;
  ok: boolean;
  detail: string;
  fixHinglish?: string;
};

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms / 1000}s`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function checkApp(env: ReturnType<typeof parseEnv>): Promise<CheckResult> {
  const missing: string[] = [];
  if (!env.APP_SECRET) missing.push("APP_SECRET");
  if (!env.ADMIN_PASSWORD) missing.push("ADMIN_PASSWORD");
  if (missing.length > 0) {
    return {
      service: "App Auth",
      ok: false,
      detail: `Missing: ${missing.join(", ")}`,
      fixHinglish:
        ".env.local me ADMIN_PASSWORD aur APP_SECRET set karo (Guide Section 5.2 dekho).",
    };
  }
  return {
    service: "App Auth",
    ok: true,
    detail: `APP_URL=${env.APP_URL}, APP_SECRET=${maskSecret(env.APP_SECRET)}`,
  };
}

async function checkMongo(
  env: ReturnType<typeof parseEnv>
): Promise<CheckResult> {
  if (!env.MONGODB_URI) {
    return {
      service: "MongoDB",
      ok: false,
      detail: "MONGODB_URI missing",
      fixHinglish:
        ".env.local me MONGODB_URI daalo. Local ke liye mongodb://127.0.0.1:27017 ya Atlas ke liye Guide Section 5.3 follow karo.",
    };
  }
  const client = new MongoClient(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  });
  try {
    await withTimeout(client.connect(), 6000, "MongoDB connect");
    await withTimeout(client.db(env.MONGODB_DB).command({ ping: 1 }), 4000, "MongoDB ping");
    return {
      service: "MongoDB",
      ok: true,
      detail: `Connected to db "${env.MONGODB_DB}"`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      service: "MongoDB",
      ok: false,
      detail: msg,
      fixHinglish:
        "MongoDB connection fail hua. Local MongoDB chalu hai ya nahi check karo, ya Atlas ke liye password aur IP allow check karo (Guide Section 5.3).",
    };
  } finally {
    await client.close().catch(() => {});
  }
}

async function checkCloudinary(
  env: ReturnType<typeof parseEnv>
): Promise<CheckResult> {
  if (
    !env.CLOUDINARY_CLOUD_NAME ||
    !env.CLOUDINARY_API_KEY ||
    !env.CLOUDINARY_API_SECRET
  ) {
    return {
      service: "Cloudinary",
      ok: false,
      detail: "Cloudinary credentials missing",
      fixHinglish:
        ".env.local me CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY aur CLOUDINARY_API_SECRET daalo (Guide Section 5.4).",
    };
  }
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
    secure: true,
  });
  try {
    await withTimeout(cloudinary.api.ping(), 10_000, "Cloudinary ping");
    return {
      service: "Cloudinary",
      ok: true,
      detail: `Cloud "${env.CLOUDINARY_CLOUD_NAME}", Key=${maskSecret(env.CLOUDINARY_API_KEY)}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      service: "Cloudinary",
      ok: false,
      detail: msg,
      fixHinglish:
        "Cloudinary ping fail hua. Dashboard se Cloud Name, API Key aur API Secret dobara verify karo (Guide Section 5.4).",
    };
  }
}

async function checkGroq(env: ReturnType<typeof parseEnv>): Promise<CheckResult> {
  if (!env.GROQ_API_KEY) {
    return {
      service: "Groq Whisper",
      ok: false,
      detail: "GROQ_API_KEY missing",
      fixHinglish:
        ".env.local me GROQ_API_KEY daalo. https://console.groq.com se key banao (Guide Section 5.5).",
    };
  }
  try {
    const groq = new Groq({ apiKey: env.GROQ_API_KEY, timeout: 10_000, maxRetries: 1 });
    const models = await withTimeout(groq.models.list(), 10_000, "Groq models.list");
    const hasWhisper = models.data.some(
      (m) => m.id === env.GROQ_WHISPER_MODEL
    );
    return {
      service: "Groq Whisper",
      ok: true,
      detail: `Key=${maskSecret(env.GROQ_API_KEY)}, model=${env.GROQ_WHISPER_MODEL} (${hasWhisper ? "available" : "listed " + models.data.length + " models"})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      service: "Groq Whisper",
      ok: false,
      detail: msg,
      fixHinglish:
        "Groq API key invalid ya network issue hai. https://console.groq.com se nayi key check karo (Guide Section 5.5).",
    };
  }
}

async function checkGemini(
  env: ReturnType<typeof parseEnv>
): Promise<CheckResult> {
  if (!env.GEMINI_API_KEY) {
    return {
      service: "Gemini AI",
      ok: false,
      detail: "GEMINI_API_KEY missing",
      fixHinglish:
        ".env.local me GEMINI_API_KEY daalo. https://aistudio.google.com/apikey se key banao (Guide Section 5.6).",
    };
  }
  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  try {
    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const res = await withTimeout(
      ai.models.generateContent({
        model,
        contents: "Reply with just the word OK.",
      }),
      35_000,
      "Gemini generateContent"
    );
    const text = (res.text || "").trim().slice(0, 40);
    return {
      service: "Gemini AI",
      ok: true,
      detail: `Key=${maskSecret(env.GEMINI_API_KEY)}, model=${model}, reply="${text}"`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      service: "Gemini AI",
      ok: false,
      detail: msg,
      fixHinglish:
        "Gemini check fail hua. GEMINI_API_KEY aur GEMINI_MODEL verify karo (Guide Section 5.6).",
    };
  }
}

async function main() {
  console.log("\n=== ClipForge AI: Environment & Service Check ===\n");
  const env = parseEnv(process.env);
  const checks = [
    checkApp(env),
    checkMongo(env),
    checkCloudinary(env),
    checkGroq(env),
    checkGemini(env),
  ];

  let allOk = true;
  for (const promise of checks) {
    const r = await promise;
    const icon = r.ok ? "✓" : "✗";
    console.log(`${icon} ${r.service}: ${r.detail}`);
    if (!r.ok) {
      allOk = false;
      if (r.fixHinglish) {
        console.log(`  Fix (Hinglish): ${r.fixHinglish}`);
      }
    }
  }

  console.log("");
  if (allOk) {
    console.log("Sab services ready hain!");
  } else {
    console.log(
      "Kuch services abhi configure nahi hain. Upar diye gaye steps follow karke .env.local update karo."
    );
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Unexpected error during check-env:", err);
  process.exit(1);
});
