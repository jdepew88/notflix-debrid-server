import { describe, expect, it } from "vitest";
import {
  DEFAULT_NEW_PROFILE_QUALITY,
  PROFILE_QUALITY_PRESETS,
  autoPickSummary,
  isProfileQualityPreset,
  isSourceQualityPreset,
  evaluateLimits,
  formatBytes,
  parseSizeBytes,
  parseSourceType,
  resolutionClass,
  sourceFacts,
  sourceQualityLimits,
  type SourceFacts,
} from "./source-quality";
import { DEFAULT_PROFILE_PREFERENCES, normalizeProfilePreferences } from "./profile-preferences";
import { parseStreamTraits } from "./source-ranking";

const GB = 1_000_000_000;
const GIB = 2 ** 30;
const facts = (resolution: number | null, fileBytes: number | null, pack = false): SourceFacts => ({
  resolution, resolutionFrom: resolution == null ? null : "name", fileBytes, fileBytesFrom: fileBytes == null ? null : "name", pack, packBytes: null,
});
const verdict = (preset: Parameters<typeof sourceQualityLimits>[0], f: SourceFacts) => evaluateLimits(f, sourceQualityLimits(preset));

describe("profile setting", () => {
  it("defaults to Current behavior for new, old and invalid profiles, and persists valid presets", () => {
    expect(DEFAULT_PROFILE_PREFERENCES.sourceQuality).toBe("current");
    // A profile saved before the setting existed.
    expect(normalizeProfilePreferences({ audioLanguage: "fr" }).sourceQuality).toBe("current");
    expect(normalizeProfilePreferences({ sourceQuality: "8k-forever" }).sourceQuality).toBe("current");
    const saved = normalizeProfilePreferences({ sourceQuality: "1080p-3gb" });
    expect(saved.sourceQuality).toBe("1080p-3gb");
    // A later unrelated patch keeps it; an invalid patch does not clobber it.
    expect(normalizeProfilePreferences({ subtitlesEnabled: true }, saved).sourceQuality).toBe("1080p-3gb");
    expect(normalizeProfilePreferences({ sourceQuality: 42 }, saved).sourceQuality).toBe("1080p-3gb");
  });

  it("Current behavior never filters anything", () => {
    expect(verdict("current", facts(2160, 90 * GB)).status).toBe("within");
    expect(verdict("current", facts(null, null)).status).toBe("within");
  });
});

describe("exact size boundaries (decimal GB, per file)", () => {
  it.each([
    ["720p-2gb", 2 * GB - 1, "within"],
    ["720p-2gb", 2 * GB, "outside"],
    ["1080p-3gb", 2.99 * GB, "within"],
    ["1080p-3gb", 3 * GB, "outside"],
    ["4k-10gb", 10 * GB - 1, "within"],
    ["4k-10gb", 10 * GB, "outside"],
    ["4k-20gb", 20 * GB - 1, "within"],
    ["4k-20gb", 20 * GB, "outside"],
    ["4k-max-70gb", 70 * GB, "within"],
    ["4k-max-70gb", 70 * GB + 1, "outside"],
  ] as const)("%s with %d bytes is %s", (preset, bytes, expected) => {
    expect(verdict(preset, facts(720, bytes)).status).toBe(expected);
  });

  it("explains why a file is outside", () => {
    expect(verdict("1080p-3gb", facts(1080, 3 * GB)).reasons).toEqual(["3 GB is not under 3 GB"]);
    expect(verdict("4k-max-70gb", facts(2160, 71 * GB)).reasons).toEqual(["71 GB is over 70 GB"]);
    // Just over a limit gets the decimals needed to show it.
    expect(verdict("4k-20gb", facts(2160, 20_003_000_000)).reasons).toEqual(["20.003 GB is not under 20 GB"]);
    expect(verdict("4k-max-70gb", facts(2160, 70 * GB + 1)).reasons).toEqual(["70.000000001 GB is over 70 GB"]);
  });
});

describe("resolution is a ceiling", () => {
  it("lets a 4K profile use 1080p and 720p, and a 1080p profile 720p and SD", () => {
    expect(verdict("4k-20gb", facts(1080, 5 * GB)).status).toBe("within");
    expect(verdict("4k-20gb", facts(720, 1 * GB)).status).toBe("within");
    expect(verdict("1080p-3gb", facts(720, 1 * GB)).status).toBe("within");
    expect(verdict("1080p-3gb", facts(480, 1 * GB)).status).toBe("within");
  });

  it("rejects higher resolutions with a reason", () => {
    const v = verdict("1080p-3gb", facts(2160, 2 * GB));
    expect(v.status).toBe("outside");
    expect(v.reasons).toEqual(["4K is above 1080p"]);
    expect(verdict("720p-2gb", facts(1080, 1 * GB)).reasons).toEqual(["1080p is above 720p"]);
  });

  it("classifies real picture sizes by width too (scope films)", () => {
    expect(resolutionClass(1920, 800)).toBe(1080);
    expect(resolutionClass(3840, 1600)).toBe(2160);
    expect(resolutionClass(1280, 536)).toBe(720);
    expect(resolutionClass(720, 480)).toBe(480);
  });
});

