import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { AOZORA_ATTRIBUTION } from "../src/sources/aozora.js";
import {
  DISCOVER_AOZORA_INPUT_SCHEMA,
  MAX_INDEX_BYTES,
  discoverAozoraByMood,
  loadRawAozoraMoodIndex,
} from "../src/sources/aozoraMood.js";

const EXPECTED_SOURCE_SHA256 = "1bb460d226502bb446d6b911dac69a0ba41dd3294b884ab31c0e526609375111";
const CANONICAL_TIERS = new Set([
  "canonical_sonnet_web500_and_ios",
  "canonical_sonnet_web500",
  "canonical_curated_ios",
]);
const EXPECTED_RESULT_KEYS = [
  "work_id",
  "title",
  "subtitle",
  "author",
  "reading_minutes",
  "reading_time_bucket",
  "char_count",
  "primary_mood",
  "secondary_mood",
  "refinements",
  "season",
  "themes",
  "reading_feel_tags",
  "deterministic_tags",
  "recommended_tags",
  "prose_tier",
  "has_canonical_synopsis",
  "canonical_synopsis",
  "canonical_highlights",
  "card_url",
  "html_url",
].sort();

describe("bundled aozora-mood-index.json.br integrity", () => {
  const brPath = new URL("../data/aozora-mood-index.json.br", import.meta.url);
  const rawJson = brotliDecompressSync(readFileSync(brPath), { maxOutputLength: MAX_INDEX_BYTES }).toString("utf8");
  const index = loadRawAozoraMoodIndex();

  it("enforces exact counts, source provenance, and excludes all quarantined rows and unverified draft prose", () => {
    expect(index.schema_version).toBe("kotori-aozora-top3000/v1");
    expect(index.taxonomy_version).toBe("kotori-reading-mood/2.8.0");
    expect(index.source_sha256).toBe(EXPECTED_SOURCE_SHA256);
    expect(index.clean_works_count).toBe(2986);
    expect(index.canonical_synopsis_count).toBe(583);
    expect(index.unverified_drafts_excluded).toBe(true);
    expect(index.quarantined_excluded).toBe(14);
    expect(index.works).toHaveLength(2986);

    for (const forbidden of [
      '"draft_opening_hook"',
      '"draft_reading_feel_note"',
      '"draft_unverified_prose"',
      '"evidence_quote"',
      '"qa_flags"',
      '"qa_flags_json"',
      '"haiku_draft"',
      '"quarantined"',
    ]) {
      expect(rawJson).not.toContain(forbidden);
    }

    const ids = new Set<string>();
    let canonicalCount = 0;
    let highlightsCount = 0;
    let metadataOnlyCount = 0;

    for (const w of index.works) {
      expect(w.work_id).toMatch(/^\d{6}$/);
      expect(ids.has(w.work_id)).toBe(false);
      ids.add(w.work_id);

      expect(w.card_url.startsWith("https://www.aozora.gr.jp/")).toBe(true);
      expect(w.html_url.startsWith("https://www.aozora.gr.jp/")).toBe(true);

      const keys = Object.keys(w);
      expect(keys.some((k) => k.startsWith("draft_") || k === "evidence_quote" || k.startsWith("qa_"))).toBe(false);

      if (CANONICAL_TIERS.has(w.prose_tier)) {
        canonicalCount++;
        expect(w.has_canonical_synopsis).toBe(true);
        expect(typeof w.canonical_synopsis).toBe("string");
        expect((w.canonical_synopsis ?? "").trim().length).toBeGreaterThan(0);
        if (w.canonical_highlights !== null) {
          expect(Array.isArray(w.canonical_highlights)).toBe(true);
          expect(w.canonical_highlights.length).toBeGreaterThan(0);
          highlightsCount++;
        }
      } else {
        metadataOnlyCount++;
        expect(w.prose_tier).toBe("metadata_only");
        expect(w.has_canonical_synopsis).toBe(false);
        expect(w.canonical_synopsis).toBeNull();
        expect(w.canonical_highlights).toBeNull();
      }
    }

    expect(canonicalCount).toBe(583);
    expect(highlightsCount).toBe(572);
    expect(metadataOnlyCount).toBe(2403);
  });
});

