/**
 * Automatic source selection under per-profile Source quality limits, through the real
 * startPlayback / listCandidates / ranking code. Only the outside world is simulated: the release
 * index (addon), Real-Debrid link resolution and the media engine (probe + sessions).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerSettings } from "./server-settings";
import { normalizeProfilePreferences } from "./profile-preferences";
import type { SourceQualityPreset } from "./source-quality";

const GB = 1_000_000_000;
/** Listings print binary sizes labelled "GB" (as Torrentio does). */
const GIB = 2 ** 30;

/** What the engine "measures" for each release id (the real file, not the listing). */
type FileFacts = { fileSize: number | null; width: number; height: number; probeFails?: boolean; linkFails?: boolean };
const files = new Map<string, FileFacts>();
let listing: Array<{ id: string; title: string; videoSize?: number }> = [];
let profilePreset: SourceQualityPreset = "current";
const deleted: string[] = [];
const sessionsOpened: string[] = [];

const idOf = (url: string) => url.split("/").pop()!;

vi.mock("./users", () => ({
  getProfilePreferences: () => normalizeProfilePreferences({ sourceQuality: profilePreset, audioLanguage: "en" }),
}));
vi.mock("./signed-url", () => ({ signMediaPath: async (p: string) => p }));
vi.mock("./torrentio", () => ({
  resolveTorrentioStreamUrl: async (u: string) => {
    if (files.get(idOf(u))?.linkFails) throw new Error("Not cached");
    return `https://dl.real-debrid.com/${idOf(u)}`;
  },
  buildStreamVideoId: () => "tt1",
}));
vi.mock("./debrid", async () => {
  const { NotCachedError } = await import("./source-candidates");
  return {
    enabledSourceAddons: () => [{ name: "Torrentio", url: "http://addon.test" }],
    debridProvider: () => ({
      displayName: "Real-Debrid",
      isConfigured: () => true,
      resolveReleaseLink: async (u: string) => {
        if (files.get(idOf(u))?.linkFails) throw new NotCachedError("This release is not cached on Real-Debrid yet.");
        return `https://dl.real-debrid.com/${idOf(u)}`;
      },
    }),
  };
});
vi.mock("./play-resolve", () => ({
  enrichPlayResolveRequest: async (r: unknown) => r,
  buildMediaItem: async () => ({ id: "tmdb-1", title: "Fixture", type: "movie", source: "debrid" }),
  fetchSortedTorrentStreams: async () => ({
    playable: listing.map((l) => ({ name: "[RD+] Torrentio", title: l.title, url: `http://addon.test/${l.id}`, behaviorHints: l.videoSize ? { videoSize: l.videoSize } : undefined })),
    options: listing.map((l, index) => ({ index, label: l.title.split("\n")[0], detail: "", cached: true, score: 0, recommended: index === 0 })),
  }),
}));
vi.mock("./media-engine/client", async () => {
  const actual = await vi.importActual<typeof import("./media-engine/client")>("./media-engine/client");
  const source = (id: string) => {
    const f = files.get(id)!;
    return {
      container: "mkv", fileSize: f.fileSize, durationSeconds: 3600, bitrateKbps: 8000,
      video: { codec: "h264", width: f.width, height: f.height, bitDepth: 8, frameRate: 24, dynamicRange: "SDR" },
      audio: [{ index: 1, codec: "aac", channels: 2, languageCode: "en", language: "eng", title: null, default: true }],
      subtitles: [], audioLanguages: ["en"], subtitleLanguages: [], untaggedAudioTracks: 0,
    };
  };
  return {
    ...actual,
    mintTicket: (src: { url?: string }) => JSON.stringify(src),
    engineFetch: async (path: string) => { deleted.push(path); return new Response(null, { status: 204 }); },
    engineJson: async (path: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      const id = idOf(JSON.parse(body.ticket).url);
      if (path === "/probe") {
        if (files.get(id)?.probeFails) throw new actual.EngineRequestError("Could not open the file", 502, "probe-failed");
        return { probeMs: 5, source: source(id) };
      }
      sessionsOpened.push(id);
      return {
        id: `session-${id}`, token: "t", mode: "DirectPlay", modeLabel: "Direct Play", output: "progressive", generation: 0, generationStart: 0,
        durationSeconds: 3600, sourceStartTime: 0, startupMs: 1, probeMs: 1, state: "Direct", decision: {},
        tracks: { audio: [], subtitles: [], selectedAudio: 1, selectedSubtitle: null, audioLanguageMatched: true, availableAudioLanguages: ["en"], selectedAudioLanguage: "en" },
        source: source(id),
      };
    },
  };
});

