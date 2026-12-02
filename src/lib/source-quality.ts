/**
 * Per-profile "Source quality" limits for Real-Debrid releases: a resolution ceiling and a per-file
 * size limit. Pure and shared by the server (automatic selection, /api/playback/sources) and the UI
 * (settings, source picker), so every client sees the same verdicts.
 *
 * Sizes are decimal (1 GB = 1,000,000,000 bytes), matching how the source picker displays bytes.
 * Facts come from three places, most reliable first:
 *   verified  – the media engine's ffprobe of the actual file (or the file it is about to play);
 *   addon     – a per-file size the release index reports separately (Stremio behaviorHints.videoSize);
 *   name      – the release name / listing text. Treated as a hint.
 * A season pack's listing size may be the whole pack, so it only counts as the episode's file size
 * when the listing names that episode's file.
 */
import type { StreamTraits } from "./source-ranking";

/**
 * The four "Playback quality" presets offered when a profile is created and when an administrator
 * assigns one. Strict decimal-byte "under" cutoffs: 1.9 GB = 1,900,000,000 bytes, and a file of
 * exactly that size is outside the limit.
 */
export type ProfileQualityPreset = "720p" | "1080p" | "4k" | "4k-unlimited";

/**
 * Values saved by earlier builds (the source-quality preview). They keep their behavior until an
 * administrator deliberately assigns one of the four presets; they are never silently remapped.
 * "current" (also what a profile with no saved value gets) means no extra limits.
 */
export type LegacySourceQualityPreset = "current" | "720p-2gb" | "1080p-3gb" | "4k-10gb" | "4k-20gb" | "4k-max-70gb";

export type SourceQualityPreset = ProfileQualityPreset | LegacySourceQualityPreset;

export interface SourceQualityLimits {
  preset: SourceQualityPreset;
  label: string;
  /** Highest allowed resolution class (720, 1080, 2160); null = no ceiling. */
  maxResolution: number | null;
  /** Per-file size limit in bytes; null = no limit. */
  maxFileBytes: number | null;
  /** "under" = strictly less than; "up to" = less than or equal. */
  sizeRule: "under" | "up-to" | null;
  /** True for the four presets that can be chosen today. */
  assignable: boolean;
}

const GB = 1_000_000_000;

export const SOURCE_QUALITY_PRESETS: readonly SourceQualityLimits[] = [
  { preset: "720p", label: "720p", maxResolution: 720, maxFileBytes: 1_900_000_000, sizeRule: "under", assignable: true },
  { preset: "1080p", label: "1080p", maxResolution: 1080, maxFileBytes: 4_900_000_000, sizeRule: "under", assignable: true },
  { preset: "4k", label: "4K", maxResolution: 2160, maxFileBytes: 7 * GB, sizeRule: "under", assignable: true },
  { preset: "4k-unlimited", label: "4K · No size limit", maxResolution: 2160, maxFileBytes: null, sizeRule: null, assignable: true },
  // Legacy values (kept working, not offered for new choices).
  { preset: "current", label: "No limits (older profile)", maxResolution: null, maxFileBytes: null, sizeRule: null, assignable: false },
  { preset: "720p-2gb", label: "720p · under 2 GB (older setting)", maxResolution: 720, maxFileBytes: 2 * GB, sizeRule: "under", assignable: false },
  { preset: "1080p-3gb", label: "1080p · under 3 GB (older setting)", maxResolution: 1080, maxFileBytes: 3 * GB, sizeRule: "under", assignable: false },
  { preset: "4k-10gb", label: "4K · under 10 GB (older setting)", maxResolution: 2160, maxFileBytes: 10 * GB, sizeRule: "under", assignable: false },
  { preset: "4k-20gb", label: "4K · under 20 GB (older setting)", maxResolution: 2160, maxFileBytes: 20 * GB, sizeRule: "under", assignable: false },
  { preset: "4k-max-70gb", label: "4K Max · up to 70 GB (older setting)", maxResolution: 2160, maxFileBytes: 70 * GB, sizeRule: "up-to", assignable: false },
];

/** The four presets, in menu order. */
export const PROFILE_QUALITY_PRESETS: readonly SourceQualityLimits[] = SOURCE_QUALITY_PRESETS.filter((p) => p.assignable);

/** One short line per preset, for menus. */
export const SOURCE_QUALITY_HELP: Record<SourceQualityPreset, string> = {
  "720p": "Up to 720p, under 1.9 GB per video. Smallest files.",
  "1080p": "Up to 1080p, under 4.9 GB per video.",
  "4k": "Up to 4K, under 7 GB per video.",
  "4k-unlimited": "Up to 4K, any file size. Needs a fast connection.",
  current: "No extra limits. Notflix picks videos exactly as it always has.",
  "720p-2gb": "Up to 720p, under 2 GB per video.",
  "1080p-3gb": "Up to 1080p, under 3 GB per video.",
  "4k-10gb": "Up to 4K, under 10 GB per video.",
  "4k-20gb": "Up to 4K, under 20 GB per video.",
  "4k-max-70gb": "Up to 4K, up to 70 GB per video.",
};

