import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findReadingOptions } from "../src/resolve.js";
import { readCheck } from "../src/sources/calil.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const savedCache = process.env.YOMERU_CACHE_DIR;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yomeru-lib-"));
  process.env.YOMERU_CACHE_DIR = dir;
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
  if (savedCache === undefined) delete process.env.YOMERU_CACHE_DIR;
  else process.env.YOMERU_CACHE_DIR = savedCache;
});

function stub(calil: (url: string) => Response) {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => {
    if (url.includes("api.calil.jp")) return calil(url);
    if (url.includes("/api/sru")) return new Response(fx("ndl_sru_digital_none.xml"));
    if (url.includes("/api/opensearch")) return new Response(fx("ndl_opensearch_any_influence_cialdini.xml"));
    return new Response("", { status: 404 });
  }));
}
const query = { query: "影響力の武器", author: "Cialdini" };

describe("reservation links", () => {
  it("gives each held branch its system's reservation page and says to check the queue at the library", async () => {
    // Response shape from the example in https://calil.jp/doc/api_ref.html (no hold count in it).
    stub((url) => {
      const isbn = new URL(url).searchParams.get("isbn")!.split(",")[0]!;
      return Response.json({
        session: "s",
        continue: 0,
        books: { [isbn]: { Tokyo_Setagaya: { status: "OK", reserveurl: "https://libweb.example/reserve/123", libkey: { 世田谷: "貸出中", 経堂: "予約中" } } } },
      });
    });
    const plan = await findReadingOptions(query, { calilAppkey: "k", librarySystemIds: ["Tokyo_Setagaya"], jurisdiction: "JP", deadlineMs: 30000 });
    const held = plan.options.filter((o) => o.kind === "library");
    expect(held.map((o) => o.kind === "library" && [o.branch, o.reserveUrl])).toEqual([
      ["世田谷", "https://libweb.example/reserve/123"],
      ["経堂", "https://libweb.example/reserve/123"],
    ]);
    expect(plan.notes.join("\n")).toContain("予約件数は図書館で確認");
  }, 40000);

  it("passes on only web links as reservation pages", () => {
    const r = readCheck(
      { session: "s", continue: 0, books: { "9784414304220": { S: { status: "OK", reserveurl: "javascript:alert(1)", libkey: { B: "貸出可" } } } } },
      new Map([["9784414304220", { isbn13: "9784414304220", lang: "ja" as const }]]),
      "T",
    );
    expect(r.options[0]).toMatchObject({ reserveUrl: undefined });
  });
});

describe("no Calil key", () => {
  it.each([
    [{ librarySystemIds: [] }, "CALIL_APPKEY and YOMERU_LIBRARIES are unset"],
    [{ librarySystemIds: ["Tokyo_Setagaya"] }, "CALIL_APPKEY is unset"],
    [{ librarySystemIds: [], calilAppkey: "k" }, "YOMERU_LIBRARIES is unset"],
  ])("names what is unset in the source status and the recommendation", async (cfg, expected) => {
    stub(() => {
      throw new Error("Calil must not be called");
    });
    const plan = await findReadingOptions(query, { ...cfg, jurisdiction: "JP", deadlineMs: 30000 });
    const calil = plan.sources.find((s) => s.source === "calil")!;
    expect(calil.status).toBe("skipped");
    expect(calil.detail).toContain(expected);
    expect(plan.recommendation.reason).toContain(expected);
  }, 40000);

  it("says so for an ISBN with no catalogue record too", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response("<rss><channel><openSearch:totalResults>0</openSearch:totalResults></channel></rss>")));
    const plan = await findReadingOptions({ query: "9784000000000" }, { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 30000 });
    expect(plan.recommendation.reason).toMatch(/No catalogue record.*CALIL_APPKEY/);
  }, 40000);
});