describe("discoverAozoraByMood filtering, ranking, and query search", () => {
  it("returns default limit 10, exact result fields, attribution, and deterministic output", () => {
    const a = discoverAozoraByMood({});
    const b = discoverAozoraByMood({});
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    expect(JSON.stringify(a.value)).toBe(JSON.stringify(b.value));
    expect(a.value.total_matches).toBe(2986);
    expect(a.value.returned_count).toBe(10);
    expect(a.value.results).toHaveLength(10);
    expect(a.value.filters).toEqual({ verified_synopsis_only: false, limit: 10 });
    expect(a.value.attribution).toContain(AOZORA_ATTRIBUTION);
    expect(a.value.attribution.some((s) => s.includes("Kotori"))).toBe(true);
    expect(a.value.next_step_hint).toContain("find_reading_options");

    for (const item of a.value.results) {
      expect(Object.keys(item).sort()).toEqual(EXPECTED_RESULT_KEYS);
    }
  });

  it("matches season + mood accurately (winter + quiet = 84 works)", () => {
    const res = discoverAozoraByMood({ season: "winter", mood: "quiet", limit: 50 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.total_matches).toBe(84);
    expect(res.value.returned_count).toBe(50);
    for (const w of res.value.results) {
      expect(w.season).toBe("winter");
      expect(w.primary_mood === "quiet" || w.secondary_mood === "quiet").toBe(true);
    }
  });

  it("matches primary_mood or secondary_mood and ranks primary ahead of secondary", () => {
    const raw = loadRawAozoraMoodIndex();
    const secondaryHumor = raw.works.find((w) => w.secondary_mood === "humor" && w.primary_mood !== "humor");
    expect(secondaryHumor).toBeDefined();
    if (!secondaryHumor) return;

    // Searching by mood + exact title confirms secondary_mood works are matched.
    const secondaryHit = discoverAozoraByMood({ mood: "humor", query: secondaryHumor.title, limit: 20 });
    expect(secondaryHit.ok).toBe(true);
    if (!secondaryHit.ok) return;
    expect(secondaryHit.value.results.some((w) => w.work_id === secondaryHumor.work_id)).toBe(true);

    // Narrow to a bucket/season/theme combo that has both primary and secondary matches, or inspect mood:"afterglow" across refinement/theme.
    const secondaryAfterglow = raw.works.find(
      (w) => w.secondary_mood === "afterglow" && w.primary_mood !== "afterglow" && w.themes.length > 0,
    );
    expect(secondaryAfterglow).toBeDefined();
    if (!secondaryAfterglow) return;

    // Combine filters so total_matches <= 50 while containing both primary and secondary afterglow works.
    const mixed = discoverAozoraByMood({
      mood: "afterglow",
      theme: secondaryAfterglow.themes[0],
      min_minutes: secondaryAfterglow.reading_minutes,
      max_minutes: secondaryAfterglow.reading_minutes,
      limit: 50,
    });
    expect(mixed.ok).toBe(true);
    if (!mixed.ok) return;

    const seenPrimary = mixed.value.results.some((w) => w.primary_mood === "afterglow");
    const seenSecondary = mixed.value.results.some((w) => w.work_id === secondaryAfterglow.work_id);
    expect(seenSecondary).toBe(true);
    if (seenPrimary) {
      let sawSecondary = false;
      for (const w of mixed.value.results) {
        if (w.primary_mood !== "afterglow") sawSecondary = true;
        else expect(sawSecondary).toBe(false);
      }
    }

    // Also verify strictly across a broader mood bucket where both primary and secondary exist at the same minute range.
    const humorBroad = discoverAozoraByMood({
      mood: "humor",
      min_minutes: secondaryHumor.reading_minutes,
      max_minutes: secondaryHumor.reading_minutes,
      limit: 50,
    });
    expect(humorBroad.ok).toBe(true);
    if (!humorBroad.ok) return;
    let encounteredSecondary = false;
    for (const w of humorBroad.value.results) {
      if (w.primary_mood === "humor") {
        expect(encounteredSecondary).toBe(false);
      } else {
        expect(w.secondary_mood).toBe("humor");
        encounteredSecondary = true;
      }
    }
    expect(humorBroad.value.results.some((w) => w.primary_mood === "humor")).toBe(true);
    expect(encounteredSecondary).toBe(true);
  });

  it("filters by refinement, theme, reading_time_bucket, and minute bounds", () => {
    const refRes = discoverAozoraByMood({ refinement: "mysteryMindGames", limit: 50 });
    expect(refRes.ok).toBe(true);
    if (!refRes.ok) return;
    expect(refRes.value.total_matches).toBeGreaterThan(0);
    for (const w of refRes.value.results) expect(w.refinements).toContain("mysteryMindGames");

    const themeRes = discoverAozoraByMood({ theme: "fantasy", reading_time_bucket: "short", limit: 25 });
    expect(themeRes.ok).toBe(true);
    if (!themeRes.ok) return;
    expect(themeRes.value.total_matches).toBeGreaterThan(0);
    for (const w of themeRes.value.results) {
      expect(w.themes).toContain("fantasy");
      expect(w.reading_time_bucket).toBe("short");
    }

    const rangeRes = discoverAozoraByMood({ min_minutes: 10, max_minutes: 15, limit: 50 });
    expect(rangeRes.ok).toBe(true);
    if (!rangeRes.ok) return;
    expect(rangeRes.value.total_matches).toBeGreaterThan(0);
    for (const w of rangeRes.value.results) {
      expect(w.reading_minutes).toBeGreaterThanOrEqual(10);
      expect(w.reading_minutes).toBeLessThanOrEqual(15);
    }

    const exactMinRes = discoverAozoraByMood({ min_minutes: 12, max_minutes: 12, limit: 50 });
    expect(exactMinRes.ok).toBe(true);
    if (!exactMinRes.ok) return;
    expect(exactMinRes.value.total_matches).toBeGreaterThan(0);
    for (const w of exactMinRes.value.results) expect(w.reading_minutes).toBe(12);
  });

  it("returns an error when min_minutes exceeds max_minutes", () => {
    const res = discoverAozoraByMood({ min_minutes: 20, max_minutes: 10 });
    expect(res).toEqual({
      ok: false,
      error: "Invalid range: min_minutes must be less than or equal to max_minutes.",
    });
  });

  it("filters verified_synopsis_only to the exact 583 canonical works", () => {
    const res = discoverAozoraByMood({ verified_synopsis_only: true, limit: 20 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.total_matches).toBe(583);
    expect(res.value.returned_count).toBe(20);
    for (const w of res.value.results) {
      expect(w.has_canonical_synopsis).toBe(true);
      expect(w.canonical_synopsis).not.toBeNull();
      expect(w.prose_tier).not.toBe("metadata_only");
    }
  });

  it("returns an empty result cleanly when no work matches", () => {
    const res = discoverAozoraByMood({ query: "存在しない架空作品XYZ999999" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.total_matches).toBe(0);
    expect(res.value.returned_count).toBe(0);
    expect(res.value.results).toEqual([]);
  });

  it("supports NFKC case-folded multi-term AND query search with relevance ranking", () => {
    // Exact title ranks #1.
    const rashomon = discoverAozoraByMood({ query: "羅生門", limit: 5 });
    expect(rashomon.ok).toBe(true);
    if (!rashomon.ok) return;
    expect(rashomon.value.total_matches).toBeGreaterThanOrEqual(1);
    expect(rashomon.value.results[0]?.title).toBe("羅生門");

    // Full-width space between family and given name matches author cleanly.
    const soseki = discoverAozoraByMood({ query: "夏目　漱石", limit: 5 });
    expect(soseki.ok).toBe(true);
    if (!soseki.ok) return;
    expect(soseki.value.total_matches).toBeGreaterThan(0);
    expect(soseki.value.results[0]?.author).toContain("夏目");

    // NFKC full-width digits and Latin uppercase match deterministic_tags and themes.
    const nfkcTag = discoverAozoraByMood({ query: "１５分以内 ＨＵＭＯＲ", limit: 10 });
    expect(nfkcTag.ok).toBe(true);
    if (!nfkcTag.ok) return;
    expect(nfkcTag.value.total_matches).toBeGreaterThan(0);
    for (const w of nfkcTag.value.results) {
      expect(w.deterministic_tags).toContain("15分以内");
      expect(w.themes).toContain("humor");
    }

    // Multi-term AND narrows results strictly.
    const multi = discoverAozoraByMood({ query: "芥川 羅生門", limit: 5 });
    expect(multi.ok).toBe(true);
    if (!multi.ok) return;
    expect(multi.value.results[0]?.title).toBe("羅生門");
    expect(multi.value.results[0]?.author).toContain("芥川");

    const multiMiss = discoverAozoraByMood({ query: "芥川 存在しない語句ZZZ" });
    expect(multiMiss.ok).toBe(true);
    if (!multiMiss.ok) return;
    expect(multiMiss.value.total_matches).toBe(0);

    // Relevance tier ordering: exact title/author > title/author substring > tags/themes > canonical_synopsis.
    const moon = discoverAozoraByMood({ query: "月夜", limit: 50 });
    expect(moon.ok).toBe(true);
    if (!moon.ok) return;
    const tierOf = (w: (typeof moon.value.results)[number]) => {
      if (w.title === "月夜" || w.author === "月夜") return 0;
      if (w.title.includes("月夜") || w.author.includes("月夜") || (w.subtitle ?? "").includes("月夜")) return 1;
      if ([...w.reading_feel_tags, ...w.deterministic_tags, ...w.recommended_tags, ...w.themes].some((t) => t.includes("月夜"))) {
        return 2;
      }
      return 3;
    };
    const tiers = moon.value.results.map(tierOf);
    expect(new Set(tiers)).toEqual(new Set([0, 1, 2, 3]));
    for (let i = 1; i < tiers.length; i++) {
      expect(tiers[i]!).toBeGreaterThanOrEqual(tiers[i - 1]!);
    }
  });

  it("validates input schema strictly (rejects unknown keys, invalid enums, whitespace query, out-of-range limit)", () => {
    expect(DISCOVER_AOZORA_INPUT_SCHEMA.safeParse({ mood: "quiet", bogus: true }).success).toBe(false);
    expect(DISCOVER_AOZORA_INPUT_SCHEMA.safeParse({ mood: "angry" }).success).toBe(false);
    expect(DISCOVER_AOZORA_INPUT_SCHEMA.safeParse({ query: "   " }).success).toBe(false);
    expect(DISCOVER_AOZORA_INPUT_SCHEMA.safeParse({ limit: 51 }).success).toBe(false);
    expect(DISCOVER_AOZORA_INPUT_SCHEMA.safeParse({ limit: 0 }).success).toBe(false);
    expect(DISCOVER_AOZORA_INPUT_SCHEMA.safeParse({ min_minutes: 0 }).success).toBe(false);
    expect(DISCOVER_AOZORA_INPUT_SCHEMA.safeParse({ max_minutes: 10001 }).success).toBe(false);
    expect(DISCOVER_AOZORA_INPUT_SCHEMA.safeParse({ query: "  羅生門  " }).success).toBe(true);
  });
});
