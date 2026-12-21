import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { z } from "zod";
import { AOZORA_ATTRIBUTION } from "./aozora.js";

/** Upper bound for decompressing the bundled index (real payload is ~2.8 MB). */
export const MAX_INDEX_BYTES = 16 * 1024 * 1024;

export const MOODS = ["quiet", "wonder", "afterglow", "humor", "mystery"] as const;
export type Mood = (typeof MOODS)[number];

export const REFINEMENTS = [
  "quietPoetic",
  "quietReflective",
  "quietNature",
  "wonderFantasy",
  "wonderUneasy",
  "wonderFairyTale",
  "afterglowWarmth",
  "afterglowBittersweet",
  "afterglowLanguage",
  "humorVoice",
  "humorAnimals",
  "humorSatire",
  "mysteryTestimony",
  "mysteryLetters",
  "mysteryMindGames",
] as const;
export type Refinement = (typeof REFINEMENTS)[number];

export const SEASONS = ["spring", "summer", "autumn", "winter"] as const;
export type Season = (typeof SEASONS)[number];

export const THEMES = [
  "horror",
  "romance",
  "mystery",
  "fantasy",
  "adventure",
  "human-drama",
  "youth",
  "humor",
  "history",
] as const;
export type Theme = (typeof THEMES)[number];

export const READING_TIME_BUCKETS = ["short", "medium", "long"] as const;
export type ReadingTimeBucket = (typeof READING_TIME_BUCKETS)[number];

export type ProseTier =
  | "canonical_sonnet_web500_and_ios"
  | "canonical_sonnet_web500"
  | "canonical_curated_ios"
  | "metadata_only";

export const DISCOVER_AOZORA_INPUT_SCHEMA = z.strictObject({
  mood: z.enum(MOODS).optional().describe("Reading mood; matches primary_mood or secondary_mood (primary ranked first)"),
  refinement: z.enum(REFINEMENTS).optional().describe("Fine-grained mood refinement tag"),
  season: z.enum(SEASONS).optional().describe("Season of the work's setting"),
  theme: z.enum(THEMES).optional().describe("Primary genre/theme tag"),
  reading_time_bucket: z.enum(READING_TIME_BUCKETS).optional().describe("Reading length bucket: short (<=15m), medium (16-30m), long (>=31m)"),
  min_minutes: z.number().int().min(1).max(10000).optional().describe("Minimum estimated reading time in minutes"),
  max_minutes: z.number().int().min(1).max(10000).optional().describe("Maximum estimated reading time in minutes"),
  query: z.string().trim().min(1).max(200).optional().describe("Japanese or keyword search (NFKC case-folded multi-term AND across title, subtitle, author, tags, themes, and verified synopsis)"),
  verified_synopsis_only: z.boolean().optional().describe("When true, return only works with a verified canonical synopsis (583 works); defaults to false"),
  limit: z.number().int().min(1).max(50).optional().describe("Maximum number of works to return (1-50, default 10)"),
});

export type DiscoverAozoraInput = z.infer<typeof DISCOVER_AOZORA_INPUT_SCHEMA>;

export interface StoredAozoraMoodWork {
  work_id: string;
  final_rank: number;
  selection_tier: number;
  title: string;
  subtitle: string | null;
  author: string;
  authors: string[];
  reading_minutes: number;
  reading_time_bucket: ReadingTimeBucket;
  char_count: number;
  primary_mood: Mood | null;
  secondary_mood: Mood | null;
  refinements: Refinement[];
  season: Season | null;
  themes: Theme[];
  reading_feel_tags: string[];
  deterministic_tags: string[];
  recommended_tags: string[];
  prose_tier: ProseTier;
  has_canonical_synopsis: boolean;
  canonical_synopsis: string | null;
  canonical_highlights: string[] | null;
  card_url: string;
  html_url: string;
}

export interface AozoraMoodDatasetMeta {
  schema_version: string;
  taxonomy_version: string;
  source_sha256: string;
  clean_works_count: number;
  canonical_synopsis_count: number;
  unverified_drafts_excluded: boolean;
  quarantined_excluded: number;
}

export interface StoredAozoraMoodIndex extends AozoraMoodDatasetMeta {
  works: StoredAozoraMoodWork[];
}

export interface DiscoverAozoraWorkResult {
  work_id: string;
  title: string;
  subtitle: string | null;
  author: string;
  reading_minutes: number;
  reading_time_bucket: ReadingTimeBucket;
  char_count: number;
  primary_mood: Mood | null;
  secondary_mood: Mood | null;
  refinements: Refinement[];
  season: Season | null;
  themes: Theme[];
  reading_feel_tags: string[];
  deterministic_tags: string[];
  recommended_tags: string[];
  prose_tier: ProseTier;
  has_canonical_synopsis: boolean;
  canonical_synopsis: string | null;
  canonical_highlights: string[] | null;
  card_url: string;
  html_url: string;
}

