import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/resolve.js";
import type { ReadPlan, SourceId, SourceStatus } from "../src/types.js";

const SOURCES: SourceId[] = ["ndl", "openlibrary", "aozora", "gutenberg", "ndl_digital", "owned", "calil"];

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));
const aozoraZip = zipSync({ "list.csv": strToU8(fx("aozora_sample.csv").toString("utf8")) });
const pgCatalog = gzipSync(fx("pg_catalog_sample.csv"));

const opensearch = (...items: string[]) =>
  new Response(`<rss><channel><openSearch:totalResults>${items.length}</openSearch:totalResults>${items.join("")}</channel></rss>`);
const item = (title: string, opts: { author?: string; isbn?: string; original?: string } = {}) =>
  [
    "<item><category>図書</category>",
    `<dc:title>${title}</dc:title>`,
    opts.author ? `<dc:creator>${opts.author}</dc:creator>` : "",
    opts.isbn ? `<dc:identifier xsi:type="dcndl:ISBN">${opts.isbn}</dc:identifier>` : "",
    opts.original ? `<dc:description>原タイトル: ${opts.original}</dc:description>` : "",
    "<dcndl:publicationPlace>JP</dcndl:publicationPlace></item>",
  ].join("");

type Route = (url: string) => Response | Promise<Response> | undefined;

function stubNetwork(route: Route = () => undefined) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (url: string) => {
      const own = route(url);
      if (own) return own;
      if (url.includes("aozora.gr.jp")) return new Response(aozoraZip);
      if (url.includes("pg_catalog")) return new Response(pgCatalog);
      if (url.includes("/api/opensearch")) return opensearch();
      if (url.includes("/api/sru")) return new Response(fx("ndl_sru_digital_none.xml"));
      if (url.includes("/search.json")) return Response.json({ docs: [] });
      if (url.includes("api.calil.jp")) return Response.json({ session: "s", continue: 0, books: {} });
      return new Response("", { status: 404 });
    }),
  );
}

const hang = () => new Promise<Response>(() => undefined);
const down = () => new Response("down", { status: 503 });

const saved = process.env.YOMERU_CACHE_DIR;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yomeru-ledger-"));
  process.env.YOMERU_CACHE_DIR = join(dir, "cache");
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.YOMERU_CACHE_DIR;
  else process.env.YOMERU_CACHE_DIR = saved;
});

const bare: Config = { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 30000 };
const configured = (): Config => ({ ...bare, calilAppkey: "k", librarySystemIds: ["Tokyo_Setagaya"], ownedDir: dir });

type Expected = Record<SourceId, SourceStatus | [SourceStatus, RegExp]>;

interface Case {
  name: string;
  query: string;
  author?: string;
  cfg?: () => Config;
  route?: Route;
  expected: Expected;
}

const NO_OWNED: [SourceStatus, RegExp] = ["skipped", /YOMERU_KINDLE_DIR/];
const NO_CALIL: [SourceStatus, RegExp] = ["skipped", /CALIL_APPKEY and YOMERU_LIBRARIES are unset/];
const NO_AUTHOR: [SourceStatus, RegExp] = ["skipped", /pass `author`/];
const NO_RECORD: [SourceStatus, RegExp] = ["skipped", /ISBN lookup gave no record/];

const rangaku: Route = (url) => {
  if (url.includes("/api/opensearch")) return opensearch(item("蘭学事始", { author: "杉田, 玄白" }));
  if (url.includes("/api/sru")) return new Response(fx("ndl_sru_digital_rangaku_kotohajime.xml"));
  return undefined;
};