const { startPlayback } = await import("./playback-orchestrator");

const settings = {
  maxResolution: 2160, playbackQuality: "best", hardwareAcceleration: "auto", directPlay: true,
  audioLanguage: "en", surroundAudio: false, realDebridToken: "token", tmdbApiKey: "",
} as unknown as ServerSettings;
const client = { directVideo: ["h264"], directAudio: ["aac"], mseVideo: ["h264", "hevc"], mseAudio: ["aac"], tenBit: [] };

let seq = 0;
/** Adds a release (unique id per test, so engine probe caches never leak between tests). */
function release(title: string, real: Partial<FileFacts> & { listedRes?: number } = {}, videoSize?: number) {
  const id = `r${++seq}`;
  const res = real.listedRes ?? (/2160p/.test(title) ? 2160 : /1080p/.test(title) ? 1080 : /720p/.test(title) ? 720 : 1080);
  const width = real.width ?? (res === 2160 ? 3840 : res === 1080 ? 1920 : 1280);
  const height = real.height ?? (res === 2160 ? 2160 : res === 1080 ? 1080 : 720);
  const listed = /💾\s*([\d.]+)\s*GB/.exec(title);
  files.set(id, { fileSize: real.fileSize !== undefined ? real.fileSize : listed ? parseFloat(listed[1]) * GIB : 1 * GB, width, height, probeFails: real.probeFails, linkFails: real.linkFails });
  listing.push({ id, title, videoSize });
  return id;
}

function play(extra: { streamIndex?: number; season?: number; episode?: number } = {}) {
  return startPlayback(
    {
      userId: "u1", watchId: "tmdb-1", profileId: "p1", client, streamIndex: extra.streamIndex,
      request: { tmdbId: 1, type: extra.season ? "series" : "movie", season: extra.season, episode: extra.episode },
    },
    settings
  );
}
const playedId = () => sessionsOpened[sessionsOpened.length - 1];

beforeEach(() => {
  listing = [];
  files.clear();
  deleted.length = 0;
  sessionsOpened.length = 0;
});