/** What a profile that has never saved a value gets: today's behavior, no extra limits. */
export const DEFAULT_SOURCE_QUALITY: SourceQualityPreset = "current";
/** What a newly created profile gets unless the creator picks another preset. */
export const DEFAULT_NEW_PROFILE_QUALITY: ProfileQualityPreset = "720p";

export function isSourceQualityPreset(v: unknown): v is SourceQualityPreset {
  return SOURCE_QUALITY_PRESETS.some((p) => p.preset === v);
}

/** One of the four presets that can be chosen at creation or assigned by an administrator. */
export function isProfileQualityPreset(v: unknown): v is ProfileQualityPreset {
  return PROFILE_QUALITY_PRESETS.some((p) => p.preset === v);
}

export function sourceQualityLimits(preset: SourceQualityPreset | undefined | null): SourceQualityLimits {
  return SOURCE_QUALITY_PRESETS.find((p) => p.preset === preset) ?? SOURCE_QUALITY_PRESETS.find((p) => p.preset === DEFAULT_SOURCE_QUALITY)!;
}

export function hasLimits(limits: SourceQualityLimits): boolean {
  return limits.maxResolution != null || limits.maxFileBytes != null;
}

/**
 * The one sentence viewers see about their limit ("Auto picks up to 720p."). Sizes stay out of it:
 * viewers pick by resolution, and the picker explains a size reason where one applies.
 */
export function autoPickSummary(limits: SourceQualityLimits): string {
  if (!hasLimits(limits)) return "Auto picks the best video available.";
  return `Auto picks up to ${resolutionLabel(limits.maxResolution) ?? "any resolution"}.`;
}

// --- Facts ----------------------------------------------------------------------------------------

export type FactSource = "verified" | "addon" | "name";

export interface SourceFacts {
  /** Resolution class: 480, 720, 1080, 1440 or 2160. */
  resolution: number | null;
  resolutionFrom: FactSource | null;
  /** Size of the playable video file (the selected episode for a season pack). */
  fileBytes: number | null;
  fileBytesFrom: FactSource | null;
  /** The release is a season/series pack. */
  pack: boolean;
  /** Listed size that belongs to the whole pack, not the episode (shown, never used for limits). */
  packBytes: number | null;
}

/** Resolution class of a real picture size. Width matters: 1920×800 scope films are 1080p. */
export function resolutionClass(width: number | null | undefined, height: number | null | undefined): number | null {
  const w = width ?? 0;
  const h = height ?? 0;
  if (w <= 0 && h <= 0) return null;
  if (w >= 3200 || h >= 1800) return 2160;
  if (w >= 2200 || h >= 1300) return 1440;
  if (w >= 1600 || h >= 900) return 1080;
  if (w >= 1100 || h >= 650) return 720;
  return 480;
}

/**
 * "💾 2.35 GB" in a release listing → bytes. Release indexes print binary sizes labelled "GB"/"MB":
 * Torrentio's "2.33 GB" was measured by the engine as 2,501,234,897 bytes (2.33 × 2³⁰). So listing
 * units are read as binary and compared with the decimal limits, so "1.9 GB" (2.04 GB) is not under 2 GB.
 * The last size in the text wins.
 */
export function parseSizeBytes(text: string): number | null {
  const re = /(\d+(?:[.,]\d+)?)\s*(tib|gib|mib|kib|tb|gb|mb|kb)\b/gi;
  let last: RegExpExecArray | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) last = m;
  if (!last) return null;
  const n = parseFloat(last[1].replace(",", "."));
  const unit = last[2].toLowerCase().replace("i", "");
  const mult: Record<string, number> = { tb: 2 ** 40, gb: 2 ** 30, mb: 2 ** 20, kb: 2 ** 10 };
  return Number.isFinite(n) ? Math.round(n * mult[unit]) : null;
}

const VIDEO_FILE = /\.(mkv|mp4|m4v|avi|webm|ts|m2ts|mov|wmv)$/i;

const EPISODE_RE = /\bS(\d{1,2})[\s._-]*E(\d{1,3})\b|\b(\d{1,2})x(\d{2,3})\b/gi;

/** True when the release text looks like a pack (season, multi-season or complete series). */
export function looksLikePack(firstLine: string, season?: number, episode?: number): boolean {
  const t = firstLine;
  if (/\b(complete|collection|season[\s._-]?\d+|seasons|S\d{1,2}[\s._-]?-[\s._-]?S?\d{1,2}|integrale)\b/i.test(t)) return true;
  const eps = [...t.matchAll(EPISODE_RE)];
  if (eps.length === 0) return /\bS\d{1,2}\b/i.test(t) && season != null && episode != null;
  // Multi-episode ranges (S01E01-E06) are packs too.
  return /\bS\d{1,2}E\d{1,3}[\s._-]?-?[\s._-]?E\d{1,3}\b/i.test(t);
}