const cases: Case[] = [
  {
    name: "Japanese title (蘭学事始), nothing configured",
    query: "蘭学事始",
    route: rangaku,
    expected: {
      ndl: "found",
      openlibrary: ["skipped", /Japanese-language title.*no original title/],
      aozora: "not_found",
      gutenberg: ["skipped", /Japanese-language work.*Gutenberg not searched/],
      ndl_digital: "found",
      owned: NO_OWNED,
      calil: NO_CALIL,
    },
  },
  {
    name: "Japanese title, everything configured, no ISBN to ask libraries about",
    query: "蘭学事始",
    author: "杉田玄白",
    cfg: configured,
    route: rangaku,
    expected: {
      ndl: "found",
      openlibrary: ["skipped", /Japanese-language title/],
      aozora: "not_found",
      gutenberg: ["skipped", /Japanese-language work/],
      ndl_digital: "found",
      owned: "not_found",
      calil: ["skipped", /no confirmed ISBN/],
    },
  },
  {
    name: "Japanese translation whose original cannot be searched without a Latin-script author",
    query: "影響力の武器",
    author: "チャルディーニ",
    route: (url) =>
      url.includes("/api/opensearch") ? opensearch(item("影響力の武器", { author: "チャルディーニ", original: "Influence" })) : undefined,
    expected: {
      ndl: "found",
      openlibrary: ["skipped", /no Latin-script author name/],
      aozora: "not_found",
      gutenberg: ["skipped", /Japanese-language work/],
      ndl_digital: "not_found",
      owned: NO_OWNED,
      calil: NO_CALIL,
    },
  },
  {
    name: "foreign title with an author",
    query: "Pride and Prejudice",
    author: "Jane Austen",
    expected: {
      ndl: "not_found",
      openlibrary: "not_found",
      aozora: ["skipped", /no Japanese title.*Aozora Bunko not searched/],
      gutenberg: "found",
      ndl_digital: "not_found",
      owned: NO_OWNED,
      calil: NO_CALIL,
    },
  },
  {
    name: "foreign title, no author and no catalogue match",
    query: "An Unknown Book",
    cfg: configured,
    expected: {
      ndl: "not_found",
      openlibrary: "not_found",
      aozora: ["skipped", /no Japanese title/],
      gutenberg: NO_AUTHOR,
      ndl_digital: NO_AUTHOR,
      owned: NO_AUTHOR,
      calil: ["skipped", /no confirmed ISBN/],
    },
  },
  {
    name: "Japanese title, no author and no catalogue match",
    query: "存在しない本",
    cfg: configured,
    expected: {
      ndl: "not_found",
      openlibrary: ["skipped", /Japanese-language title/],
      aozora: NO_AUTHOR,
      gutenberg: ["skipped", /Japanese-language work/],
      ndl_digital: NO_AUTHOR,
      owned: NO_AUTHOR,
      calil: ["skipped", /no confirmed ISBN/],
    },
  },
  {
    name: "Japanese ISBN with no record, nothing configured",
    query: "9784000000000",
    expected: {
      ndl: "not_found",
      openlibrary: ["skipped", /Japanese ISBN.*NDL/],
      aozora: NO_RECORD,
      gutenberg: NO_RECORD,
      ndl_digital: NO_RECORD,
      owned: NO_OWNED,
      calil: NO_CALIL,
    },
  },
  {
    name: "Japanese ISBN with no record, everything configured",
    query: "9784000000000",
    cfg: configured,
    expected: {
      ndl: "not_found",
      openlibrary: ["skipped", /Japanese ISBN/],
      aozora: NO_RECORD,
      gutenberg: NO_RECORD,
      ndl_digital: NO_RECORD,
      owned: NO_RECORD,
      calil: NO_RECORD,
    },
  },
  {
    name: "foreign ISBN with no record",
    query: "9780141439518",
    expected: {
      ndl: ["skipped", /non-Japanese ISBN.*Open Library/],
      openlibrary: "not_found",
      aozora: NO_RECORD,
      gutenberg: NO_RECORD,
      ndl_digital: NO_RECORD,
      owned: NO_OWNED,
      calil: NO_CALIL,
    },
  },
  {
    name: "Japanese ISBN with a record",
    query: "9784414304220",
    cfg: configured,
    route: (url) =>
      url.includes("/api/opensearch") ? opensearch(item("蘭学事始", { author: "杉田, 玄白", isbn: "9784414304220" })) : undefined,
    expected: {
      ndl: "found",
      openlibrary: ["skipped", /no original title/],
      aozora: "not_found",
      gutenberg: ["skipped", /Japanese-language work/],
      ndl_digital: "not_found",
      owned: "not_found",
      calil: "error",
    },
  },
  {
    name: "foreign ISBN of an edition that is neither English nor Japanese",
    query: "9782070612758",
    route: (url) => {
      if (url.includes("/isbn/9782070612758.json")) return Response.json({ key: "/books/x", title: "Le Petit Prince", languages: [{ key: "/languages/fre" }], authors: [{ key: "/authors/a" }] });
      if (url.includes("/authors/a.json")) return Response.json({ name: "Antoine de Saint-Exupéry" });
      return undefined;
    },
    expected: {
      ndl: ["skipped", /non-Japanese ISBN.*translations/],
      openlibrary: "found",
      aozora: ["skipped", /no Japanese title/],
      gutenberg: "not_found",
      ndl_digital: "not_found",
      owned: NO_OWNED,
      calil: NO_CALIL,
    },
  },
  {
    name: "ISBN record that names no author, with the author passed in",
    query: "9784414304220",
    author: "杉田玄白",
    route: (url) => (url.includes("/api/opensearch") ? opensearch(item("蘭学事始", { isbn: "9784414304220" })) : undefined),
    expected: {
      ndl: "found",
      openlibrary: ["skipped", /no original title/],
      aozora: "not_found",
      gutenberg: ["skipped", /Japanese-language work/],
      ndl_digital: "not_found",
      owned: NO_OWNED,
      calil: NO_CALIL,
    },
  },
  {
    name: "every source down, and an owned folder that does not exist",
    query: "Pride and Prejudice",
    author: "Jane Austen",
    cfg: () => ({ ...configured(), ownedDir: join(dir, "missing") }),
    route: down,
    expected: {
      ndl: "error",
      openlibrary: "error",
      aozora: ["skipped", /no Japanese title/],
      gutenberg: "error",
      ndl_digital: "error",
      owned: "error",
      calil: ["skipped", /no confirmed ISBN/],
    },
  },
  {
    name: "timeout on a Japanese title",
    query: "蘭学事始",
    author: "杉田玄白",
    cfg: () => ({ ...bare, deadlineMs: 1000 }),
    route: hang,
    expected: {
      ndl: ["error", /no answer within/],
      openlibrary: ["skipped", /Japanese-language title.*no original title/],
      aozora: ["error", /no answer within/],
      gutenberg: ["skipped", /Japanese-language work/],
      ndl_digital: ["error", /no answer within/],
      owned: NO_OWNED,
      calil: NO_CALIL,
    },
  },
  {
    name: "timeout on an ISBN",
    query: "9784000000000",
    cfg: () => ({ ...configured(), deadlineMs: 1000 }),
    route: hang,
    expected: {
      ndl: ["error", /no answer within/],
      openlibrary: ["skipped", /Japanese ISBN/],
      aozora: NO_RECORD,
      gutenberg: NO_RECORD,
      ndl_digital: NO_RECORD,
      owned: NO_RECORD,
      calil: NO_RECORD,
    },
  },
];

