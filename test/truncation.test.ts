import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/resolve.js";
import { applyTruncation } from "../src/truncation.js";
import type { ReadPlan, SourceId } from "../src/types.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));
const aozoraZip = zipSync({ "list.csv": strToU8(fx("aozora_sample.csv").toString("utf8")) });
const pgCatalog = gzipSync(fx("pg_catalog_sample.csv"));

function opensearchXml(items: string[], total?: number): Response {
  const totalTag = total === undefined ? "" : `<openSearch:totalResults>${total}</openSearch:totalResults>`;
  return new Response(`<rss><channel>${totalTag}${items.join("")}</channel></rss>`, {
    headers: { "content-type": "application/xml" },
  });
}

function ndlItem(title: string, opts: { author?: string; isbn?: string; original?: string; place?: string } = {}): string {
  const place = opts.place ?? (/[a-z]/i.test(title) ? "US" : "JP");
  return [
    "<item><category>図書</category>",
    `<dc:title>${title}</dc:title>`,
    opts.author ? `<dc:creator>${opts.author}</dc:creator>` : "",
    opts.isbn ? `<dc:identifier xsi:type="dcndl:ISBN">${opts.isbn}</dc:identifier>` : "",
    opts.original ? `<dc:description>原タイトル: ${opts.original}</dc:description>` : "",
    `<dcndl:publicationPlace>${place}</dcndl:publicationPlace></item>`,
  ].join("");
}

function sruXml(records: string[], total: number): Response {
  if (total === 0 && records.length === 0) {
    return new Response(fx("ndl_sru_digital_none.xml"), { headers: { "content-type": "application/xml" } });
  }
  return new Response(
    `<searchRetrieveResponse><numberOfRecords>${total}</numberOfRecords><records>${records.join("")}</records></searchRetrieveResponse>`,
    { headers: { "content-type": "application/xml" } },
  );
}

function sruRecord(title: string, author: string, pid: string, access = "インターネット公開"): string {
  return [
    "<record><recordData><rdf:RDF>",
    `<dcndl:BibResource><dcterms:title>${title}</dcterms:title>`,
    `<dcterms:creator><foaf:Agent><foaf:name>${author}</foaf:name></foaf:Agent></dcterms:creator>`,
    "<dcterms:language>jpn</dcterms:language><dcterms:issued>1930</dcterms:issued></dcndl:BibResource>",
    `<dcndl:Item><rdfs:seeAlso rdf:resource="https://dl.ndl.go.jp/pid/${pid}"/><dcterms:accessRights>${access}</dcterms:accessRights></dcndl:Item>`,
    "</rdf:RDF></recordData></record>",
  ].join("");
}

