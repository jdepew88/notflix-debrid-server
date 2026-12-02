"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, HelpCircle, Loader2, Search, X, Zap } from "lucide-react";
import { cn } from "@/lib/cn";
import { languageName, type ClientCapabilities } from "@/lib/playback-client";
import {
  PLAYBACK_MODE_INFO,
  SOURCE_TYPE_INFO,
  formatBytes,
  resolutionClass,
  resolutionLabel,
  type LimitVerdict,
  type SourceFacts,
  type SourceType,
} from "@/lib/source-quality";

/** Mirrors SourceCandidate in src/lib/source-candidates.ts (what /api/playback/sources returns). */
export interface SourceCandidateView {
  index: number;
  label: string;
  detail: string;
  quality?: string;
  cached: boolean;
  hash: string;
  traits: {
    resolution: number | null;
    sizeGb: number | null;
    videoCodec: string | null;
    hdr: boolean;
    dolbyVision: boolean;
    remux: boolean;
    sourceType?: SourceType | null;
    audio: string | null;
    container: string | null;
  };
  hints: { codes: string[]; multi: boolean; likelyNonEnglishOnly: boolean };
  verified: {
    container: string;
    fileSize: number | null;
    video: { codec: string; width: number; height: number; bitDepth: number; frameRate: number | null; dynamicRange: string } | null;
    audio: Array<{ codec: string; channels: number; languageCode: string | null; title: string | null }>;
    audioLanguages: string[];
    subtitleLanguages: string[];
    untaggedAudioTracks: number;
  } | null;
  verifyError?: string;
  /** Absent from servers that predate Source quality (then everything counts as within). */
  facts?: SourceFacts;
  limit?: LimitVerdict;
  prediction?: { mode: string; modeLabel: string; reasons: string[] } | null;
}

interface SourceQualityView {
  preset: string;
  label: string;
  /** "Auto picks up to 720p." (servers before the four presets omit it). */
  summary?: string;
  maxResolution?: number | null;
  active: boolean;
}

export interface SourceSelectorProps {
  title: string;
  /** Query used to list and verify releases (tmdbId/type/season/episode/title…). */
  query: Record<string, string | number | undefined>;
  profileId?: string | null;
  client: ClientCapabilities;
  currentHash?: string | null;
  /** Engine mode of the release that is playing now (known, not predicted). */
  currentMode?: string | null;
  /** Local self-test samples instead of Real-Debrid releases (tests). */
  sample?: boolean;
  onSelect: (candidate: SourceCandidateView) => Promise<boolean>;
  onClose: () => void;
}

const codecName = (c: string | null | undefined) =>
  ({ h264: "H.264", hevc: "HEVC", h265: "HEVC", av1: "AV1", vp9: "VP9", aac: "AAC", ac3: "AC-3", eac3: "E-AC-3", dts: "DTS", truehd: "TrueHD", atmos: "Atmos", opus: "Opus", flac: "FLAC", mp3: "MP3", pcm_s24le: "PCM", pcm_s16le: "PCM" } as Record<string, string>)[(c ?? "").toLowerCase()] ?? (c ?? "").toUpperCase();
const channels = (n: number) => (n >= 8 ? "7.1" : n >= 6 ? "5.1" : n === 1 ? "Mono" : "2.0");

const chip = "rounded px-1.5 py-0.5";
const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#141414]";
const LOW_QUALITY: Array<SourceType | null | undefined> = ["cam", "ts", "tc", "scr"];

/** Resolution shown for a row: verified picture size first, else the server's facts, else the name. */
function rowResolution(c: SourceCandidateView): { text: string; verified: boolean } | null {
  const v = c.verified?.video ? resolutionClass(c.verified.video.width, c.verified.video.height) : null;
  if (v != null) return { text: resolutionLabel(v)!, verified: true };
  const r = c.facts?.resolution ?? c.traits.resolution;
  if (r != null) return { text: resolutionLabel(r)!, verified: false };
  return c.quality ? { text: c.quality, verified: false } : null;
}

function rowSize(c: SourceCandidateView): { text: string; verified: boolean; note?: string } | null {
  if (c.verified?.fileSize != null) return { text: formatBytes(c.verified.fileSize)!, verified: true, note: c.facts?.pack ? "episode file" : undefined };
  if (c.facts?.fileBytes != null) return { text: formatBytes(c.facts.fileBytes)!, verified: false, note: c.facts.pack ? "episode file" : undefined };
  if (c.facts?.packBytes != null) return { text: formatBytes(c.facts.packBytes)!, verified: false, note: "whole pack" };
  if (!c.facts && c.traits.sizeGb != null) return { text: `${c.traits.sizeGb.toFixed(1)} GB`, verified: false };
  return null;
}