describe("unknown metadata", () => {
  it("is unknown (not within) when size or resolution is missing", () => {
    expect(verdict("1080p-3gb", facts(1080, null))).toMatchObject({ status: "unknown", missing: ["size"] });
    expect(verdict("1080p-3gb", facts(null, 1 * GB))).toMatchObject({ status: "unknown", missing: ["resolution"] });
  });

  it("a known violation wins over a missing fact", () => {
    const v = verdict("1080p-3gb", facts(null, 9 * GB));
    expect(v.status).toBe("outside");
    expect(v.reasons).toEqual(["9 GB is not under 3 GB"]);
  });
});

describe("facts from listings", () => {
  const traits = (t: string) => parseStreamTraits(t);

  it("reads listed sizes as the binary units release indexes really use", () => {
    // Torrentio's "2.33 GB" episode measured 2,501,234,897 bytes by the engine.
    expect(parseSizeBytes("👤 76 💾 2.33 GB ⚙️ ThePirateBay")).toBe(Math.round(2.33 * GIB));
    expect(Math.abs(parseSizeBytes("💾 2.33 GB")! - 2_501_234_897)).toBeLessThan(0.005 * GIB);
    expect(parseSizeBytes("💾 648.01 MB")).toBe(Math.round(648.01 * 2 ** 20));
    expect(parseSizeBytes("1.5 GiB")).toBe(Math.round(1.5 * GIB));
    expect(parseSizeBytes("no size")).toBeNull();
    expect(formatBytes(2_350_000_000)).toBe("2.35 GB");
    expect(formatBytes(14_000_000_000)).toBe("14 GB");
    // Truncated, so a file under a limit never displays as the limit.
    expect(formatBytes(1_997_000_000)).toBe("1.99 GB");
    expect(formatBytes(2_290_000_000)).toBe("2.29 GB");
    expect(formatBytes(999_999_999)).toBe("999 MB");
  });

  it("a movie listing's size is the file size", () => {
    const title = "Movie.2023.1080p.WEB-DL.DDP5.1.H.264-GRP\n👤 50 💾 2.9 GB ⚙️ TPB";
    const f = sourceFacts({ title, traits: traits(title) });
    expect(f).toMatchObject({ resolution: 1080, fileBytes: Math.round(2.9 * GIB), fileBytesFrom: "name", pack: false });
  });

  it("listing boundaries use the real byte count: a listed 1.9 GB (2.04 GB) is not under 2 GB", () => {
    const at = (size: string) => verdict("720p-2gb", sourceFacts({ title: `Movie.2023.720p.WEB-DL\n💾 ${size}`, traits: traits("720p") }));
    expect(at("1.86 GB").status).toBe("within"); // 1.997 GB
    expect(at("1.87 GB").status).toBe("outside"); // 2.008 GB
    expect(at("1.9 GB").reasons).toEqual(["2.04 GB is not under 2 GB"]);
  });

  it("season pack: uses the selected episode's file size when the listing names that file", () => {
    const title = "Show.S01.1080p.WEB-DL.DDP5.1.H.264-GRP\nShow.S01E03.1080p.WEB-DL.DDP5.1.H.264-GRP.mkv\n👤 25 💾 1.2 GB ⚙️ TPB";
    const f = sourceFacts({ title, traits: traits(title), season: 1, episode: 3 });
    expect(f).toMatchObject({ pack: true, fileBytes: Math.round(1.2 * GIB), packBytes: null });
    expect(verdict("720p-2gb", f).status).toBe("outside"); // 1080p
    expect(verdict("1080p-3gb", f).status).toBe("within");
  });

  it("season pack: a pack-only size is not the episode size (unknown until verified)", () => {
    const title = "Show.S01.COMPLETE.1080p.BluRay.x264-GRP\n👤 25 💾 14 GB ⚙️ TPB";
    const f = sourceFacts({ title, traits: traits(title), season: 1, episode: 3 });
    expect(f).toMatchObject({ pack: true, fileBytes: null, packBytes: 14 * GIB });
    expect(verdict("1080p-3gb", f)).toMatchObject({ status: "unknown", reasons: ["Episode file size unknown (season pack)"] });
    // A per-file size reported by the addon, then the engine's measurement, settle it.
    expect(sourceFacts({ title, traits: traits(title), season: 1, episode: 3, addonFileBytes: 1.1 * GB })).toMatchObject({ fileBytes: 1.1 * GB, fileBytesFrom: "addon" });
    const checked = sourceFacts({ title, traits: traits(title), season: 1, episode: 3, verified: { fileSize: 2.5 * GB, video: { width: 1920, height: 1080 } } });
    expect(checked).toMatchObject({ fileBytes: 2.5 * GB, fileBytesFrom: "verified", resolutionFrom: "verified" });
    expect(verdict("1080p-3gb", checked).status).toBe("within");
  });

  it("a single-episode release is not a pack", () => {
    const title = "Show.S01E03.720p.HDTV.x264-GRP\n👤 5 💾 600 MB";
    expect(sourceFacts({ title, traits: traits(title), season: 1, episode: 3 })).toMatchObject({ pack: false, fileBytes: 600 * 2 ** 20 });
  });

  it("season pack: Torrentio's file line or behaviorHints.filename makes the size the episode file's", () => {
    // Real Torrentio listings for Breaking Bad S01E03 (file lines without S01E03 in them).
    for (const title of [
      "Breaking Bad S01 Complete - 1080p ENG-ITA Multisub x264 BluRay\nEp 03 - ...And the Bag's in the River - Conseguenze Radicali.mkv\n👤 76 💾 2.33 GB ⚙️ ThePirateBay",
      "Во все тяжкие / Breaking Bad [S01-05] (2008-2013) BDRip 1080p\nS01/103 ...And the Bag's in the River.mkv\n👤 30 💾 1.55 GB ⚙️ Rutor",
    ]) {
      expect(sourceFacts({ title, traits: traits(title), season: 1, episode: 3 })).toMatchObject({ pack: true, fileBytesFrom: "name", packBytes: null });
    }
    const bare = "Breaking Bad S01 Complete 1080p BluRay\n👤 76 💾 20 GB";
    expect(sourceFacts({ title: bare, traits: traits(bare), season: 1, episode: 3 }).fileBytes).toBeNull();
    expect(sourceFacts({ title: bare, traits: traits(bare), season: 1, episode: 3, fileName: "Ep03.mkv" }).fileBytes).toBe(20 * GIB);
  });

  it("verified facts override the name", () => {
    const title = "Movie.2023.1080p.WEB-DL\n💾 2 GB";
    const f = sourceFacts({ title, traits: traits(title), verified: { fileSize: 3.4 * GB, video: { width: 3840, height: 2160 } } });
    expect(f).toMatchObject({ resolution: 2160, fileBytes: 3.4 * GB });
  });
});