export interface DiscoverAozoraResponse {
  filters: {
    mood?: Mood;
    refinement?: Refinement;
    season?: Season;
    theme?: Theme;
    reading_time_bucket?: ReadingTimeBucket;
    min_minutes?: number;
    max_minutes?: number;
    query?: string;
    verified_synopsis_only: boolean;
    limit: number;
  };
  dataset: AozoraMoodDatasetMeta;
  total_matches: number;
  returned_count: number;
  results: DiscoverAozoraWorkResult[];
  next_step_hint: string;
  attribution: string[];
}

export type DiscoverAozoraOutcome =
  | { ok: true; value: DiscoverAozoraResponse }
  | { ok: false; error: string };

interface PreparedWork {
  work: StoredAozoraMoodWork;
  titleNorm: string;
  titleCompact: string;
  subtitleNorm: string;
  authorNorms: string[];
  authorCompacts: string[];
  tagNorms: string[];
  synopsisNorm: string;
}

interface LoadedMoodIndex {
  meta: AozoraMoodDatasetMeta;
  works: PreparedWork[];
}

const INDEX_URL = new URL("../../data/aozora-mood-index.json.br", import.meta.url);
const DEFAULT_LIMIT = 10;

let cached: LoadedMoodIndex | undefined;

export function normalizeQueryText(s: string): string {
  return s.normalize("NFKC").toLowerCase().trim();
}

function compactSpaces(s: string): string {
  return s.replace(/\s+/g, "");
}

function prepareWork(work: StoredAozoraMoodWork): PreparedWork {
  const titleNorm = normalizeQueryText(work.title);
  const subtitleNorm = work.subtitle ? normalizeQueryText(work.subtitle) : "";
  const authorSet = new Set<string>([work.author, ...work.authors].map(normalizeQueryText).filter(Boolean));
  const authorNorms = [...authorSet];
  const tagSet = new Set<string>(
    [...work.reading_feel_tags, ...work.deterministic_tags, ...work.recommended_tags, ...work.themes]
      .map(normalizeQueryText)
      .filter(Boolean),
  );
  return {
    work,
    titleNorm,
    titleCompact: compactSpaces(titleNorm),
    subtitleNorm,
    authorNorms,
    authorCompacts: authorNorms.map(compactSpaces),
    tagNorms: [...tagSet],
    synopsisNorm: work.canonical_synopsis ? normalizeQueryText(work.canonical_synopsis) : "",
  };
}

export function isAozoraMoodIndexLoaded(): boolean {
  return cached !== undefined;
}

export function loadRawAozoraMoodIndex(): StoredAozoraMoodIndex {
  const compressed = readFileSync(INDEX_URL);
  const json = brotliDecompressSync(compressed, { maxOutputLength: MAX_INDEX_BYTES }).toString("utf8");
  return JSON.parse(json) as StoredAozoraMoodIndex;
}

export function loadAozoraMoodIndex(): LoadedMoodIndex {
  if (!cached) {
    const raw = loadRawAozoraMoodIndex();
    cached = {
      meta: {
        schema_version: raw.schema_version,
        taxonomy_version: raw.taxonomy_version,
        source_sha256: raw.source_sha256,
        clean_works_count: raw.clean_works_count,
        canonical_synopsis_count: raw.canonical_synopsis_count,
        unverified_drafts_excluded: raw.unverified_drafts_excluded,
        quarantined_excluded: raw.quarantined_excluded,
      },
      works: raw.works.map(prepareWork),
    };
  }
  return cached;
}

/**
 * Multi-term AND query scorer with strict tier hierarchy:
 * exact title/author > title/author substring > tags/themes > canonical_synopsis.
 * Returns undefined when any term fails to match all searchable fields.
 */
function scoreQuery(p: PreparedWork, qNorm: string, qCompact: string, terms: string[]): number | undefined {
  let termScore = 0;
  for (const term of terms) {
    const inTitleOrAuthor =
      p.titleNorm.includes(term) ||
      p.titleCompact.includes(term) ||
      p.authorNorms.some((a) => a.includes(term)) ||
      p.authorCompacts.some((a) => a.includes(term));
    if (inTitleOrAuthor) {
      termScore += 120;
      continue;
    }
    if (p.subtitleNorm && p.subtitleNorm.includes(term)) {
      termScore += 100;
      continue;
    }
    const exactTag = p.tagNorms.some((t) => t === term);
    if (exactTag) {
      termScore += 15;
      continue;
    }
    const subTag = p.tagNorms.some((t) => t.includes(term));
    if (subTag) {
      termScore += 10;
      continue;
    }
    if (p.synopsisNorm && p.synopsisNorm.includes(term)) {
      termScore += 1;
      continue;
    }
    return undefined;
  }

  const exactTitleOrAuthor =
    p.titleNorm === qNorm ||
    p.titleCompact === qCompact ||
    p.authorNorms.some((a) => a === qNorm) ||
    p.authorCompacts.some((a) => a === qCompact);

  return (exactTitleOrAuthor ? 10_000 : 0) + termScore;
}

