import { HttpError, RateLimited, TooLarge } from "./http.js";
import { parseIsbnQuery } from "./isbn.js";
import { authorKeys, authorsOverlap, coreTitle, looksJapanese, sameTitle } from "./normalize.js";
import { AOZORA_ATTRIBUTION, loadAozora, matchAozora } from "./sources/aozora.js";
import { CALIL_ATTRIBUTION, CALIL_QUEUE_NOTE, calilCheck } from "./sources/calil.js";
import { GUTENBERG_ATTRIBUTION, loadGutenberg, matchGutenberg, type Jurisdiction } from "./sources/gutenberg.js";
import { NDL_ATTRIBUTION, NDL_ISBN_CAP, NDL_TITLE_CAP, NDL_TRANSLATION_CAP, ndlByIsbn, ndlByTitle, ndlTranslations } from "./sources/ndl.js";
import { NDL_DIGITAL_MAX_RECORDS, matchNdlDigital, ndlDigitalSearch } from "./sources/ndlDigital.js";
import { OL_SEARCH_CAP, OPENLIBRARY_ATTRIBUTION, olByIsbn, olSearch } from "./sources/openlibrary.js";
import { loadOwned, matchOwned } from "./sources/owned.js";
import { applyTruncation, type TruncationCheck } from "./truncation.js";
import { SOURCE_IDS, type Edition, type MatchedEdition, type NdlAccess, type ReadOption, type ReadPlan, type Recommendation, type SourceId, type SourceReport, type SourceStatus } from "./types.js";

export const OL_ORIGINAL_TITLE_CAP = 1;
export const NDL_DIGITAL_JA_TITLE_CAP = 2;
export const NDL_DIGITAL_EN_TITLE_CAP = 1;

export interface Config {
  calilAppkey?: string;
  librarySystemIds: string[];
  ownedDir?: string;
  jurisdiction: Jurisdiction;
  /** Time budget for one lookup. A source still loading when it runs out is reported as unknown. */
  deadlineMs?: number;
}

export const DEFAULT_DEADLINE_MS = 45000;
/** Node timers overflow past 2^31-1 ms; ten minutes is already far beyond any MCP client's wait. */
export const MAX_DEADLINE_MS = 600000;

export function parseDeadline(raw: string | undefined): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_DEADLINE_MS) : undefined;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    calilAppkey: env.CALIL_APPKEY || undefined,
    librarySystemIds: (env.YOMERU_LIBRARIES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    ownedDir: env.YOMERU_KINDLE_DIR || undefined,
    jurisdiction: env.YOMERU_JURISDICTION === "US" ? "US" : "JP",
    deadlineMs: parseDeadline(env.YOMERU_DEADLINE_MS),
  };
}

export interface Query {
  query: string;
  author?: string;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; report: SourceReport };

const now = () => new Date().toISOString();

class DeadlineExceeded extends Error {}

/**
 * Races a lookup against the request deadline. The lookup itself keeps running, so a
 * slow catalogue download still lands in the cache and the next request is fast.
 */
function withDeadline<T>(p: Promise<T>, deadline: number, budgetMs: number): Promise<T> {
  // Past the deadline the timer is zero, so an answer that is already there still counts.
  const left = Math.max(0, deadline - Date.now());
  const msg = `no answer within ${Math.round(budgetMs / 1000)}s; still loading in the background, ask again shortly`;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceeded(msg)), left);
  });
  p.catch(() => undefined);
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const SOURCE_ERROR_DETAIL: Record<SourceId, string> = {
  ndl: "NDL Search lookup failed; try again later",
  openlibrary: "Open Library lookup failed; try again later",
  aozora: "Aozora Bunko catalogue could not be loaded; try again later",
  gutenberg: "Project Gutenberg catalogue could not be loaded; try again later",
  ndl_digital: "NDL Digital Collections lookup failed; try again later",
  owned: "Could not read YOMERU_KINDLE_DIR; check the folder path and permissions",
  calil: "Calil library lookup failed; try again later",
};

