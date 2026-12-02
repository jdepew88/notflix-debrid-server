import fs from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { getViewer } from "@/lib/auth";
import { isRestricted } from "@/lib/maturity";
import { RESTRICTED_RESPONSE, titleAllowed } from "@/lib/maturity-server";
import { enabledSourceAddons } from "@/lib/debrid";
import { mergeSettingsForServerOps } from "@/lib/settings";
import { enrichPlayResolveRequest, type PlayResolveRequest } from "@/lib/play-resolve";
import {
  cachedPrediction,
  describeProbeError,
  listCandidates,
  predictionKey,
  probeCandidate,
  refreshCandidateLimit,
  type PlaybackPrediction,
  type SourceCandidate,
  type VerifiedSource,
} from "@/lib/source-candidates";
import { orderedAudioLanguages } from "@/lib/profile-preferences";
import { getProfilePreferences } from "@/lib/users";
import { engineJson, mintTicket } from "@/lib/media-engine/client";
import { sanitizeCaps } from "@/lib/client-caps";
import { predictionPreferences } from "@/lib/playback-orchestrator";
import type { RankingPreferences } from "@/lib/source-ranking";
import { autoPickSummary, hasLimits, sourceQualityLimits, type SourceQualityLimits } from "@/lib/source-quality";

/** Restricted profiles may only look up releases for titles they are allowed to play. */
async function blockedForProfile(maturity: Parameters<typeof isRestricted>[0], tmdbId: number | undefined, type: string | null | undefined) {
  if (!isRestricted(maturity)) return false;
  const apiKey = mergeSettingsForServerOps().tmdbApiKey?.trim() || undefined;
  return !tmdbId || !(await titleAllowed(maturity, apiKey, tmdbId, type === "series" ? "tv" : "movie"));
}

export const dynamic = "force-dynamic";

const int = (v: string | null) => (v && /^-?\d+$/.test(v) ? parseInt(v, 10) : undefined);

function requestFromParams(params: URLSearchParams): PlayResolveRequest & { settings: ReturnType<typeof mergeSettingsForServerOps> } {
  const settings = mergeSettingsForServerOps();
  return {
    tmdbId: int(params.get("tmdbId")),
    type: params.get("type") === "series" ? "series" : "movie",
    season: int(params.get("season")),
    episode: int(params.get("episode")),
    title: params.get("title")?.slice(0, 300) || undefined,
    year: int(params.get("year")),
    seriesId: params.get("seriesId")?.slice(0, 200) || undefined,
    sourceAddons: enabledSourceAddons(),
    realDebridToken: settings.realDebridToken || undefined,
    tmdbApiKey: settings.tmdbApiKey || undefined,
    settings,
  };
}

/** Ranking used for every listing of a title (the picker's indices must match /api/playback/start). */
function rankingFor(settings: ReturnType<typeof mergeSettingsForServerOps>, hevc: boolean, audioLanguages: string[]): RankingPreferences {
  return { maxResolution: settings.maxResolution, quality: settings.playbackQuality, hevcSupported: hevc, audioLanguages };
}

function limitsSummary(limits: SourceQualityLimits) {
  return { preset: limits.preset, label: limits.label, summary: autoPickSummary(limits), maxResolution: limits.maxResolution, maxFileBytes: limits.maxFileBytes, sizeRule: limits.sizeRule, active: hasLimits(limits) };
}

function view(c: SourceCandidate) {
  return {
    index: c.index,
    label: c.label,
    detail: c.detail,
    quality: c.quality,
    cached: c.cached,
    hash: c.hash,
    traits: c.traits,
    hints: c.hints,
    score: Math.round(c.score),
    verified: c.verified,
    verifyError: c.verifyError,
    facts: c.facts,
    limit: c.limit,
    prediction: c.prediction ?? null,
  };
}

