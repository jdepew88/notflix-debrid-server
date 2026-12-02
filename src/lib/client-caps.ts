import type { ClientCapabilities } from "./playback-orchestrator";

const CODEC = /^[a-z0-9_]{2,16}$/;

/** Validates client-reported playback capabilities (untrusted input from browsers and TV apps). */
export function sanitizeCaps(raw: unknown): ClientCapabilities {
  const r = (raw ?? {}) as Record<string, unknown>;
  const list = (v: unknown, fallback: string[]) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && CODEC.test(x)).slice(0, 16) : fallback;
  return {
    directVideo: list(r.directVideo, ["h264"]),
    directAudio: list(r.directAudio, ["aac", "mp3"]),
    mseVideo: list(r.mseVideo, ["h264"]),
    mseAudio: list(r.mseAudio, ["aac", "mp3"]),
    tenBit: list(r.tenBit, []),
    hdrDisplay: r.hdrDisplay === true,
    mse: r.mse !== false,
    nativeHls: r.nativeHls === true,
    maxHeight: typeof r.maxHeight === "number" && r.maxHeight > 0 ? Math.min(4320, r.maxHeight) : undefined,
  };
}