const isTimeoutError = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
const redactSecrets = (s: string) => s.replace(/(appkey=)[^&\s"']+/gi, "$1REDACTED");

/**
 * Returns a safe, caller-facing error detail without upstream response fragments or local paths.
 * Unexpected diagnostic details are written only to stderr.
 */
export function safeSourceError(source: SourceId, error: unknown): string {
  if (error instanceof DeadlineExceeded || error instanceof RateLimited || error instanceof HttpError || error instanceof TooLarge) {
    return error.message;
  }
  const raw =
    error instanceof Error
      ? `${error.message}${error.cause !== undefined ? ` (cause: ${String(error.cause)})` : ""}`
      : String(error);
  console.error(`[yomeru-mcp] ${source}: ${redactSecrets(raw)}`);
  if (isTimeoutError(error)) return `${SOURCE_ERROR_DETAIL[source]} (timed out)`;
  return SOURCE_ERROR_DETAIL[source];
}

async function attemptRaw<T>(source: SourceId, fn: () => Promise<T>, deadline = Infinity, budgetMs = 0): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await withDeadline(fn(), deadline, budgetMs) };
  } catch (e) {
    const status = e instanceof RateLimited ? "rate_limited" : "error";
    return { ok: false, report: { source, status, fetchedAt: new Date().toISOString(), detail: safeSourceError(source, e) } };
  }
}

const UNEXPLAINED_SKIP = "not checked, and no reason was recorded; this is a bug in yomeru-mcp";
const NO_AUTHOR = "no author to confirm a match; pass `author`";

/** No complete answer from a source that bears on the work. */
const isUnchecked = (r: SourceReport) => r.status !== "found" && r.status !== "not_found" && r.applicable !== false;

/**
 * Collapses several lookups per source into one report. Any failed lookup wins,
 * because a partial answer must not read as a complete "not found". A source
 * with no lookup is reported as skipped, so none can drop out of the answer.
 */
class Ledger {
  private bySource = new Map<SourceId, SourceReport[]>();
  private skips = new Map<SourceId, Pick<SourceReport, "detail" | "applicable">>();
  record(r: SourceReport) {
    this.bySource.set(r.source, [...(this.bySource.get(r.source) ?? []), r]);
  }
  /** Why a source was not asked. A lookup recorded for the same source takes precedence. */
  skip(source: SourceId, detail: string, { notApplicable = false } = {}) {
    this.skips.set(source, { detail, applicable: notApplicable ? false : undefined });
  }
  /** True when none of these sources leaves a question open. */
  settled(...sources: SourceId[]) {
    return !this.all().some((r) => sources.includes(r.source) && isUnchecked(r));
  }
  hit(source: SourceId, found: boolean, detail?: string) {
    this.record({ source, status: found ? "found" : "not_found", fetchedAt: now(), detail });
  }
  recordCapped(source: SourceId, baseStatus: SourceStatus, checks: TruncationCheck | TruncationCheck[], detail?: string) {
    const adjusted = applyTruncation(baseStatus, checks, detail);
    this.record({ source, status: adjusted.status, fetchedAt: now(), detail: adjusted.detail });
  }
  private summary(source: SourceId): SourceReport | undefined {
    const rs = this.bySource.get(source);
    if (!rs?.length) return undefined;
    const failed = rs.find((r) => r.status === "error" || r.status === "rate_limited");
    const found = rs.some((r) => r.status === "found");
    const partials = rs.filter((r) => r.status === "partial");
    if (failed) {
      const extra = partials.map((p) => p.detail).filter(Boolean);
      const base = found ? `partial; ${failed.detail ?? failed.status}` : failed.detail;
      const detail = [...new Set([base, ...extra].filter(Boolean))].join("; ") || undefined;
      return { ...failed, detail };
    }
    if (partials.length) {
      const details = [
        ...new Set([
          ...partials.map((p) => p.detail),
          ...rs.filter((r) => r.status !== "partial").map((r) => r.detail),
        ].filter(Boolean)),
      ];
      return { ...partials[0]!, detail: details.join("; ") || undefined };
    }
    if (found) return rs.find((r) => r.status === "found")!;
    return rs.find((r) => r.status === "not_found") ?? rs[0]!;
  }
  all(): SourceReport[] {
    return SOURCE_IDS.map((source) => this.summary(source) ?? { source, status: "skipped", fetchedAt: now(), ...(this.skips.get(source) ?? { detail: UNEXPLAINED_SKIP }) });
  }
}