/** True when some line of the listing names the requested episode's own file. */
export function namesEpisode(text: string, season: number, episode: number): boolean {
  for (const m of text.matchAll(EPISODE_RE)) {
    const s = parseInt(m[1] ?? m[3], 10);
    const e = parseInt(m[2] ?? m[4], 10);
    if (s === season && e === episode) return true;
  }
  return false;
}

export interface FactInput {
  /** The listing's title (Torrentio: torrent name, then the file name, then "👤 … 💾 size …"). */
  title: string;
  traits: Pick<StreamTraits, "resolution">;
  /** Per-file size an addon reported separately (behaviorHints.videoSize). */
  addonFileBytes?: number | null;
  /** The file the listing plays (behaviorHints.filename): its size is that file's, even in a pack. */
  fileName?: string | null;
  /** Verified by the engine (probe or the session that is about to play). */
  verified?: { fileSize: number | null; video: { width: number; height: number } | null } | null;
  season?: number;
  episode?: number;
}

export function sourceFacts(input: FactInput): SourceFacts {
  const { title, traits, verified, season, episode } = input;
  const lines = title.split("\n").map((l) => l.trim()).filter(Boolean);
  const releaseLine = lines[0] ?? "";
  const series = season != null && episode != null;
  const pack = series && looksLikePack(releaseLine, season, episode);
  const listed = parseSizeBytes(title);

  let resolution: number | null = null;
  let resolutionFrom: FactSource | null = null;
  const vr = verified?.video ? resolutionClass(verified.video.width, verified.video.height) : null;
  if (vr != null) { resolution = vr; resolutionFrom = "verified"; }
  else if (traits.resolution != null) { resolution = traits.resolution; resolutionFrom = "name"; }

  let fileBytes: number | null = null;
  let fileBytesFrom: FactSource | null = null;
  let packBytes: number | null = null;
  if (verified?.fileSize != null && verified.fileSize > 0) {
    fileBytes = verified.fileSize; fileBytesFrom = "verified";
  } else if (input.addonFileBytes != null && input.addonFileBytes > 0) {
    fileBytes = input.addonFileBytes; fileBytesFrom = "addon";
  } else if (listed != null) {
    // A pack listing that names the file it plays (a path line such as "Season 1/…S01E03….mkv" or
    // "Ep 03 - ….mkv", or behaviorHints.filename) reports that file's size; Torrentio does this, and
    // the engine's measurements match it. Without a file, the size may be the whole pack.
    const namesFile = Boolean(input.fileName) || lines.slice(1).some((l) => VIDEO_FILE.test(l)) || namesEpisode(lines.slice(1).join("\n"), season!, episode!);
    if (!pack || namesFile) { fileBytes = listed; fileBytesFrom = "name"; }
    else packBytes = listed;
  }
  return { resolution, resolutionFrom, fileBytes, fileBytesFrom, pack, packBytes };
}

// --- Verdicts -------------------------------------------------------------------------------------

export type LimitStatus = "within" | "outside" | "unknown";

export interface LimitVerdict {
  status: LimitStatus;
  /** Short, plain reasons ("4K is above 1080p", "3.4 GB is over 3 GB", "Size unknown"). */
  reasons: string[];
  /** Which facts are missing (verification can fill them). */
  missing: Array<"resolution" | "size">;
}

/**
 * Decimal GB, truncated to two decimals (integer math, so no float rounding): a 1.997 GB file reads
 * "1.99 GB", never "2 GB", next to an "under 2 GB" limit.
 */
export function formatBytes(bytes: number | null | undefined): string | null {
  if (bytes == null) return null;
  if (bytes >= GB) return `${Math.floor(bytes / 1e7) / 100} GB`;
  return `${Math.floor(bytes / 1e6)} MB`;
}

/** Like formatBytes, with enough decimals that the value never reads the same as `limit` unless equal. */
function formatAgainst(bytes: number, limit: number): string {
  const plain = formatBytes(bytes)!;
  if (bytes === limit || plain !== formatBytes(limit)) return plain;
  for (let d = 3; d <= 9; d++) {
    const s = `${Math.floor(bytes / 10 ** (9 - d)) / 10 ** d} GB`;
    if (s !== plain) return s;
  }
  return plain;
}

export function resolutionLabel(res: number | null | undefined): string | null {
  if (res == null) return null;
  return res >= 2160 ? "4K" : `${res}p`;
}

