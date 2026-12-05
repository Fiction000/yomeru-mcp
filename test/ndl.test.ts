import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findReadingOptions, recommend } from "../src/resolve.js";
import { ndlByTitle, ndlTranslations, parseNdlOpenSearch } from "../src/sources/ndl.js";
import type { SourceReport } from "../src/types.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const savedCache = process.env.YOMERU_CACHE_DIR;

afterEach(() => {
  vi.unstubAllGlobals();
  if (savedCache === undefined) delete process.env.YOMERU_CACHE_DIR;
  else process.env.YOMERU_CACHE_DIR = savedCache;
});

describe("ndl pagination and truncation", () => {
  it("counts raw returned items alongside totalResults", () => {
    const parsed = parseNdlOpenSearch(fx("ndl_opensearch_title_wagahai.xml"));
    expect(parsed.total).toBe(211);
    expect((parsed as { returned?: number }).returned).toBe(10);
  });

  it("queries NDL title and translation searches for books with cnt=200", async () => {
    const urls: URL[] = [];
    const fakeFetch = async (url: string) => {
      urls.push(new URL(url));
      return new Response("<rss><channel><openSearch:totalResults>0</openSearch:totalResults></channel></rss>", { status: 200 });
    };

    await ndlByTitle("吾輩は猫である", "夏目漱石", fakeFetch);
    await ndlByTitle("吾輩は猫である", undefined, fakeFetch);
    await ndlTranslations("Influence", "cialdini", fakeFetch);

    expect(urls[0]!.searchParams.get("mediatype")).toBe("books");
    expect(urls[0]!.searchParams.get("cnt")).toBe("200");
    expect(urls[1]!.searchParams.get("mediatype")).toBe("books");
    expect(urls[1]!.searchParams.get("cnt")).toBe("200");
    expect(urls[2]!.searchParams.get("mediatype")).toBe("books");
  });

  it("reports NDL as partial when total exceeds returned items and nothing matches", async () => {
    process.env.YOMERU_CACHE_DIR = mkdtempSync(join(tmpdir(), "yomeru-ndl-partial-"));
    const wagahaiXml = fx("ndl_opensearch_title_wagahai.xml");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("ndlsearch.ndl.go.jp")) {
          return new Response(wagahaiXml, { status: 200, headers: { "content-type": "application/xml" } });
        }
        return new Response("", { status: 404 });
      }),
    );

    const plan = await findReadingOptions(
      { query: "吾輩は猫である", author: "夏目漱石" },
      { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 5000 },
    );

    const ndl = plan.sources.find((s) => s.source === "ndl");
    expect(ndl?.status).toBe("partial");
    expect(ndl?.detail).toMatch(/10 of 211/);
    expect(plan.recommendation.reason).toMatch(/ndl \(partial\)/);
    expect(plan.recommendation.reason).not.toMatch(/Buying is the remaining route/);
  });

  it("still reports NDL as not_found when all hits were inspected and none matched", async () => {
    process.env.YOMERU_CACHE_DIR = mkdtempSync(join(tmpdir(), "yomeru-ndl-notfound-"));
    const completeXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:openSearch="http://a9.com/-/spec/opensearchrss/1.0/">
<channel>
  <openSearch:totalResults>1</openSearch:totalResults>
  <item>
    <category>図書</category>
    <dc:title>別の本</dc:title>
    <dc:creator>夏目漱石</dc:creator>
  </item>
</channel>
</rss>`;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("ndlsearch.ndl.go.jp")) {
          return new Response(completeXml, { status: 200, headers: { "content-type": "application/xml" } });
        }
        return new Response("", { status: 404 });
      }),
    );

    const plan = await findReadingOptions(
      { query: "存在しない本", author: "夏目漱石" },
      { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 5000 },
    );

    const ndl = plan.sources.find((s) => s.source === "ndl");
    expect(ndl?.status).toBe("not_found");
  });

  it("never treats partial status as a definite absence in recommendation", () => {
    const partial: SourceReport[] = [{ source: "ndl", status: "partial" as SourceReport["status"], fetchedAt: "2026-12-05T00:00:00.000Z" }];
    const r = recommend([], partial);
    expect(r.reason).toMatch(/ndl \(partial\)/);
    expect(r.reason).not.toMatch(/Buying is the remaining route/);
  });
});