/** Names the settings that keep libraries unchecked, or nothing when libraries can be checked. */
function calilSkipReason(cfg: Config): string | undefined {
  const unset = [!cfg.calilAppkey && "CALIL_APPKEY", !cfg.librarySystemIds.length && "YOMERU_LIBRARIES"].filter(Boolean);
  if (!unset.length) return undefined;
  return `libraries skipped because ${unset.join(" and ")} ${unset.length > 1 ? "are" : "is"} unset`;
}

const ownedSkipReason = (cfg: Config) => (cfg.ownedDir ? undefined : "set YOMERU_KINDLE_DIR to check books you own");

/**
 * The author to send to NDL's creator search. NDL files names as "夏目, 漱石", so a
 * full name typed as one word misses records; the catalogue's family name does not.
 */
function creatorTerm(author: string, editions: Edition[]): string {
  const heading = editions.flatMap((e) => e.authors).find((a) => a.includes(",") && authorsOverlap([author], [a]));
  return heading ? heading.split(",")[0]!.trim() : author;
}

function uniqueByCore(titles: string[]): string[] {
  const seen = new Set<string>();
  return titles.filter((t) => {
    const k = coreTitle(t) || t;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function matchSeed(e: Edition, title: string, author?: string): MatchedEdition | undefined {
  if (!sameTitle(e.title, title)) return undefined;
  if (author) return authorsOverlap([author], e.authors) ? { ...e, confidence: "title_author" } : undefined;
  return { ...e, confidence: "candidate" };
}

function dedupe(editions: MatchedEdition[]): MatchedEdition[] {
  const rank = { isbn: 3, title_author: 2, candidate: 1 } as const;
  const out = new Map<string, MatchedEdition>();
  for (const e of editions) {
    const k = e.isbn13 ?? `${e.source}:${e.url ?? e.title}`;
    const prev = out.get(k);
    if (!prev || rank[e.confidence] > rank[prev.confidence]) out.set(k, e);
  }
  return [...out.values()].sort((a, b) => rank[b.confidence] - rank[a.confidence] || (b.year ?? 0) - (a.year ?? 0));
}

/**
 * Builds the recommendation. Its prose uses only fixed wording and source names:
 * titles, branch names and states come from catalogues and stay in the typed fields.
 */
export function recommend(options: ReadOption[], sources: SourceReport[]): Recommendation {
  const owned = options.find((o) => o.kind === "owned");
  const digital = (access: NdlAccess) => options.find((o) => o.kind === "ndl_digital" && o.access === access);
  const online = options.filter((o) => o.kind === "ndl_digital" && o.access === "internet");
  const wholeOnline = online.find((o) => o.kind === "ndl_digital" && !o.volume);
  const free = options.find((o) => o.kind === "public_domain") ?? wholeOnline ?? online[0];
  const personal = digital("personal_transmission");
  const lib = options.filter((o): o is Extract<ReadOption, { kind: "library" }> => o.kind === "library");
  const order = ["available", "in_library_only", "held_unknown_state", "reserved", "on_loan"] as const;
  const bestLib = (states: readonly string[]) => lib.filter((o) => states.includes(o.state)).sort((a, b) => order.indexOf(a.state as never) - order.indexOf(b.state as never))[0];
  const libToday = bestLib(["available", "in_library_only"]);
  const libWait = bestLib(["held_unknown_state", "reserved", "on_loan"]);

  const failed = sources.filter((s) => s.status === "error" || s.status === "rate_limited");

  // Personal transmission ranks last for today: only registered residents of Japan can use it.
  const today = owned ?? free ?? libToday ?? personal;
  const wait = today?.kind === "library" ? undefined : libWait;
  const conditions = "full NDL registration (本登録) and residence in Japan";
  let reason: string;
  if (owned?.kind === "owned") reason = owned.match === "series_volume" ? "You own a volume or issue of it (see today.title)." : "You already own it.";
  else if (free) {
    reason = `A free, legal copy exists (see today.${free.kind === "ndl_digital" ? "note" : "basis"}).`;
    if (free.kind === "ndl_digital" && free.volume) reason += " It is one volume of the work (see today.title).";
  }
  else if (libToday) {
    reason = "A library has it on the shelf (see today.branch).";
    if (personal) reason += ` NDL personal transmission also has a digitized copy to read at home; it needs ${conditions}.`;
  } else if (personal) {
    reason = `A digitized copy can be read at home through NDL personal transmission, which needs ${conditions} (see today.note).`;
    if (libWait) reason += " A library also holds it (see wait).";
  } else if (libWait) reason = "A library holds it but it is out or reserved; reserve it (see wait).";
  else if (digital("library_transmission")) reason = "A digitized copy can be read at a participating library (see options).";
  else if (digital("ndl_onsite")) reason = "A digitized copy exists, readable only inside the National Diet Library (see options).";
  else if (digital("unknown")) reason = "A digitized copy exists, but its access level is not confirmed (see options).";
  else if (failed.length) reason = "Nothing found yet, but some sources did not answer, so this is not a definite no.";
  else if (sources.some(isUnchecked)) reason = "Nothing found among the sources checked. Buying is not the only route until the unchecked ones are covered.";
  else reason = "No owned, free or library copy found. Buying is the remaining route.";
  return { today, wait, reason: reason + unchecked(sources) };
}

/** The closing sentences that name every source without a complete answer. */
function unchecked(sources: SourceReport[]): string {
  const unknown = sources.filter(isUnchecked).map((s) => `${s.source} (${s.status})`);
  let out = unknown.length ? ` Not checked or unanswered: ${unknown.join(", ")}.` : "";
  // Skip details are this program's own wording, never catalogue text.
  const noLibraries = sources.find((s) => s.source === "calil" && s.status === "skipped")?.detail;
  if (noLibraries) out += ` Note: ${noLibraries}.`;
  return out;
}

/** Starts both catalogue downloads; they are cached for a week. Errors surface at lookup time. */
export function prefetchCatalogues(): void {
  loadAozora().catch(() => undefined);
  loadGutenberg().catch(() => undefined);
}

export async function findReadingOptions(q: Query, cfg: Config): Promise<ReadPlan> {
  const budgetMs = parseDeadline(String(cfg.deadlineMs)) ?? DEFAULT_DEADLINE_MS;
  const deadline = Date.now() + budgetMs;
  const attempt = <T>(source: SourceId, fn: () => Promise<T>) => attemptRaw(source, fn, deadline, budgetMs);
  prefetchCatalogues();
  const ledger = new Ledger();
  const notes: string[] = [];
  const editions: MatchedEdition[] = [];
  const isbn = parseIsbnQuery(q.query);

  let workTitle = q.query.trim();
  let workAuthors: string[] = q.author ? [q.author] : [];

  if (isbn) {
    const jp = isbn.startsWith("9784");
    const src: SourceId = jp ? "ndl" : "openlibrary";
    let lookupOk = false;
    if (jp) {
      const r = await attempt("ndl", () => ndlByIsbn(isbn));
      if (!r.ok) ledger.record(r.report);
      else {
        lookupOk = true;
        const matched = r.value.editions.filter((e) => e.isbn13 === isbn);
        ledger.recordCapped("ndl", matched.length > 0 ? "found" : "not_found", {
          examined: r.value.returned,
          total: r.value.total,
          cap: NDL_ISBN_CAP,
          unit: "ISBN hits",
        });
        for (const e of matched) editions.push({ ...e, confidence: "isbn" });
      }
    } else {
      const r = await attempt("openlibrary", () => olByIsbn(isbn));
      if (!r.ok) ledger.record(r.report);
      else {
        lookupOk = true;
        ledger.recordCapped("openlibrary", r.value.edition ? "found" : "not_found", {
          examined: r.value.examinedAuthors,
          total: r.value.totalAuthors,
          unit: "authors",
        });
        if (r.value.edition) editions.push({ ...r.value.edition, confidence: "isbn" });
      }
    }
    if (editions[0]) {
      workTitle = editions[0].title;
      if (editions[0].authors.length) workAuthors = editions[0].authors;
    }
    if (editions.length === 0) {
      const noRecord = "because the ISBN lookup gave no record";
      ledger.skip(
        jp ? "openlibrary" : "ndl",
        `${jp ? "Japanese" : "non-Japanese"} ISBN: it is looked up in ${jp ? "NDL" : "Open Library"}, and without that record there is no title to search here`,
        // NDL is the authority for a Japanese ISBN once it has answered in full.
        { notApplicable: jp && ledger.settled("ndl") },
      );
      for (const source of ["aozora", "gutenberg", "ndl_digital"] as const) ledger.skip(source, `no title to search, ${noRecord}`);
      ledger.skip("owned", ownedSkipReason(cfg) ?? `no title or author to match, ${noRecord}`);
      ledger.skip("calil", calilSkipReason(cfg) ?? `libraries not asked, ${noRecord}`);
      const sources = ledger.all();
      const lead = !lookupOk
        ? "The catalogue could not be reached, so nothing is known about this ISBN yet."
        : ledger.settled(src)
          ? "No catalogue record for this ISBN."
          : "No matching catalogue record in the results checked, so this ISBN is not ruled out.";
      return {
        query: q.query,
        editions: [],
        options: [],
        recommendation: { reason: lead + unchecked(sources) },
        sources,
        notes,
        attribution: [jp ? NDL_ATTRIBUTION : OPENLIBRARY_ATTRIBUTION],
      };
    }
  } else {
    const ja = looksJapanese(workTitle);
    const [ndl, ol] = await Promise.all([
      attempt("ndl", () => ndlByTitle(workTitle, q.author)),
      ja ? Promise.resolve(undefined) : attempt("openlibrary", () => olSearch(workTitle, q.author)),
    ]);
    if (ndl.ok) {
      const seeds = ndl.value.editions.map((e) => matchSeed(e, workTitle, q.author)).filter((e): e is MatchedEdition => !!e);
      ledger.recordCapped("ndl", seeds.length > 0 ? "found" : "not_found", {
        examined: ndl.value.returned,
        total: ndl.value.total,
        cap: NDL_TITLE_CAP,
        unit: "hits",
      });
      editions.push(...seeds);
    } else ledger.record(ndl.report);
    if (ol) {
      if (ol.ok) {
        const seeds = ol.value.editions.map((e) => matchSeed(e, workTitle, q.author)).filter((e): e is MatchedEdition => !!e);
        ledger.recordCapped("openlibrary", seeds.length > 0 ? "found" : "not_found", {
          examined: ol.value.returned,
          total: ol.value.total,
          cap: OL_SEARCH_CAP,
          unit: "hits",
        });
        editions.push(...seeds);
      } else ledger.record(ol.report);
    }
    if (!q.author) {
      const authorsSeen = new Set(editions.map((e) => e.authors.flatMap(authorKeys)[0]).filter(Boolean));
      if (authorsSeen.size > 1) notes.push("Several different works share this title. Pass `author` to narrow it down.");
      if (editions[0]) workAuthors = editions[0].authors;
    }
  }

  const seedsEn = editions.filter((e) => e.lang === "en");
  const seedsJa = editions.filter((e) => e.lang === "ja");
  const familyKey = workAuthors.flatMap(authorKeys).find((k) => /^[a-z]/.test(k));

  if (seedsJa.length === 0 && seedsEn.length > 0 && familyKey) {
    const enTitle = seedsEn[0]!.title;
    const mainTitle = enTitle.split(/\s*[:;(]\s*/)[0]!;
    const r = await attempt("ndl", () => ndlTranslations(mainTitle, familyKey));
    if (r.ok) {
      const tr = r.value.editions.filter(
        (e) => e.lang === "ja" && e.originalTitle && sameTitle(e.originalTitle, enTitle) && authorsOverlap(workAuthors, e.authors),
      );
      ledger.recordCapped(
        "ndl",
        tr.length > 0 ? "found" : "not_found",
        {
          examined: r.value.returned,
          total: r.value.total,
          cap: NDL_TRANSLATION_CAP,
          unit: "translation hits",
        },
        tr.length > 0 ? "translations" : "no translation found",
      );
      editions.push(...tr.map((e) => ({ ...e, confidence: "title_author" as const })));
    } else ledger.record(r.report);
  } else {
    ledger.skip("ndl", "non-Japanese ISBN: NDL is searched only for translations of an English edition with a Latin-script author name, and none was identified", {
      notApplicable: seedsJa.length > 0,
    });
  }

  const originals = uniqueByCore(seedsJa.map((e) => e.originalTitle).filter((t): t is string => !!t));
  if (seedsEn.length === 0 && originals[0] && familyKey) {
    const r = await attempt("openlibrary", () => olSearch(originals[0]!, familyKey));
    if (r.ok) {
      const en = r.value.editions.filter((e) => sameTitle(e.title, originals[0]!) && authorsOverlap(workAuthors, e.authors));
      ledger.recordCapped(
        "openlibrary",
        en.length > 0 ? "found" : "not_found",
        [
          { examined: r.value.returned, total: r.value.total, cap: OL_SEARCH_CAP, unit: "hits" },
          { examined: OL_ORIGINAL_TITLE_CAP, total: originals.length, unit: "original titles" },
        ],
        "original-language edition",
      );
      editions.push(...en.map((e) => ({ ...e, confidence: "title_author" as const })));
    } else ledger.record(r.report);
  } else {
    const route = isbn ? "Japanese ISBN: looked up in NDL" : "Japanese-language title: no Open Library title search";
    const why = seedsEn.length
      ? "an English edition is already among the NDL results"
      : originals[0]
        ? "there is no Latin-script author name to search the original title with"
        : "no original title is known from the NDL results";
    const notApplicable = seedsEn.length > 0 || (!originals[0] && ledger.settled("ndl"));
    ledger.skip("openlibrary", `${route}; ${why}`, { notApplicable });
  }

  const all = dedupe(editions);
  const options: ReadOption[] = [];
  const attribution = new Set<string>([NDL_ATTRIBUTION]);
  if (all.some((e) => e.source === "openlibrary")) attribution.add(OPENLIBRARY_ATTRIBUTION);
  const jaTitles = [...new Set(all.filter((e) => e.lang === "ja").map((e) => e.title))];
  const enTitles = [...new Set(all.filter((e) => e.lang === "en").map((e) => e.title))];
  if (looksJapanese(workTitle) && !jaTitles.length) jaTitles.push(workTitle);
  if (!looksJapanese(workTitle) && !enTitles.length) enTitles.push(workTitle);

  if (all.length === 0) {
    notes.push("No edition matched. Check the spelling or add the author.");
  }

  // Not awaited until later, so that it runs alongside the catalogue downloads instead of after them.
  const digitalCandidates = jaTitles.length ? uniqueByCore(jaTitles) : uniqueByCore(enTitles);
  const digitalCap = jaTitles.length ? NDL_DIGITAL_JA_TITLE_CAP : NDL_DIGITAL_EN_TITLE_CAP;
  const digitalTitles = digitalCandidates.slice(0, digitalCap);
  const knownAuthors = [...workAuthors, ...all.flatMap((e) => e.authors)];
  const digital = workAuthors.length
    ? digitalTitles.map((title) => ({
        title,
        result: attempt("ndl_digital", () => ndlDigitalSearch(title, q.author && creatorTerm(q.author, all))),
      }))
    : [];
  if (!workAuthors.length) ledger.skip("ndl_digital", NO_AUTHOR);

  // A missing title in one language rules a source out only if the catalogues that could name it answered in full.
  const titlesSettled = ledger.settled("ndl", "openlibrary");

  const aozoraSkip = !jaTitles.length ? "no Japanese title confirmed for this work: Aozora Bunko not searched" : !workAuthors.length ? NO_AUTHOR : undefined;
  if (aozoraSkip) ledger.skip("aozora", aozoraSkip, { notApplicable: !jaTitles.length && titlesSettled });
  else {
    const r = await attempt("aozora", async () => {
      const idx = await loadAozora();
      return jaTitles.flatMap((t) => matchAozora(idx, t, knownAuthors, now()));
    });
    if (r.ok) {
      ledger.hit("aozora", r.value.length > 0);
      options.push(...r.value);
      if (r.value.length) attribution.add(AOZORA_ATTRIBUTION);
    } else ledger.record(r.report);
  }

  const gutenbergSkip = !enTitles.length ? "Japanese-language work with no confirmed English edition: Gutenberg not searched" : !workAuthors.length ? NO_AUTHOR : undefined;
  if (gutenbergSkip) ledger.skip("gutenberg", gutenbergSkip, { notApplicable: !enTitles.length && titlesSettled });
  else {
    const r = await attempt("gutenberg", async () => {
      const { index, fetchedAt, stale } = await loadGutenberg();
      const found = enTitles.map((t) => matchGutenberg(index, t, workAuthors, cfg.jurisdiction, stale ? fetchedAt : now()));
      return { options: found.flatMap((x) => x.options), usOnly: [...new Set(found.flatMap((x) => x.usOnly))], stale: stale ? fetchedAt : undefined };
    });
    if (r.ok) {
      const { stale } = r.value;
      if (!stale) ledger.hit("gutenberg", r.value.options.length > 0);
      else {
        const matched = r.value.options.length > 0 || r.value.usOnly.length > 0;
        ledger.record({
          source: "gutenberg",
          status: r.value.options.length ? "found" : "partial",
          fetchedAt: stale,
          detail: `catalogue download failed or is still running; answered from the copy fetched ${stale}${matched ? "" : ", where nothing matched"}`,
        });
      }
      options.push(...r.value.options);
      if (r.value.options.length) attribution.add(GUTENBERG_ATTRIBUTION);
      if (r.value.usOnly.length) notes.push(`Free in the US on Project Gutenberg, but not confirmed free in Japan: ${r.value.usOnly.join(", ")}`);
    } else ledger.record(r.report);
  }

  for (const { title, result } of digital) {
    const r = await result;
    if (!r.ok) {
      ledger.record(r.report);
      continue;
    }
    const m = matchNdlDigital(r.value.records, title, knownAuthors, now());
    const extra = [
      m.unreadable && `${m.unreadable} matching records had no readable digitized item`,
      m.omitted && `${m.omitted} more digitized copies not listed`,
    ].filter(Boolean).join("; ") || undefined;
    const baseStatus: SourceStatus = m.options.length ? "found" : m.unreadable ? "partial" : "not_found";
    ledger.recordCapped(
      "ndl_digital",
      baseStatus,
      { examined: r.value.returned, total: r.value.total, cap: NDL_DIGITAL_MAX_RECORDS, unit: "digitized hits" },
      extra,
    );
    options.push(...m.options);
  }
  if (digital.length > 0) {
    const titleTrunc = applyTruncation("not_found", { examined: digitalTitles.length, total: digitalCandidates.length, unit: "titles" });
    if (titleTrunc.truncated) {
      ledger.record({ source: "ndl_digital", status: titleTrunc.status, fetchedAt: now(), detail: titleTrunc.detail });
    }
  }

  // An owned copy is only matched when an author confirms it, so without one a miss would mean nothing.
  const ownedSkip = ownedSkipReason(cfg) ?? (workAuthors.length ? undefined : NO_AUTHOR);
  if (ownedSkip) ledger.skip("owned", ownedSkip);
  else {
    const r = await attempt("owned", async () => matchOwned(await loadOwned(cfg.ownedDir!), [...jaTitles, ...enTitles], workAuthors, now(), isbn ? (all[0]?.title ?? q.query) : q.query));
    if (r.ok) {
      ledger.hit("owned", r.value.length > 0);
      options.unshift(...r.value);
    } else ledger.record(r.report);
  }

  const noLibraries = calilSkipReason(cfg);
  const withIsbn = all.filter((e): e is MatchedEdition & { isbn13: string } => !!e.isbn13 && e.confidence !== "candidate");
  if (noLibraries) {
    ledger.skip("calil", noLibraries);
  } else if (withIsbn.length) {
    const r = await attempt("calil", () => calilCheck(cfg.calilAppkey!, cfg.librarySystemIds, withIsbn));
    if (r.ok) {
      const baseStatus: SourceStatus = r.value.unresolved.length
        ? "error"
        : r.value.options.length > 0
          ? "found"
          : "not_found";
      const baseDetail = r.value.unresolved.length
        ? `${r.value.options.length > 0 ? "partial; " : ""}unfinished: ${r.value.unresolved.join(", ")}`
        : undefined;
      ledger.recordCapped("calil", baseStatus, { examined: r.value.examinedIsbns, total: r.value.totalIsbns, unit: "ISBNs" }, baseDetail);
      options.push(...r.value.options);
      if (r.value.options.length) notes.push(CALIL_QUEUE_NOTE);
      attribution.add(CALIL_ATTRIBUTION);
    } else ledger.record(r.report);
  } else {
    ledger.skip("calil", "no confirmed ISBN to look up");
  }

  const seen = new Set<string>();
  const unique = options.filter((o) => {
    const k =
      o.kind === "library" ? `${o.systemId}|${o.branch}|${o.isbn13}` : o.kind === "ndl_digital" ? `${o.pid}|${o.access}` : `${o.kind}|${o.url ?? o.title}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });

  const sources = ledger.all();
  return {
    query: q.query,
    work: all.length ? { title: workTitle, authors: workAuthors } : undefined,
    editions: all.slice(0, 15),
    options: unique,
    recommendation: recommend(unique, sources),
    sources,
    notes,
    attribution: [...attribution],
  };
}