describe("source types (name hints)", () => {
  it.each([
    ["Movie.2023.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD", "remux"],
    ["Movie.2023.1080p.BluRay.x264-GRP", "bdrip"],
    ["Movie.2023.1080p.BDRip.x265", "bdrip"],
    ["Movie.2023.1080p.WEB-DL.DDP5.1.H.264", "web-dl"],
    ["Movie.2023.1080p.WEBRip.x264", "webrip"],
    ["Movie.2023.1080p.WEB.h264-GRP", "web"],
    ["Movie.2024.HDCAM.x264", "cam"],
    ["Movie.2024.1080p.TS.x264", "ts"],
    ["Movie.2024.TELESYNC", "ts"],
    ["Show.S01E01.720p.HDTV.x264", "hdtv"],
    ["Movie.1999.HDTVRip.XviD", "hdtv"],
    ["Movie.1080p.x264.mkv", null],
    ["Movie.1999.REPACK.4K.HDR.DV.2160p.BDRemux.x265", "remux"],
  ])("%s → %s", (name, type) => {
    expect(parseSourceType(name)).toBe(type);
  });

  it("an explicit pixel count beats a 4K/UHD source tag", () => {
    expect(parseStreamTraits("The Matrix 1999 1080p UHD BluRay DD7 1 DV HDR x264").resolution).toBe(1080);
    expect(parseStreamTraits("The.Matrix.1999.RM.in.4K.Bluray.1080p.TrueHD").resolution).toBe(1080);
    expect(parseStreamTraits("Matrix 1999 (4K) WWW.SITE").resolution).toBe(2160);
    expect(parseStreamTraits("Movie.2023.UHD.BluRay.2160p").resolution).toBe(2160);
  });

  it("a .ts file extension is not Telesync", () => {
    expect(parseSourceType("Movie.2023.1080p.WEB-DL.ts")).toBe("web-dl");
    expect(parseStreamTraits("Movie.2023.1080p.BluRay.x264").sourceType).toBe("bdrip");
  });
});