export function evaluateLimits(facts: SourceFacts, limits: SourceQualityLimits): LimitVerdict {
  if (!hasLimits(limits)) return { status: "within", reasons: [], missing: [] };
  const reasons: string[] = [];
  const missing: LimitVerdict["missing"] = [];
  let outside = false;

  if (limits.maxResolution != null) {
    if (facts.resolution == null) {
      missing.push("resolution");
      reasons.push("Resolution unknown");
    } else if (facts.resolution > limits.maxResolution) {
      outside = true;
      reasons.push(`${resolutionLabel(facts.resolution)} is above ${resolutionLabel(limits.maxResolution)}`);
    }
  }
  if (limits.maxFileBytes != null) {
    const max = limits.maxFileBytes;
    if (facts.fileBytes == null) {
      missing.push("size");
      reasons.push(facts.pack ? "Episode file size unknown (season pack)" : "File size unknown");
    } else if (limits.sizeRule === "up-to" ? facts.fileBytes > max : facts.fileBytes >= max) {
      outside = true;
      reasons.push(`${formatAgainst(facts.fileBytes, max)} is ${limits.sizeRule === "up-to" ? "over" : "not under"} ${formatBytes(max)}`);
    }
  }
  if (outside) return { status: "outside", reasons: reasons.filter((r) => !/unknown/i.test(r)), missing };
  if (missing.length) return { status: "unknown", reasons, missing };
  return { status: "within", reasons: [], missing };
}

// --- Labels ---------------------------------------------------------------------------------------

export type SourceType = "cam" | "ts" | "tc" | "scr" | "hdtv" | "dvdrip" | "web" | "web-dl" | "webrip" | "bdrip" | "remux";

export const SOURCE_TYPE_INFO: Record<SourceType, { label: string; help: string }> = {
  cam: { label: "CAM", help: "Camera recording from a theater. Lowest quality." },
  ts: { label: "Telesync (TS)", help: "Theater camera video, usually with separately sourced audio." },
  tc: { label: "Telecine (TC)", help: "Copied from a film print. Better than CAM, still low quality." },
  scr: { label: "Screener", help: "Early preview copy, often watermarked." },
  hdtv: { label: "HDTV", help: "Recorded from a TV broadcast." },
  dvdrip: { label: "DVDRip", help: "Encoded from a DVD. Standard definition." },
  web: { label: "WEB", help: "From a streaming service; the name doesn't say whether it was re-encoded." },
  "web-dl": { label: "WEB-DL", help: "Sourced from a streaming service, typically without an additional encode." },
  webrip: { label: "WEBRip", help: "Web-sourced capture or re-encode. Quality varies." },
  bdrip: { label: "BDRip", help: "Blu-ray Disc Rip: video encoded from a Blu-ray Disc. Usually smaller than a REMUX." },
  remux: {
    label: "REMUX",
    help: "Original Blu-ray video and selected audio tracks copied into a new container without re-encoding. Often large. Playback compatibility depends on the actual tracks and the device.",
  },
};

/** Release type from the name (a hint: names can be wrong). Reuses the ranking parser's patterns. */
export function parseSourceType(text: string): SourceType | null {
  const t = text.toLowerCase();
  if (/\b(bd|uhd)?remux\b/.test(t)) return "remux";
  if (/\b(cam|camrip|hdcam)\b/.test(t)) return "cam";
  // A ".ts" file extension is not a Telesync tag.
  if (/\b(telesync|hdts|hd-ts|ts)\b/.test(t.replace(/\.ts(?=\s|$)/gm, ""))) return "ts";
  if (/\b(telecine|tc)\b/.test(t)) return "tc";
  if (/\b(screener|scr|dvdscr)\b/.test(t)) return "scr";
  if (/\bweb-?dl\b|\bwebdl\b/.test(t)) return "web-dl";
  if (/\bweb-?rip\b/.test(t)) return "webrip";
  if (/\b(bdrip|brrip|blu-?ray)\b/.test(t)) return "bdrip";
  if (/\b(hdtv|hdtvrip|pdtv)\b/.test(t)) return "hdtv";
  if (/\bdvd-?rip\b|\bdvd\b/.test(t)) return "dvdrip";
  if (/\bweb\b/.test(t)) return "web";
  return null;
}

/** Playback mode names shown to viewers, separate from the release type. */
export const PLAYBACK_MODE_INFO: Record<string, { label: string; help: string }> = {
  DirectPlay: { label: "Direct Play", help: "Your device plays the file as-is. No server work." },
  Remux: { label: "Repackage", help: "Video and audio are copied into a stream your device accepts. Light server work, no quality loss." },
  AudioTranscode: { label: "Audio Conversion", help: "Video is copied; only the audio is converted. Light server work." },
  VideoTranscode: { label: "Video Transcode", help: "The server converts the video (GPU when available). Heaviest work." },
};
