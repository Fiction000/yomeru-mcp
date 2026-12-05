import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parse } from "csv-parse/sync";
import { cacheDir, politeFetch, type Fetcher } from "../http.js";
import { authorsOverlap, coreTitle, sameTitle } from "../normalize.js";
import type { ReadOption } from "../types.js";

/** The pglaf mirror stays up when www.gutenberg.org is down for maintenance. */
const CATALOG_URLS = [
  "https://gutenberg.pglaf.org/cache/epub/feeds/pg_catalog.csv.gz",
  "https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz",
];
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** The real catalogue expands to about 20 MB; anything far larger is not the catalogue. */
const MAX_CSV_BYTES = 200 * 1024 * 1024;
const gunzipCapped = (b: Buffer) => gunzipSync(b, { maxOutputLength: MAX_CSV_BYTES }).toString("utf8");
export const GUTENBERG_ATTRIBUTION = "Public-domain texts: Project Gutenberg (https://www.gutenberg.org/)";

export type Jurisdiction = "JP" | "US";

export interface Person {
  name: string;
  deathYear?: number;
  role: "author" | "translator" | "other";
}

export interface PgBook {
  id: string;
  title: string;
  lang: string;
  people: Person[];
}

/**
 * For anyone who died by 1957, Japan's old 50-year term and the longest wartime
 * extension for some Allied-nation authors (about 10.5 years) both ran out before
 * the move to 70 years at the end of 2018, which was not retroactive.
 */
export const JP_SAFE_DEATH_YEAR = 1957;

export function parsePeople(field: string): Person[] {
  return field
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const role = /\[Translator\]/.test(s) ? "translator" : /\[[^\]]+\]/.test(s) ? "other" : "author";
      const clean = s.replace(/\[[^\]]+\]/g, "").trim();
      const dates = clean.match(/,\s*([^,]*\d[^,]*)$/)?.[1];
      const name = dates ? clean.slice(0, clean.lastIndexOf(",")).trim() : clean;
      let deathYear: number | undefined;
      if (dates) {
        const m = dates.match(/-\s*(\d{1,4})\??\s*(BCE)?\s*$/);
        if (m) deathYear = m[2] ? -Number(m[1]) : Number(m[1]);
      }
      return { name, deathYear, role };
    });
}

export function parseCatalog(csv: string): PgBook[] {
  const rows = parse(csv, { columns: true, relax_quotes: true, skip_empty_lines: true }) as Record<string, string>[];
  return rows
    .filter((r) => r["Type"] === "Text")
    .map((r) => ({
      id: r["Text#"]!,
      title: (r["Title"] ?? "").replace(/\s*\n\s*/g, " "),
      lang: r["Language"] ?? "",
      people: parsePeople(r["Authors"] ?? ""),
    }));
}

export function freeIn(b: PgBook, j: Jurisdiction): { ok: boolean; basis: string } {
  if (j === "US") return { ok: true, basis: "Free on Project Gutenberg (public domain in the US)" };
  const relevant = b.people.filter((p) => p.role !== "other");
  if (relevant.length === 0 || relevant.some((p) => p.deathYear === undefined || p.deathYear > JP_SAFE_DEATH_YEAR)) {
    return { ok: false, basis: "Public domain in the US; Japanese copyright status not established" };
  }
  return { ok: true, basis: `Public domain in the US, and every author and translator died by ${JP_SAFE_DEATH_YEAR}, so also expired in Japan` };
}

export function indexCatalog(books: PgBook[]): Map<string, PgBook[]> {
  const idx = new Map<string, PgBook[]>();
  for (const b of books) {
    const k = coreTitle(b.title);
    if (k) idx.set(k, [...(idx.get(k) ?? []), b]);
  }
  return idx;
}