describe("the four Playback quality presets", () => {
  it("are 720p, 1080p, 4K and 4K · No size limit; new profiles default to 720p", () => {
    expect(PROFILE_QUALITY_PRESETS.map((p) => [p.preset, p.label])).toEqual([
      ["720p", "720p"],
      ["1080p", "1080p"],
      ["4k", "4K"],
      ["4k-unlimited", "4K · No size limit"],
    ]);
    expect(DEFAULT_NEW_PROFILE_QUALITY).toBe("720p");
    expect(isProfileQualityPreset("4k-unlimited")).toBe(true);
    // Legacy values keep working but cannot be chosen again.
    expect(isProfileQualityPreset("4k-20gb")).toBe(false);
    expect(isSourceQualityPreset("4k-20gb")).toBe(true);
  });

  it.each([
    ["720p", 720, 1_899_999_999, "within"],
    ["720p", 720, 1_900_000_000, "outside"],
    ["1080p", 1080, 4_899_999_999, "within"],
    ["1080p", 1080, 4_900_000_000, "outside"],
    ["4k", 2160, 6_999_999_999, "within"],
    ["4k", 2160, 7_000_000_000, "outside"],
    ["4k-unlimited", 2160, 98 * GB, "within"],
    ["4k-unlimited", 2160, 400 * GB, "within"],
  ] as const)("%s: a %dp file of %d bytes is %s (strict under, decimal bytes)", (preset, res, bytes, expected) => {
    expect(verdict(preset, facts(res, bytes)).status).toBe(expected);
  });

  it("explains a boundary miss without rounding into the limit", () => {
    expect(verdict("720p", facts(720, 1_900_000_000)).reasons).toEqual(["1.9 GB is not under 1.9 GB"]);
    expect(verdict("720p", facts(720, 1_903_000_000)).reasons).toEqual(["1.903 GB is not under 1.9 GB"]);
    expect(verdict("1080p", facts(1080, 4_950_000_000)).reasons).toEqual(["4.95 GB is not under 4.9 GB"]);
    expect(verdict("4k", facts(2160, 7_000_000_001)).reasons).toEqual(["7.000000001 GB is not under 7 GB"]);
  });

  it("treat resolution as a ceiling: lower resolutions are always allowed", () => {
    expect(verdict("4k", facts(1080, 3 * GB)).status).toBe("within");
    expect(verdict("4k-unlimited", facts(720, 30 * GB)).status).toBe("within");
    expect(verdict("1080p", facts(720, 1 * GB)).status).toBe("within");
    expect(verdict("720p", facts(480, 1 * GB)).status).toBe("within");
    expect(verdict("720p", facts(1080, 1 * GB)).reasons).toEqual(["1080p is above 720p"]);
    expect(verdict("1080p", facts(2160, 1 * GB)).reasons).toEqual(["4K is above 1080p"]);
  });

  it("unknown facts: the unlimited tier needs no size, but still needs a resolution", () => {
    expect(verdict("4k-unlimited", facts(2160, null)).status).toBe("within");
    expect(verdict("4k-unlimited", facts(null, 98 * GB))).toMatchObject({ status: "unknown", missing: ["resolution"] });
    expect(verdict("720p", facts(720, null))).toMatchObject({ status: "unknown", missing: ["size"] });
  });

  it("season packs: the episode file counts, not the pack (listed in binary units)", () => {
    const named = sourceFacts({ title: "Show.S01.1080p.WEB-DL\nShow.S01E03.1080p.WEB-DL.mkv\n💾 4.5 GB", traits: { resolution: 1080 }, season: 1, episode: 3 });
    // 4.5 GiB = 4.83 GB: under 4.9 GB.
    expect(named.fileBytes).toBe(Math.round(4.5 * GIB));
    expect(evaluateLimits(named, sourceQualityLimits("1080p")).status).toBe("within");
    const packOnly = sourceFacts({ title: "Show.Season.1.1080p.WEB-DL\n💾 40 GB", traits: { resolution: 1080 }, season: 1, episode: 3 });
    expect(packOnly).toMatchObject({ pack: true, fileBytes: null, packBytes: Math.round(40 * GIB) });
    expect(evaluateLimits(packOnly, sourceQualityLimits("1080p")).status).toBe("unknown");
  });

  it("summarize the limit for viewers in one short line", () => {
    expect(autoPickSummary(sourceQualityLimits("720p"))).toBe("Auto picks up to 720p.");
    expect(autoPickSummary(sourceQualityLimits("4k-unlimited"))).toBe("Auto picks up to 4K.");
    expect(autoPickSummary(sourceQualityLimits("current"))).toBe("Auto picks the best video available.");
  });
});