/** Self-test samples presented as "releases" so source switching can be tested deterministically. */
function sampleCandidates(): Array<ReturnType<typeof view>> {
  const dir = path.join(/* turbopackIgnore: true */ process.cwd(), "test-media");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.(mkv|mp4|webm|ts|avi)$/i.test(f))
    .sort()
    .map((name, index) => ({
      index,
      label: name,
      detail: "local sample",
      quality: /2160/.test(name) ? "4K" : /1080|long/.test(name) ? "1080p" : "720p",
      cached: true,
      hash: `sample-${name}`,
      traits: { resolution: null, sizeGb: null, cached: true, uncached: false, videoCodec: null, hdr: false, dolbyVision: false, remux: false, webSource: false, lowQualitySource: null, sourceType: null, audio: null, container: null, seeders: null },
      hints: { codes: [], multi: false, likelyNonEnglishOnly: false },
      score: 0,
      verified: null,
      verifyError: undefined,
      facts: { resolution: null, resolutionFrom: null, fileBytes: null, fileBytesFrom: null, pack: false, packBytes: null },
      limit: { status: "within" as const, reasons: [], missing: [] },
      prediction: null,
    }));
}

/** Client capabilities from the `caps` query parameter (JSON), when the picker sends them. */
function capsFromParam(raw: string | null) {
  if (!raw || raw.length > 2000) return null;
  try {
    return sanitizeCaps(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * GET: ranked releases for a title (cheap — no probing). Verified facts are included for releases
 * probed earlier. `preferred` tells the UI which audio languages the profile wants.
 *
 * Source quality: every candidate carries `limit` (within / outside / unknown, with reasons) for the
 * active profile's limits. By default only releases within the limits are listed, so clients that
 * predate the setting honor it; `scope=all` lists every release (the picker's "Show all options").
 * `index` always refers to the full ranked list, so /api/playback/start accepts it either way.
 */
export async function GET(request: NextRequest) {
  const viewer = await getViewer();
  if (!viewer) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const params = request.nextUrl.searchParams;
  const prefs = getProfilePreferences(viewer.user.id, viewer.profile?.id);
  const preferred = orderedAudioLanguages(prefs);
  const limits = sourceQualityLimits(prefs.sourceQuality);
  const scopeAll = params.get("scope") === "all";

  if (params.get("sample") === "1") {
    return NextResponse.json({ provider: "sample", preferred, sourceQuality: limitsSummary(sourceQualityLimits("current")), candidates: sampleCandidates() });
  }

  const { settings, ...req } = requestFromParams(params);
  if (!req.tmdbId && !req.title) return NextResponse.json({ error: "tmdbId or title required" }, { status: 400 });
  if (await blockedForProfile(viewer.maturity, req.tmdbId, params.get("type"))) return NextResponse.json({ ...RESTRICTED_RESPONSE, candidates: [] }, { status: 403 });
  if (!req.realDebridToken) return NextResponse.json({ error: "Real-Debrid is not configured.", code: "debrid-not-configured", candidates: [] }, { status: 409 });
  try {
    const caps = capsFromParam(params.get("caps"));
    const hevc = params.get("hevc") === "1" || Boolean(caps?.mseVideo.includes("hevc"));
    const enriched = await enrichPlayResolveRequest(req);
    const pKey = caps ? predictionKey(caps, predictionPreferences(viewer.user.id, viewer.profile?.id, params.get("watchId") ?? "", settings)) : undefined;
    const listed = await listCandidates(enriched, rankingFor(settings, hevc, preferred), { limits, predictionKey: pKey });
    const all = listed?.candidates ?? [];
    const counts = {
      total: all.length,
      within: all.filter((c) => c.limit.status === "within").length,
      outside: all.filter((c) => c.limit.status === "outside").length,
      unknown: all.filter((c) => c.limit.status === "unknown").length,
    };
    return NextResponse.json({
      provider: "real-debrid",
      preferred,
      tmdbId: enriched.tmdbId,
      sourceQuality: limitsSummary(limits),
      scope: scopeAll ? "all" : "limits",
      counts,
      candidates: (scopeAll ? all : all.filter((c) => c.limit.status === "within")).map(view),
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Source search failed", candidates: [] }, { status: 502 });
  }
}

/**
 * POST: verify one release (ffprobe through the engine). Body: same query fields + streamIndex, and
 * optionally `client` (capabilities) to also get the engine's exact playback mode for that client.
 * Returns the refreshed limit verdict, since verification replaces name-based guesses.
 */
export async function POST(request: NextRequest) {
  const viewer = await getViewer();
  if (!viewer) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const userId = viewer.user.id;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  if (body.sample !== true && (await blockedForProfile(viewer.maturity, typeof body.tmdbId === "number" ? body.tmdbId : parseInt(String(body.tmdbId ?? ""), 10) || undefined, typeof body.type === "string" ? body.type : null))) {
    return NextResponse.json(RESTRICTED_RESPONSE, { status: 403 });
  }
  const params = new URLSearchParams();
  for (const k of ["tmdbId", "type", "season", "episode", "title", "year", "seriesId"]) if (body[k] != null) params.set(k, String(body[k]));
  const index = typeof body.streamIndex === "number" ? body.streamIndex : -1;
  if (index < 0) return NextResponse.json({ error: "streamIndex required" }, { status: 400 });
  const caps = body.client ? sanitizeCaps(body.client) : null;

  if (body.sample === true) {
    const sample = sampleCandidates()[index];
    if (!sample) return NextResponse.json({ error: "Unknown sample" }, { status: 404 });
    const file = path.join(/* turbopackIgnore: true */ process.cwd(), "test-media", sample.label);
    try {
      const res = await engineJson<{ probeMs: number; source: VerifiedSource & Record<string, unknown>; prediction?: PlaybackPrediction | null }>("/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ticket: mintTicket({ kind: "file", path: file, provider: "sample", fileName: sample.label }, userId),
          ...(caps ? { client: caps, preferences: predictionPreferences(userId, viewer.profile?.id, "", mergeSettingsForServerOps()) } : {}),
        }),
        timeoutMs: 40_000,
      });
      return NextResponse.json({ index, verified: { ...res.source, probeMs: res.probeMs, probedAt: Date.now() }, prediction: res.prediction ?? null });
    } catch (err) {
      return NextResponse.json({ index, verifyError: describeProbeError(err) });
    }
  }

  const { settings, ...req } = requestFromParams(params);
  if (!req.realDebridToken) return NextResponse.json({ error: "Real-Debrid is not configured." }, { status: 409 });
  // The profile this browser verifiably selected (signed cookie), not a client-supplied id.
  const prefs = getProfilePreferences(userId, viewer.profile?.id);
  const limits = sourceQualityLimits(prefs.sourceQuality);
  const hevc = body.hevc === true || Boolean(caps?.mseVideo.includes("hevc"));
  const enriched = await enrichPlayResolveRequest(req);
  const enginePrefs = caps ? predictionPreferences(userId, viewer.profile?.id, typeof body.watchId === "string" ? body.watchId.slice(0, 200) : "", settings) : undefined;
  const listed = await listCandidates(enriched, rankingFor(settings, hevc, orderedAudioLanguages(prefs)), { limits });
  const stream = listed?.playable[index];
  const candidate = listed?.candidates.find((c) => c.index === index);
  if (!stream?.url || !candidate) return NextResponse.json({ error: "Unknown release" }, { status: 404 });
  try {
    const verified = await probeCandidate(stream, {
      token: req.realDebridToken, owner: userId, season: enriched.season, episode: enriched.episode, title: enriched.title,
      client: caps ?? undefined, enginePrefs,
    });
    candidate.verified = verified;
    refreshCandidateLimit(candidate, stream, limits, enriched.season, enriched.episode);
    const prediction = caps ? cachedPrediction(stream, enriched.season, enriched.episode, predictionKey(caps, enginePrefs)) : null;
    return NextResponse.json({ index, verified, facts: candidate.facts, limit: candidate.limit, prediction });
  } catch (err) {
    return NextResponse.json({ index, verifyError: describeProbeError(err), facts: candidate.facts, limit: candidate.limit });
  }
}
