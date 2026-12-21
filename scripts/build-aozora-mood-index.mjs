#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";

const DEFAULT_OUTPUT = resolve(dirname(fileURLToPath(import.meta.url)), "../data/aozora-mood-index.json.br");
const USAGE =
  "usage: node scripts/build-aozora-mood-index.mjs --input <sqlite-path> [--output <path>] [--expected-sha256 <hex>]\n" +
  "       (or set AOZORA_STRUCTURED_SQLITE)";

const CANONICAL_TIERS = new Set([
  "canonical_sonnet_web500_and_ios",
  "canonical_sonnet_web500",
  "canonical_curated_ios",
]);

const FORBIDDEN_RAW_TOKENS = [
  "draft_opening_hook",
  "draft_reading_feel_note",
  "draft_unverified_prose",
  "evidence_quote",
  "qa_flags",
  "haiku_draft",
  "quarantined",
];

function parseArgs(argv) {
  let input = process.env.AOZORA_STRUCTURED_SQLITE || "";
  let output = DEFAULT_OUTPUT;
  let expectedSha256;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--input" && argv[i + 1]) input = argv[++i];
    else if (arg === "--output" && argv[i + 1]) output = argv[++i];
    else if (arg === "--expected-sha256" && argv[i + 1]) expectedSha256 = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.error(USAGE);
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${arg}\n${USAGE}`);
      process.exit(2);
    }
  }
  if (!input.trim()) {
    console.error(`Missing required input SQLite path.\n${USAGE}`);
    process.exit(2);
  }
  return { input, output, expectedSha256 };
}

function parseJsonArray(raw, fieldName, workId) {
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error(`Expected string[] for ${fieldName} on work_id=${workId}`);
  }
  return parsed;
}

function main() {
  const { input, output, expectedSha256 } = parseArgs(process.argv.slice(2));
  const sqliteBytes = readFileSync(input);
  const sourceSha256 = createHash("sha256").update(sqliteBytes).digest("hex");
  if (expectedSha256 && sourceSha256 !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${input}: expected ${expectedSha256}, got ${sourceSha256}`);
  }

  const db = new DatabaseSync(input, { readOnly: true });
  try {
    const metaRows = db.prepare("SELECT key, value FROM metadata").all();
    const meta = Object.fromEntries(metaRows.map((r) => [String(r.key), String(r.value)]));
    const schemaVersion = meta.schema_version;
    const taxonomyVersion = meta.taxonomy_version;
    if (!schemaVersion || !taxonomyVersion) {
      throw new Error("Missing schema_version or taxonomy_version in metadata table");
    }

    const totalCount = Number(db.prepare("SELECT COUNT(*) AS c FROM works").get().c);
    const quarantinedCount = Number(
      db.prepare("SELECT COUNT(*) AS c FROM works WHERE qa_status = 'quarantined'").get().c,
    );

    const rows = db
      .prepare(
        `SELECT
          work_id,
          final_rank,
          selection_tier,
          title,
          subtitle,
          author,
          authors_json,
          card_url,
          html_url,
          char_count,
          reading_minutes,
          reading_time_bucket,
          primary_mood,
          secondary_mood,
          season,
          prose_tier,
          canonical_synopsis,
          canonical_highlights_json,
          deterministic_tags_json,
          reading_feel_tags_json,
          recommended_tags_json,
          themes_json,
          refinements_json
        FROM works
        WHERE qa_status = 'clean'
        ORDER BY final_rank ASC, work_id ASC`,
      )
      .all();

    if (rows.length + quarantinedCount !== totalCount) {
      throw new Error(
        `Unexpected qa_status breakdown: clean=${rows.length}, quarantined=${quarantinedCount}, total=${totalCount}`,
      );
    }

    const seenIds = new Set();
    let canonicalSynopsisCount = 0;
    let canonicalHighlightsCount = 0;

    const works = rows.map((row) => {
      const workId = String(row.work_id);
      if (!/^\d{6}$/.test(workId)) throw new Error(`Invalid work_id: ${workId}`);
      if (seenIds.has(workId)) throw new Error(`Duplicate work_id: ${workId}`);
      seenIds.add(workId);

      const cardUrl = String(row.card_url ?? "");
      const htmlUrl = String(row.html_url ?? "");
      if (!cardUrl.startsWith("https://www.aozora.gr.jp/")) {
        throw new Error(`Invalid card_url for ${workId}: ${cardUrl}`);
      }
      if (!htmlUrl.startsWith("https://www.aozora.gr.jp/")) {
        throw new Error(`Invalid html_url for ${workId}: ${htmlUrl}`);
      }

      const rawProseTier = String(row.prose_tier);
      const isCanonical = CANONICAL_TIERS.has(rawProseTier);
      let canonicalSynopsis = null;
      let canonicalHighlights = null;

      if (isCanonical) {
        if (typeof row.canonical_synopsis !== "string" || row.canonical_synopsis.trim().length === 0) {
          throw new Error(`Canonical work ${workId} (${rawProseTier}) is missing canonical_synopsis`);
        }
        canonicalSynopsis = row.canonical_synopsis;
        canonicalSynopsisCount++;
        const parsedHighlights = row.canonical_highlights_json
          ? parseJsonArray(String(row.canonical_highlights_json), "canonical_highlights_json", workId)
          : [];
        if (parsedHighlights.length > 0) {
          canonicalHighlights = parsedHighlights;
          canonicalHighlightsCount++;
        }
      }

      const authors = parseJsonArray(String(row.authors_json), "authors_json", workId);
      const subtitle =
        typeof row.subtitle === "string" && row.subtitle.trim().length > 0 ? row.subtitle : null;

      return {
        work_id: workId,
        final_rank: Number(row.final_rank),
        selection_tier: Number(row.selection_tier),
        title: String(row.title),
        subtitle,
        author: String(row.author),
        authors,
        reading_minutes: Number(row.reading_minutes),
        reading_time_bucket: String(row.reading_time_bucket),
        char_count: Number(row.char_count),
        primary_mood: row.primary_mood ? String(row.primary_mood) : null,
        secondary_mood: row.secondary_mood ? String(row.secondary_mood) : null,
        refinements: parseJsonArray(String(row.refinements_json), "refinements_json", workId),
        season: row.season ? String(row.season) : null,
        themes: parseJsonArray(String(row.themes_json), "themes_json", workId),
        reading_feel_tags: parseJsonArray(String(row.reading_feel_tags_json), "reading_feel_tags_json", workId),
        deterministic_tags: parseJsonArray(String(row.deterministic_tags_json), "deterministic_tags_json", workId),
        recommended_tags: parseJsonArray(String(row.recommended_tags_json), "recommended_tags_json", workId),
        prose_tier: isCanonical ? rawProseTier : "metadata_only",
        has_canonical_synopsis: isCanonical,
        canonical_synopsis: canonicalSynopsis,
        canonical_highlights: canonicalHighlights,
        card_url: cardUrl,
        html_url: htmlUrl,
      };
    });

    const payload = {
      schema_version: schemaVersion,
      taxonomy_version: taxonomyVersion,
      source_sha256: sourceSha256,
      clean_works_count: works.length,
      canonical_synopsis_count: canonicalSynopsisCount,
      unverified_drafts_excluded: true,
      quarantined_excluded: quarantinedCount,
      works,
    };

    const jsonText = JSON.stringify(payload);
    for (const token of FORBIDDEN_RAW_TOKENS) {
      if (jsonText.includes(`"${token}"`)) {
        throw new Error(`Forbidden token "${token}" detected in exported JSON`);
      }
    }

    const rawBuf = Buffer.from(jsonText, "utf8");
    const brBuf = brotliCompressSync(rawBuf, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      },
    });

    // Verify lossless round-trip before writing.
    const roundTrip = brotliDecompressSync(brBuf, { maxOutputLength: 16 * 1024 * 1024 });
    if (!roundTrip.equals(rawBuf)) {
      throw new Error("Brotli round-trip verification failed");
    }

    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, brBuf);

    const outSha256 = createHash("sha256").update(brBuf).digest("hex");
    console.log(
      JSON.stringify(
        {
          output,
          source_sha256: sourceSha256,
          output_sha256: outSha256,
          clean_works_count: works.length,
          canonical_synopsis_count: canonicalSynopsisCount,
          canonical_highlights_count: canonicalHighlightsCount,
          quarantined_excluded: quarantinedCount,
          raw_bytes: rawBuf.length,
          brotli_bytes: brBuf.length,
        },
        null,
        2,
      ),
    );
  } finally {
    db.close();
  }
}

main();
