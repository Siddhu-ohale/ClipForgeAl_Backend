import { MongoClient, type Collection, type Db } from "mongodb";
import { getEnv } from "./env";
import type {
  ClipDoc,
  JobDoc,
  ProjectDoc,
  PublishedVideoDoc,
  SettingsDoc,
  SourceVideoDoc,
  TranscriptDoc,
  YouTubeAccountDoc,
} from "@/types/db";

interface MongoCache {
  client?: MongoClient;
  clientPromise?: Promise<MongoClient>;
  indexesPromise?: Promise<void>;
  uri?: string;
}

const globalForMongo = globalThis as typeof globalThis & {
  __clipforgeMongo?: MongoCache;
};

function getCache(): MongoCache {
  if (!globalForMongo.__clipforgeMongo) {
    globalForMongo.__clipforgeMongo = {};
  }
  return globalForMongo.__clipforgeMongo;
}

export async function getMongoClient(): Promise<MongoClient> {
  const { MONGODB_URI } = getEnv();
  if (!MONGODB_URI) {
    throw new Error("MONGODB_URI is not configured in .env.local");
  }

  const cache = getCache();
  if (cache.clientPromise && cache.uri === MONGODB_URI) {
    return cache.clientPromise;
  }

  const client = new MongoClient(MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  });

  cache.uri = MONGODB_URI;
  cache.clientPromise = client.connect().then((connected) => {
    cache.client = connected;
    return connected;
  });

  try {
    return await cache.clientPromise;
  } catch (err) {
    cache.clientPromise = undefined;
    cache.client = undefined;
    throw err;
  }
}

export async function getDb(): Promise<Db> {
  const { MONGODB_DB } = getEnv();
  const client = await getMongoClient();
  return client.db(MONGODB_DB);
}

export async function ensureIndexes(db?: Db): Promise<void> {
  const cache = getCache();
  if (cache.indexesPromise) {
    return cache.indexesPromise;
  }

  const run = async () => {
    const database = db ?? (await getDb());
    await Promise.all([
      database.collection("projects").createIndexes([
        { key: { status: 1 } },
        { key: { createdAt: -1 } },
      ]),
      database.collection("sourceVideos").createIndexes([
        { key: { projectId: 1 } },
        { key: { "cloudinary.publicId": 1 } },
        { key: { createdAt: -1 } },
      ]),
      database.collection("transcripts").createIndexes([
        { key: { projectId: 1 }, unique: true },
        { key: { createdAt: -1 } },
      ]),
      database.collection("clips").createIndexes([
        { key: { projectId: 1 } },
        { key: { status: 1 } },
        { key: { createdAt: -1 } },
        { key: { "cloudinary.publicId": 1 } },
      ]),
      database.collection("jobs").createIndexes([
        { key: { projectId: 1 } },
        { key: { status: 1, createdAt: 1 } },
        { key: { createdAt: -1 } },
      ]),
      database.collection("settings").createIndexes([
        { key: { key: 1 }, unique: true },
      ]),
      database.collection("youtubeAccounts").createIndexes([
        { key: { key: 1 }, unique: true },
      ]),
      database.collection("publishedVideos").createIndexes([
        { key: { clipId: 1 } },
        { key: { youtubeVideoId: 1 } },
        { key: { createdAt: -1 } },
      ]),
    ]);
  };

  cache.indexesPromise = run().catch((err) => {
    cache.indexesPromise = undefined;
    throw err;
  });

  return cache.indexesPromise;
}

export interface Collections {
  projects: Collection<ProjectDoc>;
  sourceVideos: Collection<SourceVideoDoc>;
  transcripts: Collection<TranscriptDoc>;
  clips: Collection<ClipDoc>;
  jobs: Collection<JobDoc>;
  settings: Collection<SettingsDoc>;
  youtubeAccounts: Collection<YouTubeAccountDoc>;
  publishedVideos: Collection<PublishedVideoDoc>;
}

export async function getCollections(): Promise<Collections> {
  const db = await getDb();
  await ensureIndexes(db);
  return {
    projects: db.collection<ProjectDoc>("projects"),
    sourceVideos: db.collection<SourceVideoDoc>("sourceVideos"),
    transcripts: db.collection<TranscriptDoc>("transcripts"),
    clips: db.collection<ClipDoc>("clips"),
    jobs: db.collection<JobDoc>("jobs"),
    settings: db.collection<SettingsDoc>("settings"),
    youtubeAccounts: db.collection<YouTubeAccountDoc>("youtubeAccounts"),
    publishedVideos: db.collection<PublishedVideoDoc>("publishedVideos"),
  };
}

export async function pingMongo(): Promise<{
  ok: boolean;
  latencyMs: number;
  dbName: string;
  error?: string;
}> {
  const { MONGODB_DB } = getEnv();
  const t0 = Date.now();
  try {
    const db = await getDb();
    await db.command({ ping: 1 });
    await ensureIndexes(db);
    return {
      ok: true,
      latencyMs: Date.now() - t0,
      dbName: MONGODB_DB,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      dbName: MONGODB_DB,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function getOrCreateSettings(): Promise<SettingsDoc> {
  const { settings } = await getCollections();
  const env = getEnv();
  const existing = await settings.findOne({ key: "default" });
  if (existing) {
    return existing;
  }
  const now = new Date();
  const doc: SettingsDoc = {
    key: "default",
    defaultDuration: env.DEFAULT_CLIP_DURATION,
    maxAutoClips: env.MAX_AUTO_CLIPS,
    defaultLanguage: "auto",
    defaultCaptionTemplate: "bold-viral",
    createdAt: now,
    updatedAt: now,
  };
  await settings.updateOne(
    { key: "default" },
    { $setOnInsert: doc },
    { upsert: true }
  );
  return (await settings.findOne({ key: "default" })) ?? doc;
}

export async function closeMongo(): Promise<void> {
  const cache = getCache();
  if (cache.client) {
    await cache.client.close().catch(() => {});
  }
  cache.client = undefined;
  cache.clientPromise = undefined;
  cache.indexesPromise = undefined;
}