function toResult(w: StoredAozoraMoodWork): DiscoverAozoraWorkResult {
  return {
    work_id: w.work_id,
    title: w.title,
    subtitle: w.subtitle,
    author: w.author,
    reading_minutes: w.reading_minutes,
    reading_time_bucket: w.reading_time_bucket,
    char_count: w.char_count,
    primary_mood: w.primary_mood,
    secondary_mood: w.secondary_mood,
    refinements: w.refinements,
    season: w.season,
    themes: w.themes,
    reading_feel_tags: w.reading_feel_tags,
    deterministic_tags: w.deterministic_tags,
    recommended_tags: w.recommended_tags,
    prose_tier: w.prose_tier,
    has_canonical_synopsis: w.has_canonical_synopsis,
    canonical_synopsis: w.canonical_synopsis,
    canonical_highlights: w.canonical_highlights,
    card_url: w.card_url,
    html_url: w.html_url,
  };
}

export function discoverAozoraByMood(input: DiscoverAozoraInput): DiscoverAozoraOutcome {
  if (input.min_minutes !== undefined && input.max_minutes !== undefined && input.min_minutes > input.max_minutes) {
    return {
      ok: false,
      error: "Invalid range: min_minutes must be less than or equal to max_minutes.",
    };
  }

  const index = loadAozoraMoodIndex();
  const limit = input.limit ?? DEFAULT_LIMIT;
  const verifiedOnly = input.verified_synopsis_only ?? false;
  const normalizedQuery = input.query !== undefined ? normalizeQueryText(input.query) || undefined : undefined;
  const queryTerms = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : undefined;
  const queryCompact = normalizedQuery ? compactSpaces(normalizedQuery) : undefined;

  const matched: Array<{ work: StoredAozoraMoodWork; score: number }> = [];

  for (const p of index.works) {
    const w = p.work;
    if (input.mood !== undefined && w.primary_mood !== input.mood && w.secondary_mood !== input.mood) continue;
    if (input.refinement !== undefined && !w.refinements.includes(input.refinement)) continue;
    if (input.season !== undefined && w.season !== input.season) continue;
    if (input.theme !== undefined && !w.themes.includes(input.theme)) continue;
    if (input.reading_time_bucket !== undefined && w.reading_time_bucket !== input.reading_time_bucket) continue;
    if (input.min_minutes !== undefined && w.reading_minutes < input.min_minutes) continue;
    if (input.max_minutes !== undefined && w.reading_minutes > input.max_minutes) continue;
    if (verifiedOnly && !w.has_canonical_synopsis) continue;

    let score = 0;
    if (normalizedQuery && queryCompact && queryTerms && queryTerms.length > 0) {
      const s = scoreQuery(p, normalizedQuery, queryCompact, queryTerms);
      if (s === undefined) continue;
      score = s;
    }
    matched.push({ work: w, score });
  }

  matched.sort((a, b) => {
    if (normalizedQuery && b.score !== a.score) return b.score - a.score;
    if (input.mood !== undefined) {
      const aPrimary = a.work.primary_mood === input.mood ? 1 : 0;
      const bPrimary = b.work.primary_mood === input.mood ? 1 : 0;
      if (bPrimary !== aPrimary) return bPrimary - aPrimary;
    }
    if (a.work.selection_tier !== b.work.selection_tier) return a.work.selection_tier - b.work.selection_tier;
    const aSyn = a.work.has_canonical_synopsis ? 1 : 0;
    const bSyn = b.work.has_canonical_synopsis ? 1 : 0;
    if (bSyn !== aSyn) return bSyn - aSyn;
    if (a.work.final_rank !== b.work.final_rank) return a.work.final_rank - b.work.final_rank;
    return a.work.work_id < b.work.work_id ? -1 : a.work.work_id > b.work.work_id ? 1 : 0;
  });

  const results = matched.slice(0, limit).map((m) => toResult(m.work));
  const filters: DiscoverAozoraResponse["filters"] = {
    ...(input.mood !== undefined ? { mood: input.mood } : {}),
    ...(input.refinement !== undefined ? { refinement: input.refinement } : {}),
    ...(input.season !== undefined ? { season: input.season } : {}),
    ...(input.theme !== undefined ? { theme: input.theme } : {}),
    ...(input.reading_time_bucket !== undefined ? { reading_time_bucket: input.reading_time_bucket } : {}),
    ...(input.min_minutes !== undefined ? { min_minutes: input.min_minutes } : {}),
    ...(input.max_minutes !== undefined ? { max_minutes: input.max_minutes } : {}),
    ...(normalizedQuery !== undefined ? { query: normalizedQuery } : {}),
    verified_synopsis_only: verifiedOnly,
    limit,
  };

  return {
    ok: true,
    value: {
      filters,
      dataset: index.meta,
      total_matches: matched.length,
      returned_count: results.length,
      results,
      next_step_hint:
        "Open html_url or card_url directly to read free on Aozora Bunko, or pass title and author to find_reading_options to check owned copies, NDL digitized editions, and local library availability.",
      attribution: [
        AOZORA_ATTRIBUTION,
        `Structured mood, season, theme, and reading-time taxonomy: Kotori (${index.meta.taxonomy_version})`,
      ],
    },
  };
}