export function matchGutenberg(
  idx: Map<string, PgBook[]>,
  title: string,
  authors: string[],
  j: Jurisdiction,
  fetchedAt: string,
): { options: ReadOption[]; usOnly: string[] } {
  const options: ReadOption[] = [];
  const usOnly: string[] = [];
  for (const b of idx.get(coreTitle(title)) ?? []) {
    if (!sameTitle(b.title, title)) continue;
    if (!authorsOverlap(authors, b.people.filter((p) => p.role === "author").map((p) => p.name))) continue;
    const url = `https://www.gutenberg.org/ebooks/${b.id}`;
    const v = freeIn(b, j);
    if (!v.ok) {
      usOnly.push(url);
      continue;
    }
    options.push({
      kind: "public_domain",
      title: b.title,
      lang: b.lang.split(";")[0] === "en" ? "en" : b.lang.includes("ja") ? "ja" : "other",
      url,
      formats: ["epub", "kindle", "html", "text"],
      source: "gutenberg",
      basis: v.basis,
      fetchedAt,
    });
  }
  return { options, usOnly };
}

export interface Catalogue {
  index: Map<string, PgBook[]>;
  /** When this copy of the catalogue was downloaded. */
  fetchedAt: string;
  /** The copy is older than a week and a newer one could not be had. Its misses are unknowns. */
  stale: boolean;
}

/** How long a lookup waits for a refresh before it settles for the older copy on disk. */
export const STALE_GRACE_MS = 10_000;
/** After a failed refresh, the older copy is served this long before the next attempt. */
const RETRY_AFTER_MS = 10 * 60 * 1000;

const catalogue = (csv: string, fetchedAt: Date, stale: boolean): Catalogue => ({
  index: indexCatalog(parseCatalog(csv)),
  fetchedAt: fetchedAt.toISOString(),
  stale,
});

async function readCache(file: string): Promise<{ csv: string; savedAt: Date } | undefined> {
  try {
    const { mtime } = await stat(file);
    return { csv: gunzipCapped(await readFile(file)), savedAt: mtime };
  } catch {
    return undefined;
  }
}

async function download(f: Fetcher, file: string): Promise<Catalogue> {
  let lastErr: unknown;
  for (const url of CATALOG_URLS) {
    try {
      const res = await f(url, { timeoutMs: 90000 });
      const gz = Buffer.from(await res.arrayBuffer());
      const csv = gunzipCapped(gz);
      if (!csv.startsWith("Text#")) throw new Error(`unexpected catalog from ${new URL(url).host}`);
      await mkdir(cacheDir(), { recursive: true });
      // Replace the old copy in one step, so a crash cannot destroy the fallback.
      const part = `${file}.${process.pid}.tmp`;
      await writeFile(part, gz);
      await rename(part, file);
      return catalogue(csv, new Date(), false);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

/** Resolves to the catalogue to use now and, when that is the old copy, the refresh behind it. */
async function fetchCatalog(f: Fetcher, graceMs: number): Promise<{ now: Catalogue; refresh?: Promise<Catalogue> }> {
  const file = join(cacheDir(), "pg_catalog.csv.gz");
  const cached = await readCache(file);
  if (cached && Date.now() - cached.savedAt.getTime() < MAX_AGE_MS) return { now: catalogue(cached.csv, cached.savedAt, false) };
  const refresh = download(f, file);
  if (!cached) return { now: await refresh };
  let timer: NodeJS.Timeout | undefined;
  const fresh = await Promise.race([
    refresh.catch(() => undefined),
    new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), graceMs))),
  ]);
  clearTimeout(timer);
  return fresh ? { now: fresh } : { now: catalogue(cached.csv, cached.savedAt, true), refresh };
}

let loaded: Promise<Catalogue> | undefined;
let retryAt = Infinity;

export function loadGutenberg(f: Fetcher = politeFetch, graceMs = STALE_GRACE_MS): Promise<Catalogue> {
  if (!loaded || Date.now() >= retryAt) {
    retryAt = Infinity;
    loaded = fetchCatalog(f, graceMs).then(({ now, refresh }) => {
      refresh?.then(
        (fresh) => (loaded = Promise.resolve(fresh)),
        () => (retryAt = Date.now() + RETRY_AFTER_MS),
      );
      return now;
    });
    loaded.catch(() => (loaded = undefined));
  }
  return loaded;
}
