import type { ObjectId } from "mongodb";

export type ProjectMode = "fixed" | "auto";
export type ProjectStatus =
  | "draft"
  | "queued"
  | "processing"
  | "completed"
  | "failed"
  | "cancelled";

export type CaptionTemplate =
  | "bold-viral"
  | "minimal-white"
  | "gaming"
  | "podcast"
  | "cinematic";

export type ClipCategory =
  | "Funny"
  | "Educational"
  | "Motivational"
  | "Emotional"
  | "Gaming"
  | "Podcast"
  | "Interview"
  | "Storytelling"
  | "Interesting Facts"
  | "Reactions"
  | "News and Commentary"
  | "Other";

export type JobStatus =
  | "queued"
  | "uploading"
  | "processing"
  | "transcribing"
  | "analyzing"
  | "generating"
  | "rendering"
  | "uploading_results"
  | "completed"
  | "failed"
  | "cancelled";

export interface CloudinaryAssetMeta {
  publicId: string;
  assetId?: string;
  secureUrl: string;
  bytes: number;
  format: string;
  duration: number;
  width: number;
  height: number;
}

export type VideoLayoutMode =
  | "smart-portrait"
  | "clean-fit"
  | "crop-fill"
  | "blur-fit";

export interface CustomThumbnailMeta {
  publicId: string;
  secureUrl: string;
  bytes: number;
  width?: number;
  height?: number;
}

export interface ProjectDoc {
  _id?: ObjectId;
  title: string;
  status: ProjectStatus;
  mode: ProjectMode;
  requestedCount: number;
  maxClips: number;
  clipDuration: number;
  language: string;
  captionTemplate: CaptionTemplate;
  layoutMode?: VideoLayoutMode;
  customThumbnail?: CustomThumbnailMeta;
  sourceVideoId?: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface SourceVideoDoc {
  _id?: ObjectId;
  projectId: ObjectId;
  storageMode?: "cloudinary" | "temp";
  tempUploadId?: string;
  localTempPath?: string;
  tempCleanedAt?: Date;
  cloudinary: CloudinaryAssetMeta;
  originalFilename: string;
  youtubeMeta?: {
    title: string;
    thumbnail: string;
    url: string;
  };
  permissionConfirmed: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  id: number;
  start: number;
  end: number;
  text: string;
}

export interface TranscriptDoc {
  _id?: ObjectId;
  projectId: ObjectId;
  language: string;
  segments: TranscriptSegment[];
  words: TranscriptWord[];
  fullText: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ClipDoc {
  _id?: ObjectId;
  projectId: ObjectId;
  start: number;
  end: number;
  duration: number;
  title: string;
  description: string;
  hashtags: string[];
  category: ClipCategory;
  hook: string;
  reason: string;
  score: number;
  status: "pending" | "rendering" | "ready" | "failed";
  cloudinary?: CloudinaryAssetMeta;
  thumbnailUrl?: string;
  captionTemplate: CaptionTemplate;
  editedByUser: boolean;
  safeAreaWarning?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface JobDoc {
  _id?: ObjectId;
  projectId: ObjectId;
  type: "process_project" | "rerender_clip";
  status: JobStatus;
  progress: number;
  step: string;
  attempts: number;
  error?: string;
  lockedBy?: string;
  lockedAt?: Date;
  heartbeatAt?: Date;
  cancelRequested: boolean;
  clipId?: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface SettingsDoc {
  _id?: ObjectId;
  key: "default";
  defaultDuration: number;
  maxAutoClips: number;
  defaultLanguage: string;
  defaultCaptionTemplate: CaptionTemplate;
  createdAt: Date;
  updatedAt: Date;
}

export type YouTubePrivacyStatus = "private" | "unlisted" | "public";

export interface YouTubeAccountDoc {
  _id?: ObjectId;
  key: "default";
  channelId: string;
  channelTitle: string;
  channelThumbnail?: string;
  encryptedRefreshToken: string;
  scope: string;
  connectedAt: Date;
  updatedAt: Date;
}

export interface PublishedVideoDoc {
  _id?: ObjectId;
  clipId: ObjectId;
  projectId: ObjectId;
  channelId: string;
  channelTitle: string;
  youtubeVideoId: string;
  watchUrl: string;
  studioUrl: string;
  title: string;
  description: string;
  hashtags: string[];
  privacy: YouTubePrivacyStatus;
  publishAt?: Date;
  statusText: string;
  uploadStatus: string;
  privacyStatus: YouTubePrivacyStatus;
  approvedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