function videoSummary(c: SourceCandidateView): string | null {
  const v = c.verified?.video;
  if (v) {
    const hdr = v.dynamicRange && v.dynamicRange !== "SDR" ? v.dynamicRange : null;
    return [codecName(v.codec) + (v.bitDepth > 8 ? ` ${v.bitDepth}-bit` : ""), hdr].filter(Boolean).join(" · ");
  }
  const t = c.traits;
  return [t.videoCodec && t.videoCodec !== "other" ? codecName(t.videoCodec) : null, t.dolbyVision ? "Dolby Vision" : null, t.hdr ? "HDR" : null].filter(Boolean).join(" · ") || null;
}

export function SourceSelector({ title, query, profileId, client, currentHash, currentMode, sample, onSelect, onClose }: SourceSelectorProps) {
  const [candidates, setCandidates] = useState<SourceCandidateView[]>([]);
  const [preferred, setPreferred] = useState<string[]>([]);
  const [quality, setQuality] = useState<SourceQualityView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState<Set<number>>(new Set());
  const [switching, setSwitching] = useState<number | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  /** "Show all options" applies to this picker only: closing it unmounts the picker, which resets this. */
  const [showAll, setShowAll] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const queryKey = JSON.stringify(query);
  const mountedRef = useRef(true);

  useEffect(() => () => { mountedRef.current = false; }, []);

  // Remote/keyboard: Back/Escape closes the picker.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "GoBack" || e.key === "BrowserBack") { e.preventDefault(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const params = useMemo(() => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") p.set(k, String(v));
    if (profileId) p.set("profileId", profileId);
    if (client.mseVideo.includes("hevc")) p.set("hevc", "1");
    // Every release with its verdict; the picker shows only those within the limits unless "Show all".
    p.set("scope", "all");
    p.set("caps", JSON.stringify(client));
    if (sample) p.set("sample", "1");
    return p;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, profileId, sample]);

  const verify = useCallback(
    async (index: number) => {
      setVerifying((s) => new Set(s).add(index));
      try {
        const res = await fetch("/api/playback/sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...query, streamIndex: index, profileId, client, sample: sample || undefined }),
        });
        const data = await res.json();
        if (!mountedRef.current) return;
        setCandidates((prev) =>
          prev.map((c) =>
            c.index === index
              ? {
                  ...c,
                  verified: data.verified ?? c.verified,
                  verifyError: data.verifyError ?? (data.verified ? undefined : c.verifyError),
                  facts: data.facts ?? c.facts,
                  limit: data.limit ?? c.limit,
                  prediction: data.prediction ?? c.prediction,
                }
              : c
          )
        );
      } catch {
        if (mountedRef.current) setCandidates((prev) => prev.map((c) => (c.index === index ? { ...c, verifyError: "Could not check this release" } : c)));
      } finally {
        if (mountedRef.current) setVerifying((s) => { const n = new Set(s); n.delete(index); return n; });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryKey, profileId, sample]
  );

  // A new query shows the loading state before the fetch effect runs (derived-state pattern).
  const [activeParams, setActiveParams] = useState(params);
  if (activeParams !== params) {
    setActiveParams(params);
    setLoading(true);
    setError(null);
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch(`/api/playback/sources?${params}`).catch(() => null);
      if (cancelled) return;
      if (!res) { setError("Could not reach the server."); setLoading(false); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || `Could not load sources (${res.status}).`); setLoading(false); return; }
      const list = (data.candidates ?? []) as SourceCandidateView[];
      setCandidates(list);
      setPreferred(data.preferred ?? []);
      setQuality(data.sourceQuality ?? null);
      setLoading(false);
      // Staged verification, two at a time: the first few cached releases within the limits that are
      // not checked yet (playback mode, languages), then unknowns that checking may bring within.
      const within = list.filter((c) => (c.limit?.status ?? "within") === "within" && c.cached && (!c.verified || !c.prediction)).slice(0, 4);
      const unknown = list.filter((c) => c.limit?.status === "unknown" && c.cached && !c.verified).slice(0, 3);
      const todo = [...within, ...unknown].map((c) => c.index);
      for (let i = 0; i < todo.length; i += 2) {
        if (cancelled) return;
        await Promise.all(todo.slice(i, i + 2).map((idx) => verify(idx)));
      }
    })();
    return () => { cancelled = true; };
  }, [params, verify]);

  const choose = async (c: SourceCandidateView) => {
    setSwitching(c.index);
    setSwitchError(null);
    const ok = await onSelect(c);
    if (!mountedRef.current) return;
    setSwitching(null);
    if (!ok) setSwitchError(`Couldn't start "${c.label}".${currentHash ? " You're still watching the current source." : ""}`);
  };

  const sorted = useMemo(() => {
    const wants = new Set(preferred);
    const rank = (c: SourceCandidateView) => {
      if (c.verified) return c.verified.audioLanguages.some((l) => wants.has(l)) ? 0 : c.verified.audioLanguages.length === 0 ? 2 : 3;
      return c.hints.likelyNonEnglishOnly && !c.hints.codes.some((l) => wants.has(l)) ? 4 : 1;
    };
    const limitRank = (c: SourceCandidateView) => ({ within: 0, unknown: 1, outside: 2 })[c.limit?.status ?? "within"];
    return [...candidates].sort((a, b) => limitRank(a) - limitRank(b) || rank(a) - rank(b) || (Number(b.cached) - Number(a.cached)) || a.index - b.index);
  }, [candidates, preferred]);

  const limitsActive = Boolean(quality?.active);
  const isCurrent = (c: SourceCandidateView) => currentHash != null && c.hash === currentHash;
  const inLimits = (c: SourceCandidateView) => !limitsActive || (c.limit?.status ?? "within") === "within";
  const visible = showAll ? sorted : sorted.filter((c) => inLimits(c) || isCurrent(c));
  const hiddenOutside = limitsActive ? candidates.filter((c) => c.limit?.status === "outside").length : 0;
  const hiddenUnknown = limitsActive ? candidates.filter((c) => c.limit?.status === "unknown").length : 0;
  const hidden = hiddenOutside + hiddenUnknown;
  const noneWithin = limitsActive && !loading && candidates.length > 0 && !candidates.some(inLimits);
  const usedTypes = [...new Set(candidates.map((c) => c.traits.sourceType).filter((t): t is SourceType => Boolean(t)))];

  return (
    <div className="absolute inset-0 z-[85] flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-6" onClick={onClose} role="dialog" aria-modal="true" aria-label="Change video source" data-testid="source-selector">
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col rounded-t-xl bg-[#141414] text-left shadow-2xl ring-1 ring-white/10 sm:rounded-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 border-b border-white/10 p-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">Source</h2>
            <p className="truncate text-sm text-netflix-light-gray">{title}{preferred.length ? ` · prefers ${preferred.map(languageName).join(", ")} audio` : ""}</p>
            {limitsActive && (
              <p className="mt-1 text-xs text-netflix-light-gray" data-testid="source-quality-label">
                {quality!.summary ?? `Playback quality: ${quality!.label}.`} Pick any video below to try it.
                {showAll && <span className="ml-1 text-amber-200">· showing all options</span>}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} className={cn("rounded p-1 hover:bg-white/10", focusRing)} aria-label="Close"><X className="h-5 w-5" /></button>
        </div>

        {switchError && <p className="mx-4 mt-3 rounded bg-red-900/40 px-3 py-2 text-sm text-red-200" data-testid="switch-error">{switchError}</p>}
        {error && <p className="mx-4 mt-3 rounded bg-yellow-900/30 px-3 py-2 text-sm text-yellow-100">{error}</p>}

        {!loading && limitsActive && candidates.length > 0 && (
          <div className="mx-4 mt-3 flex flex-wrap items-center gap-2 text-xs" data-testid="limits-bar">
            {noneWithin && !showAll ? (
              <div className="w-full rounded bg-amber-900/30 px-3 py-2 text-sm text-amber-100" data-testid="no-match">
                <p className="font-semibold">No video fits this profile&apos;s {resolutionLabel(quality!.maxResolution) ?? quality!.label} limit.</p>
                <p className="mt-1 text-amber-100/80">
                  {[hiddenOutside ? `${hiddenOutside} ${hiddenOutside === 1 ? "is" : "are"} higher resolution or larger` : "", hiddenUnknown ? `${hiddenUnknown} couldn't be checked` : ""].filter(Boolean).join(", ")}.
                  {" "}Show all options to play one anyway, this time only.
                </p>
              </div>
            ) : (
              <span className="text-netflix-light-gray" data-testid="limits-summary">
                {showAll
                  ? `All ${candidates.length} options · ${hidden} outside the limit or unchecked`
                  : `${visible.length} within the limit${hidden ? ` · ${hidden} hidden` : ""}`}
              </span>
            )}
            {(hidden > 0 || showAll) && (
              <button
                type="button"
                autoFocus={noneWithin}
                onClick={() => setShowAll((v) => !v)}
                aria-pressed={showAll}
                className={cn("rounded border px-2.5 py-1.5 font-semibold", showAll ? "border-white/30 hover:bg-white/10" : "border-white bg-white text-black hover:bg-white/80", focusRing)}
                data-testid="show-all-options"
              >
                {showAll ? "Show only options within the limit" : `Show all options${hidden ? ` (${hidden})` : ""}`}
              </button>
            )}
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-2 sm:p-4">
          {loading && (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-netflix-light-gray"><Loader2 className="h-5 w-5 animate-spin" /> Finding releases…</div>
          )}
          {!loading && candidates.length === 0 && !error && <p className="py-12 text-center text-sm text-netflix-light-gray">No other releases were found for this title.</p>}
          <ul className="space-y-2">
            {visible.map((c, i) => {
              const current = isCurrent(c);
              const v = c.verified;
              const hasPreferred = v ? v.audioLanguages.some((l) => preferred.includes(l)) : null;
              const res = rowResolution(c);
              const size = rowSize(c);
              const type = c.traits.sourceType ? SOURCE_TYPE_INFO[c.traits.sourceType] : null;
              const video = videoSummary(c);
              const modeKey = current && currentMode ? currentMode : c.prediction?.mode;
              const mode = modeKey ? PLAYBACK_MODE_INFO[modeKey] : null;
              const status = limitsActive ? c.limit?.status ?? "within" : "within";
              return (
                <li
                  key={c.hash}
                  className={cn("rounded-lg border p-3", current ? "border-netflix-red/60 bg-netflix-red/10" : status === "outside" ? "border-amber-500/30 bg-amber-950/20" : "border-white/10 bg-white/[0.03]")}
                  data-testid="source-candidate"
                  data-hash={c.hash}
                  data-limit={status}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      {/* What matters, without reading the file name. */}
                      <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="source-facts">
                        {current && <span className={cn(chip, "bg-netflix-red font-semibold")}>Current</span>}
                        {res ? (
                          <span className={cn(chip, "bg-zinc-700 font-semibold text-white")} title={res.verified ? "Measured from the file" : "From the release name (not measured yet)"} data-testid="fact-resolution">
                            {res.text}{!res.verified && <span className="text-white/50">*</span>}
                          </span>
                        ) : (
                          <span className={cn(chip, "bg-zinc-800 text-zinc-400")} data-testid="fact-resolution">Resolution ?</span>
                        )}
                        {size ? (
                          <span className={cn(chip, "bg-zinc-700 text-white")} title={size.verified ? "Measured from the file" : size.note === "whole pack" ? "Size of the whole season pack, not this episode" : "Listed size (not measured yet)"} data-testid="fact-size">
                            {size.text}{size.note ? ` · ${size.note}` : ""}{!size.verified && <span className="text-white/50">*</span>}
                          </span>
                        ) : (
                          <span className={cn(chip, "bg-zinc-800 text-zinc-400")} data-testid="fact-size">Size ?</span>
                        )}
                        {type && <span className={cn(chip, LOW_QUALITY.includes(c.traits.sourceType) ? "bg-red-900/60 text-red-100" : "bg-sky-900/50 text-sky-100")} title={type.help} data-testid="fact-type">{type.label}</span>}
                        {video && <span className={cn(chip, "bg-zinc-800")} title={v ? "Measured from the file" : "From the release name"}>{video}</span>}
                        {c.cached ? <span className={cn(chip, "flex items-center gap-0.5 bg-emerald-900/50 text-emerald-200")}><Zap className="h-3 w-3" />Instant</span> : <span className={cn(chip, "bg-zinc-800 text-zinc-300")}>Needs download</span>}
                        {mode && (
                          <span className={cn(chip, modeKey === "VideoTranscode" ? "bg-amber-900/50 text-amber-100" : "bg-indigo-900/50 text-indigo-100")} title={`${mode.help}${current && currentMode ? " (what is happening now)" : " (what the server would do for this device)"}`} data-testid="fact-mode">
                            {mode.label}
                          </span>
                        )}
                      </div>

                      {status !== "within" && (
                        <p className={cn("mt-1.5 flex items-start gap-1 text-xs", status === "outside" ? "text-amber-200" : "text-netflix-light-gray")} data-testid="limit-reason">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>
                            {status === "outside" ? "Outside your limits: " : "Not measured: "}
                            {(c.limit?.reasons ?? []).join(" · ")}
                            {status === "unknown" && !v && !c.verifyError ? ". Check can measure it." : ""}
                          </span>
                        </p>
                      )}

                      <p className="mt-1.5 break-words text-[11px] leading-snug text-netflix-gray" title={c.detail}>{c.label}</p>

                      {v ? (
                        <div className="mt-1.5 space-y-1 text-xs text-netflix-light-gray" data-testid="verified">
                          <p className="flex flex-wrap items-center gap-1">
                            <span className="text-emerald-300">Checked:</span>
                            <span>{v.container.toUpperCase()}{v.video?.frameRate ? ` · ${v.video.frameRate} fps` : ""} · Audio:</span>
                            {v.audio.length === 0 && <span>none</span>}
                            {v.audio.map((a, j) => (
                              <span key={j} className={cn(chip, a.languageCode && preferred.includes(a.languageCode) ? "bg-emerald-900/60 text-emerald-100" : "bg-zinc-800")}>
                                {a.languageCode ? languageName(a.languageCode) : "Unknown language"} · {codecName(a.codec)} {channels(a.channels)}
                              </span>
                            ))}
                          </p>
                          <p>Subtitles: {v.subtitleLanguages.length ? v.subtitleLanguages.map(languageName).join(", ") : "none embedded"}</p>
                          {hasPreferred === false && v.audioLanguages.length > 0 && <p className="text-amber-200">No {preferred.map(languageName).join("/")} audio in this release.</p>}
                        </div>
                      ) : (
                        <div className="mt-1 text-xs text-netflix-gray">
                          {c.verifyError ? (
                            <p className="text-amber-200/90">{c.verifyError}</p>
                          ) : (
                            <p>
                              Audio (from the name): {[c.traits.audio && codecName(c.traits.audio), c.hints.codes.length ? c.hints.codes.map(languageName).join(", ") : "language unknown"].filter(Boolean).join(" · ")}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {!v && (
                        <button type="button" onClick={() => void verify(c.index)} disabled={verifying.has(c.index)} className={cn("flex items-center gap-1 rounded border border-white/20 px-2.5 py-1.5 text-xs hover:bg-white/10 disabled:opacity-50", focusRing)} data-testid="verify" title="Open the file to measure resolution, size and tracks, and see how it will play">
                          {verifying.has(c.index) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />} Check
                        </button>
                      )}
                      {current ? (
                        <span className="flex items-center gap-1 text-xs text-netflix-light-gray"><Check className="h-4 w-4" /> Playing</span>
                      ) : (
                        <button
                          type="button"
                          autoFocus={i === 0 && !noneWithin}
                          onClick={() => void choose(c)}
                          disabled={switching != null}
                          className={cn("rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-50", status === "within" ? "bg-white text-black hover:bg-white/80" : "border border-amber-300/60 text-amber-100 hover:bg-amber-900/40", focusRing)}
                          data-testid="play-source"
                        >
                          {switching === c.index ? "Starting…" : status === "within" ? "Play this" : "Play anyway"}
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="mt-4 px-1">
            <button type="button" onClick={() => setHelpOpen((v) => !v)} aria-expanded={helpOpen} className={cn("flex items-center gap-1.5 rounded px-1 py-1 text-xs text-netflix-light-gray hover:text-white", focusRing)} data-testid="source-help-toggle">
              <HelpCircle className="h-4 w-4" /> What do these labels mean?
            </button>
            {helpOpen && (
              <div className="mt-2 grid gap-3 rounded-lg bg-white/[0.04] p-3 text-xs text-netflix-light-gray sm:grid-cols-2" data-testid="source-help">
                <div>
                  <p className="mb-1 font-semibold text-white">Source type <span className="font-normal text-netflix-gray">(from the release name, a hint)</span></p>
                  <dl className="space-y-1">
                    {(Object.keys(SOURCE_TYPE_INFO) as SourceType[])
                      .filter((t) => ["cam", "ts", "web-dl", "webrip", "bdrip", "remux"].includes(t) || usedTypes.includes(t))
                      .map((t) => (
                        <div key={t}><dt className="inline font-semibold text-white">{SOURCE_TYPE_INFO[t].label}</dt> <dd className="inline">— {SOURCE_TYPE_INFO[t].help}</dd></div>
                      ))}
                  </dl>
                </div>
                <div>
                  <p className="mb-1 font-semibold text-white">How it plays on this device</p>
                  <dl className="space-y-1">
                    {Object.entries(PLAYBACK_MODE_INFO).map(([k, m]) => (
                      <div key={k}><dt className="inline font-semibold text-white">{m.label}</dt> <dd className="inline">— {m.help}</dd></div>
                    ))}
                  </dl>
                  <p className="mt-2">Shown once a release is checked. A REMUX label alone doesn&apos;t decide this; the actual tracks and your device do.</p>
                  <p className="mt-2"><span className="text-white">*</span> From the release listing, not measured yet. Sizes are per video file (per episode in a season pack).</p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