function makeIsbn13(seq: number): string {
  const body = `97840000${String(seq).padStart(4, "0")}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(body[i]) * (i % 2 === 0 ? 1 : 3);
  return body + String((10 - (sum % 10)) % 10);
}

type Route = (url: string) => Response | undefined;

const savedCache = process.env.YOMERU_CACHE_DIR;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yomeru-trunc-"));
  process.env.YOMERU_CACHE_DIR = join(dir, "cache");
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
  if (savedCache === undefined) delete process.env.YOMERU_CACHE_DIR;
  else process.env.YOMERU_CACHE_DIR = savedCache;
});

const bare: Config = { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 30000 };
const withCalil = (): Config => ({ ...bare, calilAppkey: "k", librarySystemIds: ["Tokyo_Setagaya"] });

async function runLookup(query: string, author: string | undefined, cfg: Config, route: Route): Promise<ReadPlan> {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (url: string) => {
      const own = route(url);
      if (own) return own;
      if (url.includes("aozora.gr.jp")) return new Response(aozoraZip);
      if (url.includes("pg_catalog")) return new Response(pgCatalog);
      if (url.includes("/api/opensearch")) return opensearchXml([], 0);
      if (url.includes("/api/sru")) return sruXml([], 0);
      if (url.includes("/search.json")) return Response.json({ numFound: 0, docs: [] });
      if (url.includes("api.calil.jp")) return Response.json({ session: "s", continue: 0, books: {} });
      return new Response("", { status: 404 });
    }),
  );
  const { findReadingOptions } = await import("../src/resolve.js");
  return findReadingOptions({ query, author }, cfg);
}

const uncheckedList = (plan: ReadPlan) =>
  plan.recommendation.reason.match(/Not checked or unanswered: (.*?\))\./)?.[1]?.split(", ") ?? [];

function olDocs(count: number, opts: { matchTitle?: string; author?: string } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    key: `/works/OL${i + 1}W`,
    title: i === 0 && opts.matchTitle ? opts.matchTitle : `Unrelated Book ${i + 1}`,
    author_name: [i === 0 && opts.author ? opts.author : "Other Author"],
    language: ["eng"],
    first_publish_year: 2000 + i,
  }));
}

interface CapCase {
  name: string;
  source: SourceId;
  query: string;
  author?: string;
  cfg?: () => Config;
  aboveNoMatch: Route;
  aboveMatch: Route;
  atCap: Route;
  underCap: Route;
  expectedAtCapStatus: "found" | "not_found";
  expectedUnderCapStatus: "found" | "not_found";
  aboveDetailPattern: RegExp;
}

const capCases: CapCase[] = [
  {
    name: "ndl title search (cap 200)",
    source: "ndl",
    query: "吾輩は猫である",
    author: "夏目漱石",
    aboveNoMatch: (url) =>
      url.includes("/api/opensearch")
        ? opensearchXml(Array.from({ length: 200 }, (_, i) => ndlItem(`別の本${i}`, { author: "夏目, 漱石" })), 250)
        : undefined,
    aboveMatch: (url) =>
      url.includes("/api/opensearch")
        ? opensearchXml(
            [ndlItem("吾輩は猫である", { author: "夏目, 漱石" }), ...Array.from({ length: 199 }, (_, i) => ndlItem(`別の本${i}`, { author: "夏目, 漱石" }))],
            250,
          )
        : undefined,
    atCap: (url) =>
      url.includes("/api/opensearch")
        ? opensearchXml(Array.from({ length: 200 }, (_, i) => ndlItem(`別の本${i}`, { author: "夏目, 漱石" })), 200)
        : undefined,
    underCap: (url) =>
      url.includes("/api/opensearch") ? opensearchXml([ndlItem("吾輩は猫である", { author: "夏目, 漱石" })], 1) : undefined,
    expectedAtCapStatus: "not_found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /200 of 250.*50 left out/,
  },
  {
    name: "ndl ISBN search (cap 5)",
    source: "ndl",
    query: "9784414304220",
    aboveNoMatch: (url) =>
      url.includes("/api/opensearch")
        ? opensearchXml(Array.from({ length: 5 }, (_, i) => ndlItem(`別の本${i}`, { author: "山田, 太郎", isbn: makeIsbn13(i + 1) })), 7)
        : undefined,
    aboveMatch: (url) =>
      url.includes("/api/opensearch")
        ? opensearchXml(
            [
              ndlItem("影響力の武器", { author: "Cialdini, Robert", isbn: "9784414304220" }),
              ...Array.from({ length: 4 }, (_, i) => ndlItem(`別の本${i}`, { author: "山田, 太郎", isbn: makeIsbn13(i + 1) })),
            ],
            7,
          )
        : undefined,
    atCap: (url) =>
      url.includes("/api/opensearch")
        ? opensearchXml(
            [
              ndlItem("影響力の武器", { author: "Cialdini, Robert", isbn: "9784414304220" }),
              ...Array.from({ length: 4 }, (_, i) => ndlItem(`別の本${i}`, { author: "山田, 太郎", isbn: makeIsbn13(i + 1) })),
            ],
            5,
          )
        : undefined,
    underCap: (url) =>
      url.includes("/api/opensearch")
        ? opensearchXml([ndlItem("影響力の武器", { author: "Cialdini, Robert", isbn: "9784414304220" })], 1)
        : undefined,
    expectedAtCapStatus: "found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /5 of 7.*2 left out/,
  },
  {
    name: "ndl translations search (cap 50)",
    source: "ndl",
    query: "Sample Foreign Book",
    author: "Jane Doe",
    aboveNoMatch: (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml(Array.from({ length: 50 }, (_, i) => ndlItem(`関係ない本${i}`, { author: "Doe, Jane" })), 65);
      }
      return undefined;
    },
    aboveMatch: (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml(
          [
            ndlItem("見本訳書", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ...Array.from({ length: 49 }, (_, i) => ndlItem(`関係ない本${i}`, { author: "Doe, Jane" })),
          ],
          65,
        );
      }
      return undefined;
    },
    atCap: (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml(
          [
            ndlItem("見本訳書", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ...Array.from({ length: 49 }, (_, i) => ndlItem(`関係ない本${i}`, { author: "Doe, Jane" })),
          ],
          50,
        );
      }
      return undefined;
    },
    underCap: (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml([ndlItem("見本訳書", { author: "Doe, Jane", original: "Sample Foreign Book" })], 1);
      }
      return undefined;
    },
    expectedAtCapStatus: "found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /50 of 65.*15 left out/,
  },
  {
    name: "openlibrary title search (cap 10)",
    source: "openlibrary",
    query: "Sample Foreign Book",
    author: "Jane Doe",
    aboveNoMatch: (url) => (url.includes("/search.json") ? Response.json({ numFound: 15, docs: olDocs(10) }) : undefined),
    aboveMatch: (url) =>
      url.includes("/search.json")
        ? Response.json({ numFound: 15, docs: olDocs(10, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) })
        : undefined,
    atCap: (url) => (url.includes("/search.json") ? Response.json({ numFound: 10, docs: olDocs(10) }) : undefined),
    underCap: (url) =>
      url.includes("/search.json")
        ? Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) })
        : undefined,
    expectedAtCapStatus: "not_found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /10 of 15.*5 left out/,
  },
  {
    name: "openlibrary ISBN author cap (cap 3)",
    source: "openlibrary",
    query: "9780141439518",
    aboveNoMatch: (url) => {
      if (url.includes("/isbn/9780141439518.json")) {
        return Response.json({
          key: "/books/x",
          title: "Anthology",
          languages: [{ key: "/languages/eng" }],
          authors: [{ key: "/authors/a1" }, { key: "/authors/a2" }, { key: "/authors/a3" }, { key: "/authors/a4" }],
        });
      }
      if (url.includes("/authors/")) return Response.json({ name: "Author Name" });
      return undefined;
    },
    aboveMatch: (url) => {
      if (url.includes("/isbn/9780141439518.json")) {
        return Response.json({
          key: "/books/x",
          title: "Anthology",
          languages: [{ key: "/languages/eng" }],
          authors: [{ key: "/authors/a1" }, { key: "/authors/a2" }, { key: "/authors/a3" }, { key: "/authors/a4" }],
        });
      }
      if (url.includes("/authors/")) return Response.json({ name: "Author Name" });
      return undefined;
    },
    atCap: (url) => {
      if (url.includes("/isbn/9780141439518.json")) {
        return Response.json({
          key: "/books/x",
          title: "Anthology",
          languages: [{ key: "/languages/eng" }],
          authors: [{ key: "/authors/a1" }, { key: "/authors/a2" }, { key: "/authors/a3" }],
        });
      }
      if (url.includes("/authors/")) return Response.json({ name: "Author Name" });
      return undefined;
    },
    underCap: (url) => {
      if (url.includes("/isbn/9780141439518.json")) {
        return Response.json({
          key: "/books/x",
          title: "Anthology",
          languages: [{ key: "/languages/eng" }],
          authors: [{ key: "/authors/a1" }],
        });
      }
      if (url.includes("/authors/")) return Response.json({ name: "Author Name" });
      return undefined;
    },
    expectedAtCapStatus: "found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /3 of 4.*1 left out/,
  },
  {
    name: "openlibrary original-title search cap (cap 10 hits)",
    source: "openlibrary",
    query: "影響力の武器",
    author: "Cialdini",
    aboveNoMatch: (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml([ndlItem("影響力の武器", { author: "Cialdini, Robert", original: "Influence" })], 1);
      }
      if (url.includes("/search.json")) return Response.json({ numFound: 14, docs: olDocs(10) });
      return undefined;
    },
    aboveMatch: (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml([ndlItem("影響力の武器", { author: "Cialdini, Robert", original: "Influence" })], 1);
      }
      if (url.includes("/search.json")) {
        return Response.json({ numFound: 14, docs: olDocs(10, { matchTitle: "Influence", author: "Robert Cialdini" }) });
      }
      return undefined;
    },
    atCap: (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml([ndlItem("影響力の武器", { author: "Cialdini, Robert", original: "Influence" })], 1);
      }
      if (url.includes("/search.json")) return Response.json({ numFound: 10, docs: olDocs(10) });
      return undefined;
    },
    underCap: (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml([ndlItem("影響力の武器", { author: "Cialdini, Robert", original: "Influence" })], 1);
      }
      if (url.includes("/search.json")) {
        return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Influence", author: "Robert Cialdini" }) });
      }
      return undefined;
    },
    expectedAtCapStatus: "not_found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /10 of 14.*4 left out/,
  },
  {
    name: "openlibrary original-title lookup cap (cap 1)",
    source: "openlibrary",
    query: "影響力の武器",
    author: "Cialdini",
    aboveNoMatch: (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml(
          [
            ndlItem("影響力の武器 : 第一版", { author: "Cialdini, Robert", original: "Influence" }),
            ndlItem("影響力の武器 : 実践編", { author: "Cialdini, Robert", original: "Yes" }),
          ],
          2,
        );
      }
      if (url.includes("/search.json")) return Response.json({ numFound: 0, docs: [] });
      return undefined;
    },
    aboveMatch: (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml(
          [
            ndlItem("影響力の武器 : 第一版", { author: "Cialdini, Robert", original: "Influence" }),
            ndlItem("影響力の武器 : 実践編", { author: "Cialdini, Robert", original: "Yes" }),
          ],
          2,
        );
      }
      if (url.includes("/search.json")) {
        return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Influence", author: "Robert Cialdini" }) });
      }
      return undefined;
    },
    atCap: (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml([ndlItem("影響力の武器", { author: "Cialdini, Robert", original: "Influence" })], 1);
      }
      if (url.includes("/search.json")) {
        return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Influence", author: "Robert Cialdini" }) });
      }
      return undefined;
    },
    underCap: (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml(
          [
            ndlItem("影響力の武器 : 第一版", { author: "Cialdini, Robert", original: "Influence" }),
            ndlItem("影響力の武器 : 第二版", { author: "Cialdini, Robert", original: "INFLUENCE" }),
          ],
          2,
        );
      }
      if (url.includes("/search.json")) {
        return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Influence", author: "Robert Cialdini" }) });
      }
      return undefined;
    },
    expectedAtCapStatus: "found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /1 of 2.*1 left out/,
  },
  {
    name: "ndl_digital title cap (cap 2 Japanese titles)",
    source: "ndl_digital",
    query: "Sample Foreign Book",
    author: "Jane Doe",
    aboveNoMatch: (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml(
          [
            ndlItem("翻訳甲", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳乙", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳丙", { author: "Doe, Jane", original: "Sample Foreign Book" }),
          ],
          3,
        );
      }
      if (url.includes("/api/sru")) return sruXml([], 0);
      return undefined;
    },
    aboveMatch: (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml(
          [
            ndlItem("翻訳甲", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳乙", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳丙", { author: "Doe, Jane", original: "Sample Foreign Book" }),
          ],
          3,
        );
      }
      if (url.includes("/api/sru")) return sruXml([sruRecord("翻訳甲", "Doe, Jane", "100001")], 1);
      return undefined;
    },
    atCap: (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml(
          [
            ndlItem("翻訳甲", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳乙", { author: "Doe, Jane", original: "Sample Foreign Book" }),
          ],
          2,
        );
      }
      if (url.includes("/api/sru")) return sruXml([], 0);
      return undefined;
    },
    underCap: (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml(
          [
            ndlItem("翻訳甲 : 第一版", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳甲 : 第二版", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳甲 : 第三版", { author: "Doe, Jane", original: "Sample Foreign Book" }),
          ],
          3,
        );
      }
      if (url.includes("/api/sru")) return sruXml([sruRecord("翻訳甲", "Doe, Jane", "100001")], 1);
      return undefined;
    },
    expectedAtCapStatus: "not_found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /2 of 3.*1 left out/,
  },
  {
    name: "ndl_digital SRU record cap (cap 200)",
    source: "ndl_digital",
    query: "蘭学事始",
    author: "杉田玄白",
    aboveNoMatch: (url) => {
      if (url.includes("/api/opensearch")) return opensearchXml([ndlItem("蘭学事始", { author: "杉田, 玄白" })], 1);
      if (url.includes("/api/sru")) {
        return sruXml(
          Array.from({ length: 200 }, (_, i) => sruRecord(`別の本${i}`, "杉田, 玄白", String(200000 + i))),
          250,
        );
      }
      return undefined;
    },
    aboveMatch: (url) => {
      if (url.includes("/api/opensearch")) return opensearchXml([ndlItem("蘭学事始", { author: "杉田, 玄白" })], 1);
      if (url.includes("/api/sru")) {
        return sruXml(
          [
            sruRecord("蘭学事始", "杉田, 玄白", "100001"),
            ...Array.from({ length: 199 }, (_, i) => sruRecord(`別の本${i}`, "杉田, 玄白", String(200000 + i))),
          ],
          250,
        );
      }
      return undefined;
    },
    atCap: (url) => {
      if (url.includes("/api/opensearch")) return opensearchXml([ndlItem("蘭学事始", { author: "杉田, 玄白" })], 1);
      if (url.includes("/api/sru")) {
        return sruXml(
          Array.from({ length: 200 }, (_, i) => sruRecord(`別の本${i}`, "杉田, 玄白", String(200000 + i))),
          200,
        );
      }
      return undefined;
    },
    underCap: (url) => {
      if (url.includes("/api/opensearch")) return opensearchXml([ndlItem("蘭学事始", { author: "杉田, 玄白" })], 1);
      if (url.includes("/api/sru")) return sruXml([sruRecord("蘭学事始", "杉田, 玄白", "100001")], 1);
      return undefined;
    },
    expectedAtCapStatus: "not_found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /200 of 250.*50 left out/,
  },
  {
    name: "calil ISBN cap (cap 10 unique ISBNs)",
    source: "calil",
    query: "存在する本",
    author: "山田太郎",
    cfg: withCalil,
    aboveNoMatch: (url) => {
      const isbns = Array.from({ length: 12 }, (_, i) => makeIsbn13(i + 1));
      if (url.includes("/api/opensearch")) {
        return opensearchXml(isbns.map((isbn) => ndlItem("存在する本", { author: "山田, 太郎", isbn })), 12);
      }
      if (url.includes("api.calil.jp")) {
        const asked = new URL(url).searchParams.get("isbn")!.split(",");
        const books = Object.fromEntries(asked.map((isbn) => [isbn, { Tokyo_Setagaya: { status: "OK", reserveurl: "", libkey: {} } }]));
        return Response.json({ session: "s", continue: 0, books });
      }
      return undefined;
    },
    aboveMatch: (url) => {
      const isbns = Array.from({ length: 12 }, (_, i) => makeIsbn13(i + 1));
      if (url.includes("/api/opensearch")) {
        return opensearchXml(isbns.map((isbn) => ndlItem("存在する本", { author: "山田, 太郎", isbn })), 12);
      }
      if (url.includes("api.calil.jp")) {
        const asked = new URL(url).searchParams.get("isbn")!.split(",");
        const books = Object.fromEntries(
          asked.map((isbn, idx) => [
            isbn,
            { Tokyo_Setagaya: { status: "OK", reserveurl: "", libkey: idx === 0 ? { 世田谷: "貸出中" } : {} } },
          ]),
        );
        return Response.json({ session: "s", continue: 0, books });
      }
      return undefined;
    },
    atCap: (url) => {
      const isbns = Array.from({ length: 10 }, (_, i) => makeIsbn13(i + 1));
      if (url.includes("/api/opensearch")) {
        return opensearchXml(isbns.map((isbn) => ndlItem("存在する本", { author: "山田, 太郎", isbn })), 10);
      }
      if (url.includes("api.calil.jp")) {
        const asked = new URL(url).searchParams.get("isbn")!.split(",");
        const books = Object.fromEntries(asked.map((isbn) => [isbn, { Tokyo_Setagaya: { status: "OK", reserveurl: "", libkey: {} } }]));
        return Response.json({ session: "s", continue: 0, books });
      }
      return undefined;
    },
    underCap: (url) => {
      const isbns = Array.from({ length: 3 }, (_, i) => makeIsbn13(i + 1));
      if (url.includes("/api/opensearch")) {
        return opensearchXml(isbns.map((isbn) => ndlItem("存在する本", { author: "山田, 太郎", isbn })), 3);
      }
      if (url.includes("api.calil.jp")) {
        const asked = new URL(url).searchParams.get("isbn")!.split(",");
        const books = Object.fromEntries(
          asked.map((isbn, idx) => [
            isbn,
            { Tokyo_Setagaya: { status: "OK", reserveurl: "", libkey: idx === 0 ? { 世田谷: "貸出可" } : {} } },
          ]),
        );
        return Response.json({ session: "s", continue: 0, books });
      }
      return undefined;
    },
    expectedAtCapStatus: "not_found",
    expectedUnderCapStatus: "found",
    aboveDetailPattern: /10 of 12.*2 left out/,
  },
];

describe("truncation invariant across every capped source", () => {
  it.each(capCases)(
    "$name: above cap with no match reports partial, counts left out, and names source in recommendation",
    async (c) => {
      const plan = await runLookup(c.query, c.author, c.cfg?.() ?? bare, c.aboveNoMatch);
      const report = plan.sources.find((s) => s.source === c.source)!;
      expect(report.status, `${c.source}: ${report.detail ?? ""}`).toBe("partial");
      expect(report.detail).toMatch(c.aboveDetailPattern);
      expect(uncheckedList(plan)).toContain(`${c.source} (partial)`);
      expect(plan.recommendation.reason).not.toContain("Buying is the remaining route");
    },
    30000,
  );

  it.each(capCases)(
    "$name: above cap even with a match reports partial and names source in recommendation",
    async (c) => {
      const plan = await runLookup(c.query, c.author, c.cfg?.() ?? bare, c.aboveMatch);
      const report = plan.sources.find((s) => s.source === c.source)!;
      expect(report.status, `${c.source}: ${report.detail ?? ""}`).toBe("partial");
      expect(report.detail).toMatch(c.aboveDetailPattern);
      expect(uncheckedList(plan)).toContain(`${c.source} (partial)`);
    },
    30000,
  );

  it.each(capCases)(
    "$name: at cap with exact total is not partial",
    async (c) => {
      const plan = await runLookup(c.query, c.author, c.cfg?.() ?? bare, c.atCap);
      const report = plan.sources.find((s) => s.source === c.source)!;
      expect(report.status, `${c.source}: ${report.detail ?? ""}`).toBe(c.expectedAtCapStatus);
      expect(uncheckedList(plan)).not.toContain(`${c.source} (partial)`);
    },
    30000,
  );

  it.each(capCases)(
    "$name: under cap is unchanged",
    async (c) => {
      const plan = await runLookup(c.query, c.author, c.cfg?.() ?? bare, c.underCap);
      const report = plan.sources.find((s) => s.source === c.source)!;
      expect(report.status, `${c.source}: ${report.detail ?? ""}`).toBe(c.expectedUnderCapStatus);
      expect(uncheckedList(plan)).not.toContain(`${c.source} (partial)`);
    },
    30000,
  );
});

describe("truncation edge cases", () => {
  it("reports 'more than N' when upstream total is unknown and results hit the cap", async () => {
    const plan = await runLookup("Sample Foreign Book", "Jane Doe", bare, (url) =>
      url.includes("/search.json") ? Response.json({ docs: olDocs(10) }) : undefined,
    );
    const ol = plan.sources.find((s) => s.source === "openlibrary")!;
    expect(ol.status).toBe("partial");
    expect(ol.detail).toMatch(/examined 10.*more than 10/);
    expect(uncheckedList(plan)).toContain("openlibrary (partial)");
  }, 30000);

  it("reports 'more than N' when NDL omits totalResults and hits the ISBN cap", async () => {
    const plan = await runLookup("9784414304220", undefined, bare, (url) =>
      url.includes("/api/opensearch")
        ? opensearchXml(Array.from({ length: 5 }, (_, i) => ndlItem(`別の本${i}`, { author: "山田, 太郎", isbn: makeIsbn13(i + 1) })))
        : undefined,
    );
    const ndl = plan.sources.find((s) => s.source === "ndl")!;
    expect(ndl.status).toBe("partial");
    expect(ndl.detail).toMatch(/examined 5.*more than 5/);
    expect(uncheckedList(plan)).toContain("ndl (partial)");
    expect(plan.recommendation.reason).not.toContain("No catalogue record for this ISBN.");
  }, 30000);

  it("applyTruncation handles known total, unknown total, multiple checks, and preserves error/rate_limited", () => {
    expect(applyTruncation("found", { examined: 10, total: 15, unit: "hits" })).toEqual({
      status: "partial",
      detail: "examined 10 of 15 hits (5 left out)",
      truncated: true,
    });
    expect(applyTruncation("not_found", { examined: 10, total: 10, unit: "hits" })).toEqual({
      status: "not_found",
      detail: undefined,
      truncated: false,
    });
    expect(applyTruncation("found", { examined: 10, cap: 10, unit: "hits" })).toEqual({
      status: "partial",
      detail: "examined 10 hits (more than 10 possible; total unknown)",
      truncated: true,
    });
    expect(applyTruncation("found", { examined: 9, cap: 10, unit: "hits" })).toEqual({
      status: "found",
      detail: undefined,
      truncated: false,
    });
    expect(applyTruncation("error", { examined: 10, total: 12, unit: "ISBNs" }, "unfinished")).toEqual({
      status: "error",
      detail: "examined 10 of 12 ISBNs (2 left out); unfinished",
      truncated: true,
    });
    expect(applyTruncation("rate_limited", { examined: 2, total: 3, unit: "titles" }, "429")).toEqual({
      status: "rate_limited",
      detail: "examined 2 of 3 titles (1 left out); 429",
      truncated: true,
    });
    expect(
      applyTruncation("found", [
        { examined: 10, total: 20, unit: "hits" },
        { examined: 1, total: 3, unit: "original titles" },
      ]),
    ).toEqual({
      status: "partial",
      detail: "examined 10 of 20 hits (10 left out); examined 1 of 3 original titles (2 left out)",
      truncated: true,
    });
  });

  it("keeps error status when a capped source also fails", async () => {
    const isbns = Array.from({ length: 12 }, (_, i) => makeIsbn13(i + 1));
    const plan = await runLookup("存在する本", "山田太郎", withCalil(), (url) => {
      if (url.includes("/api/opensearch")) {
        return opensearchXml(isbns.map((isbn) => ndlItem("存在する本", { author: "山田, 太郎", isbn })), 12);
      }
      if (url.includes("api.calil.jp")) {
        const asked = new URL(url).searchParams.get("isbn")!.split(",");
        const books = Object.fromEntries(
          asked.map((isbn, idx) => [
            isbn,
            { Tokyo_Setagaya: { status: idx === 0 ? "Error" : "OK", reserveurl: "", libkey: {} } },
          ]),
        );
        return Response.json({ session: "s", continue: 0, books });
      }
      return undefined;
    });
    const calil = plan.sources.find((s) => s.source === "calil")!;
    expect(calil.status).toBe("error");
    expect(uncheckedList(plan)).toContain("calil (error)");
  }, 30000);

  it("keeps rate_limited status when a title-capped ndl_digital lookup is rate-limited", async () => {
    const plan = await runLookup("Sample Foreign Book", "Jane Doe", bare, (url) => {
      if (url.includes("/search.json")) return Response.json({ numFound: 1, docs: olDocs(1, { matchTitle: "Sample Foreign Book", author: "Jane Doe" }) });
      if (url.includes("/api/opensearch") && url.includes("any=")) {
        return opensearchXml(
          [
            ndlItem("翻訳甲", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳乙", { author: "Doe, Jane", original: "Sample Foreign Book" }),
            ndlItem("翻訳丙", { author: "Doe, Jane", original: "Sample Foreign Book" }),
          ],
          3,
        );
      }
      if (url.includes("/api/sru")) return new Response("", { status: 429, headers: { "retry-after": "0.01" } });
      return undefined;
    });
    const digital = plan.sources.find((s) => s.source === "ndl_digital")!;
    expect(digital.status).toBe("rate_limited");
    expect(uncheckedList(plan)).toContain("ndl_digital (rate_limited)");
  }, 40000);
});