function checkLedger(plan: ReadPlan, expected: Expected) {
  expect(plan.sources.map((s) => s.source).sort()).toEqual([...SOURCES].sort());
  for (const s of plan.sources) {
    const want = expected[s.source];
    const [status, detail] = typeof want === "string" ? [want, undefined] : want;
    expect(s.status, `${s.source}: ${s.detail ?? ""}`).toBe(status);
    if (detail) expect(s.detail, s.source).toMatch(detail);
    if (s.status === "skipped") expect(s.detail, s.source).not.toMatch(/no reason was recorded/);
  }
  const unchecked = plan.sources.filter((s) => s.status !== "found" && s.status !== "not_found").map((s) => `${s.source} (${s.status})`);
  const named = plan.recommendation.reason.match(/Not checked or unanswered: (.*?\))\./)?.[1]?.split(", ") ?? [];
  expect(named).toEqual(unchecked);
}

describe("source ledger", () => {
  it.each(cases)(
    "lists every source exactly once: $name",
    async (c) => {
      writeFileSync(join(dir, "notes.txt"), "");
      stubNetwork(c.route);
      const { findReadingOptions } = await import("../src/resolve.js");
      const plan = await findReadingOptions({ query: c.query, author: c.author }, c.cfg?.() ?? bare);
      checkLedger(plan, c.expected);
    },
    60000,
  );
});
