import type {
  ClipDoc,
  JobDoc,
  ProjectDoc,
  PublishedVideoDoc,
  SourceVideoDoc,
  TranscriptDoc,
  YouTubeAccountDoc,
  YouTubePrivacyStatus,
} from "@/types/db";

export interface SerializedProject {
  id: string;
  title: string;
  status: ProjectDoc["status"];
  mode: ProjectDoc["mode"];
  requestedCount: number;
  maxClips: number;
  clipDuration: number;
  language: string;
  captionTemplate: ProjectDoc["captionTemplate"];
  layoutMode?: ProjectDoc["layoutMode"];
  customThumbnail?: ProjectDoc["customThumbnail"];
  sourceVideoId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedSourceVideo {
  id: string;
  projectId: string;
  storageMode?: "cloudinary" | "temp";
  tempUploadId?: string;
  tempCleanedAt?: string;
  originalFilename: string;
  cloudinary: SourceVideoDoc["cloudinary"];
  youtubeMeta?: SourceVideoDoc["youtubeMeta"];
  permissionConfirmed: boolean;
  createdAt: string;
}

export interface SerializedJob {
  id: string;
  projectId: string;
  type: JobDoc["type"];
  status: JobDoc["status"];
  progress: number;
  step: string;
  attempts: number;
  error?: string;
  cancelRequested: boolean;
  clipId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedClip {
  id: string;
  projectId: string;
  start: number;
  end: number;
  duration: number;
  title: string;
  description: string;
  hashtags: string[];
  category: ClipDoc["category"];
  hook: string;
  reason: string;
  score: number;
  status: ClipDoc["status"];
  cloudinary?: ClipDoc["cloudinary"];
  thumbnailUrl?: string;
  captionTemplate: ClipDoc["captionTemplate"];
  editedByUser: boolean;
  safeAreaWarning?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedTranscript {
  projectId: string;
  language: string;
  segments: TranscriptDoc["segments"];
  words: TranscriptDoc["words"];
  fullText: string;
  updatedAt: string;
}

export interface SerializedYouTubeAccount {
  connected: boolean;
  configured: boolean;
  channelId?: string;
  channelTitle?: string;
  channelThumbnail?: string;
  connectedAt?: string;
  testingModeNotice: string;
}

export interface SerializedPublishedVideo {
  id: string;
  clipId: string;
  projectId: string;
  channelId: string;
  channelTitle: string;
  youtubeVideoId: string;
  watchUrl: string;
  studioUrl: string;
  title: string;
  description: string;
  hashtags: string[];
  privacy: YouTubePrivacyStatus;
  publishAt?: string;
  statusText: string;
  uploadStatus: string;
  privacyStatus: YouTubePrivacyStatus;
  approvedAt: string;
  createdAt: string;
}

export function serializeProject(p: ProjectDoc): SerializedProject {
  return {
    id: p._id!.toString(),
    title: p.title,
    status: p.status,
    mode: p.mode,
    requestedCount: p.requestedCount,
    maxClips: p.maxClips,
    clipDuration: p.clipDuration,
    language: p.language,
    captionTemplate: p.captionTemplate,
    ...(p.layoutMode ? { layoutMode: p.layoutMode } : {}),
    ...(p.customThumbnail ? { customThumbnail: p.customThumbnail } : {}),
    ...(p.sourceVideoId ? { sourceVideoId: p.sourceVideoId.toString() } : {}),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export function serializeSourceVideo(s: SourceVideoDoc): SerializedSourceVideo {
  return {
    id: s._id!.toString(),
    projectId: s.projectId.toString(),
    ...(s.storageMode ? { storageMode: s.storageMode } : {}),
    ...(s.tempUploadId ? { tempUploadId: s.tempUploadId } : {}),
    ...(s.tempCleanedAt ? { tempCleanedAt: s.tempCleanedAt.toISOString() } : {}),
    originalFilename: s.originalFilename,
    cloudinary: s.cloudinary,
    ...(s.youtubeMeta ? { youtubeMeta: s.youtubeMeta } : {}),
    permissionConfirmed: s.permissionConfirmed,
    createdAt: s.createdAt.toISOString(),
  };
}

export function serializeJob(j: JobDoc): SerializedJob {
  return {
    id: j._id!.toString(),
    projectId: j.projectId.toString(),
    type: j.type,
    status: j.status,
    progress: j.progress,
    step: j.step,
    attempts: j.attempts,
    ...(j.error ? { error: j.error } : {}),
    cancelRequested: j.cancelRequested,
    ...(j.clipId ? { clipId: j.clipId.toString() } : {}),
    createdAt: j.createdAt.toISOString(),
    updatedAt: j.updatedAt.toISOString(),
  };
}

export function serializeClip(c: ClipDoc): SerializedClip {
  return {
    id: c._id!.toString(),
    projectId: c.projectId.toString(),
    start: c.start,
    end: c.end,
    duration: c.duration,
    title: c.title,
    description: c.description,
    hashtags: c.hashtags,
    category: c.category,
    hook: c.hook,
    reason: c.reason,
    score: c.score,
    status: c.status,
    ...(c.cloudinary ? { cloudinary: c.cloudinary } : {}),
    ...(c.thumbnailUrl ? { thumbnailUrl: c.thumbnailUrl } : {}),
    captionTemplate: c.captionTemplate,
    editedByUser: c.editedByUser,
    ...(c.safeAreaWarning ? { safeAreaWarning: c.safeAreaWarning } : {}),
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

export function serializeTranscript(t: TranscriptDoc): SerializedTranscript {
  return {
    projectId: t.projectId.toString(),
    language: t.language,
    segments: t.segments,
    words: t.words,
    fullText: t.fullText,
    updatedAt: t.updatedAt.toISOString(),
  };
}

export function serializePublishedVideo(
  doc: PublishedVideoDoc
): SerializedPublishedVideo {
  return {
    id: doc._id!.toString(),
    clipId: doc.clipId.toString(),
    projectId: doc.projectId.toString(),
    channelId: doc.channelId,
    channelTitle: doc.channelTitle,
    youtubeVideoId: doc.youtubeVideoId,
    watchUrl: doc.watchUrl,
    studioUrl: doc.studioUrl,
    title: doc.title,
    description: doc.description,
    hashtags: doc.hashtags,
    privacy: doc.privacy,
    ...(doc.publishAt ? { publishAt: doc.publishAt.toISOString() } : {}),
    statusText: doc.statusText,
    uploadStatus: doc.uploadStatus,
    privacyStatus: doc.privacyStatus,
    approvedAt: doc.approvedAt.toISOString(),
    createdAt: doc.createdAt.toISOString(),
  };
}

export function serializeYouTubeAccount(
  account: YouTubeAccountDoc | null,
  configured: boolean,
  testingModeNotice: string
): SerializedYouTubeAccount {
  if (!account) {
    return {
      connected: false,
      configured,
      testingModeNotice,
    };
  }
  return {
    connected: true,
    configured,
    channelId: account.channelId,
    channelTitle: account.channelTitle,
    ...(account.channelThumbnail
      ? { channelThumbnail: account.channelThumbnail }
      : {}),
    connectedAt: account.connectedAt.toISOString(),
    testingModeNotice,
  };
}