describe("automatic selection honors the profile's Source quality", () => {
  function threeReleases() {
    return {
      uhd: release("Movie.2023.2160p.WEB-DL.DDP5.1.H.265\n💾 15 GB"),
      fhd: release("Movie.2023.1080p.WEB-DL.DDP5.1.H.264\n💾 2.5 GB"),
      hd: release("Movie.2023.720p.WEB-DL.AAC.H.264\n💾 1.1 GB"),
    };
  }

  it("Current behavior is unchanged: the top-ranked (4K) release plays", async () => {
    const r = threeReleases();
    profilePreset = "current";
    const res = await play();
    expect(res.ok).toBe(true);
    expect(playedId()).toBe(r.uhd);
  });

  it("two profiles with different limits get different releases (lower-resolution fallback)", async () => {
    // Fresh releases per profile: the existing ranker (rightly) prefers releases already verified to
    // carry the preferred audio language, which would otherwise carry over between runs.
    let r = threeReleases();
    profilePreset = "1080p-3gb";
    const a = await play();
    expect(a.ok && a.sourceQuality).toMatchObject({ preset: "1080p-3gb", status: "within", outside: 1 });
    expect(playedId()).toBe(r.fhd);

    listing = [];
    r = threeReleases();
    profilePreset = "720p-2gb";
    const b = await play();
    expect(b.ok && b.sourceQuality).toMatchObject({ preset: "720p-2gb", outside: 2 });
    expect(playedId()).toBe(r.hd);

    listing = [];
    r = threeReleases();
    profilePreset = "4k-20gb";
    await play();
    expect(playedId()).toBe(r.uhd);
  });

  it("4K · under 10 GB uses a 1080p release when every 4K file is too big", async () => {
    const r = threeReleases();
    profilePreset = "4k-10gb";
    await play();
    expect(playedId()).toBe(r.fhd);
  });

  it("fallback after an unavailable release stays within the limits", async () => {
    const uhd = release("Movie.2023.2160p.WEB-DL\n💾 8 GB");
    const fhd = release("Movie.2023.1080p.WEB-DL\n💾 2.5 GB", { linkFails: true });
    const hd = release("Movie.2023.720p.WEB-DL\n💾 1 GB");
    profilePreset = "1080p-3gb";
    const res = await play();
    expect(res.ok).toBe(true);
    expect(playedId()).toBe(hd);
    expect(sessionsOpened).not.toContain(uhd);
    expect(sessionsOpened).not.toContain(fhd);
  });

  it("rechecks against the real file before playback: a listing that under-reports its size is skipped", async () => {
    const liar = release("Movie.2023.1080p.WEB-DL\n💾 2.5 GB", { fileSize: 3.2 * GB });
    const ok = release("Movie.2023.720p.WEB-DL\n💾 1.2 GB");
    profilePreset = "1080p-3gb";
    const res = await play();
    expect(res.ok).toBe(true);
    expect(sessionsOpened).toEqual([liar, ok]);
    expect(deleted).toEqual([`/sessions/session-${liar}`]);
    expect(res.ok && res.notices.join(" ")).toMatch(/Skipped 1 release that turned out to be outside/);
  });

  it("unknown size is verified when it could be picked, and used only if it fits", async () => {
    const unknownFits = release("Movie.2023.1080p.WEB-DL.H.264", { fileSize: 2.0 * GB }); // no size listed
    const known = release("Movie.2023.720p.WEB-DL\n💾 1 GB");
    profilePreset = "1080p-3gb";
    await play();
    expect(playedId()).toBe(unknownFits);

    listing = []; sessionsOpened.length = 0;
    const unknownBig = release("Movie.2023.1080p.WEB-DL.H.264", { fileSize: 6 * GB });
    const known2 = release("Movie.2023.720p.WEB-DL\n💾 1 GB");
    await play();
    expect(playedId()).toBe(known2);
    expect(sessionsOpened).not.toContain(unknownBig);
    void known;
  });

  it("unknown metadata that cannot be verified needs an explicit choice", async () => {
    const unverifiable = release("Movie.2023.1080p.WEB-DL.H.264", { probeFails: true });
    profilePreset = "1080p-3gb";
    const res = await play();
    expect(res.ok).toBe(false);
    expect(res).toMatchObject({ code: "outside-profile-limits", sourceQuality: { unknown: 1, outside: 0 } });
    expect(sessionsOpened).toEqual([]);

    // Explicit selection (picker → Show all options → Play anyway) still plays it.
    const explicit = await play({ streamIndex: 0 });
    expect(explicit.ok && explicit.sourceQuality).toMatchObject({ status: "unknown" });
    expect(playedId()).toBe(unverifiable);
  });

  it("no release within the limits: explains, and an explicit pick outside the limits plays", async () => {
    const big = release("Movie.2023.2160p.REMUX\n💾 60 GB");
    profilePreset = "4k-20gb";
    const res = await play();
    expect(res).toMatchObject({ ok: false, code: "outside-profile-limits", error: "No video fits this profile's 4K limit. Open Source to try another video." });
    expect(res.ok ? "" : res.details[0]).toMatch(/1 release is outside the limits/);

    profilePreset = "4k-max-70gb";
    expect((await play()).ok).toBe(true);
    expect(playedId()).toBe(big);

    profilePreset = "4k-20gb";
    const explicit = await play({ streamIndex: 0 });
    expect(explicit.ok && explicit.sourceQuality).toMatchObject({ status: "outside", reasons: ["64.42 GB is not under 20 GB"] });
  });

  it("season pack: uses the episode's own file size, verifying pack-only listings", async () => {
    // Ranked first (4K would score higher, so use same res): a pack listing with only the pack size.
    const packOnly = release("Show.S01.COMPLETE.1080p.BluRay.x264\n💾 40 GB", { fileSize: 4.5 * GB });
    const packNamed = release("Show.S01.1080p.WEB-DL.H.264\nShow.S01E03.1080p.WEB-DL.H.264.mkv\n💾 1.3 GB");
    profilePreset = "1080p-3gb";
    const res = await play({ season: 1, episode: 3 });
    expect(res.ok).toBe(true);
    expect(playedId()).toBe(packNamed);
    expect(sessionsOpened).not.toContain(packOnly);

    // A pack whose episode file is small enough is accepted after verification, despite the 40 GB pack.
    listing = []; sessionsOpened.length = 0;
    const packSmallEpisode = release("Show.S01.COMPLETE.1080p.BluRay.x264\n💾 40 GB", { fileSize: 1.8 * GB });
    await play({ season: 1, episode: 4 });
    expect(playedId()).toBe(packSmallEpisode);
  });

  it("a per-file size reported by the addon counts for packs", async () => {
    const pack = release("Show.S02.1080p.WEB-DL.H.264\n💾 30 GB", { fileSize: 1.5 * GB }, 1.5 * GB);
    profilePreset = "1080p-3gb";
    await play({ season: 2, episode: 1 });
    expect(playedId()).toBe(pack);
  });
});

describe("the four Playback quality presets in automatic selection", () => {
  it("720p: a file of exactly 1.9 GB is skipped; one byte less plays", async () => {
    const over = release("Movie.2023.720p.WEB-DL.AAC.H.264-EXACT", { fileSize: 1_900_000_000 }, 1_900_000_000);
    const under = release("Movie.2023.720p.WEB-DL.AAC.H.264-UNDER", { fileSize: 1_899_999_999 }, 1_899_999_999);
    profilePreset = "720p";
    const res = await play();
    expect(res.ok && res.sourceQuality).toMatchObject({ preset: "720p", status: "within", summary: "Auto picks up to 720p." });
    expect(playedId()).toBe(under);
    expect(playedId()).not.toBe(over);
  });

  it("1080p: falls back from 4K to a 1080p file under 4.9 GB", async () => {
    release("Movie.2023.2160p.WEB-DL.DDP5.1.H.265\n💾 6 GB");
    release("Movie.2023.1080p.BluRay.REMUX\n💾 4.6 GB"); // 4.94 GB
    const fits = release("Movie.2023.1080p.WEB-DL.H.264\n💾 4.5 GB"); // 4.83 GB
    profilePreset = "1080p";
    await play();
    expect(playedId()).toBe(fits);
  });

  it("4K: skips a 98 GB REMUX for a 4K file under 7 GB", async () => {
    release("Movie.2023.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD\n💾 91.3 GB", { fileSize: 98 * 1_000_000_000 });
    const fits = release("Movie.2023.2160p.WEB-DL.DV.HDR.H.265\n💾 6.4 GB"); // 6.87 GB
    profilePreset = "4k";
    await play();
    expect(playedId()).toBe(fits);
  });

  it("4K · No size limit: a 98 GB release is eligible and plays (the 4K tier refuses it)", async () => {
    const huge = release("Movie.2023.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD\n💾 91.3 GB", { fileSize: 98 * 1_000_000_000 });
    profilePreset = "4k";
    expect(await play()).toMatchObject({ ok: false, code: "outside-profile-limits" });
    profilePreset = "4k-unlimited";
    const res = await play();
    expect(res.ok && res.sourceQuality).toMatchObject({ preset: "4k-unlimited", status: "within" });
    expect(playedId()).toBe(huge);
  });

  it("a choice outside the limit applies to that selection only; the next automatic pick follows the preset", async () => {
    const hd = release("Movie.2023.720p.WEB-DL.AAC.H.264\n💾 1.1 GB");
    release("Movie.2023.2160p.WEB-DL.DDP5.1.H.265\n💾 15 GB");
    profilePreset = "720p";
    const auto = await play();
    expect(auto.ok).toBe(true);
    expect(playedId()).toBe(hd);
    // streamIndex is the release's place in the server's ranked list: the other index is the 4K one.
    const autoIndex = auto.ok ? auto.candidateIndex! : -1;
    const anyway = await play({ streamIndex: autoIndex === 0 ? 1 : 0 });
    expect(anyway.ok && anyway.sourceQuality).toMatchObject({ status: "outside", reasons: ["4K is above 720p", "16.1 GB is not under 1.9 GB"] });
    expect(playedId()).not.toBe(hd);
    // Nothing was saved: the next automatic pick follows the 720p preset again.
    await play();
    expect(playedId()).toBe(hd);
  });
});
