import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findReadingOptions, recommend } from "../src/resolve.js";
import { accessRoutes, matchNdlDigital, ndlDigitalSearch, parseNdlSru } from "../src/sources/ndlDigital.js";
import type { NdlAccess, ReadOption } from "../src/types.js";

// Fixtures are NDL Search SRU (dcndl_v3) answers recorded on 2026-12-05, with library-holding entries trimmed.
const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const T = "2026-12-05T00:00:00.000Z";
const match = (file: string, title: string, author: string) => matchNdlDigital(parseNdlSru(fx(file)).records, title, [author], T);
const byPid = (file: string, title: string, author: string, pid: string) =>
  match(file, title, author).options.filter((o) => o.pid === pid);

describe("NDL digitized copies, one real book per access level", () => {
  it("internet public: 柳田国男『蝸牛考』(刀江書院, 1930)", () => {
    expect(byPid("ndl_sru_digital_kagyuko.xml", "蝸牛考", "柳田国男", "1823865")).toMatchObject([
      { access: "internet", year: 1930, url: "https://dl.ndl.go.jp/pid/1823865", rawAccess: ["インターネット公開"] },
    ]);
  });

  it("personal and library transmission: 『蘭学事始』(大沢築地書店, 1941)", () => {
    const routes = byPid("ndl_sru_digital_rangaku_kotohajime.xml", "蘭学事始", "杉田玄白", "1063039");
    expect(routes.map((o) => o.access)).toEqual(["personal_transmission", "library_transmission"]);
    expect(routes[0]!.note).toMatch(/本登録.*日本国内に居住/);
    expect(routes[1]!.note).toMatch(/図書館送信/);
    expect(routes[0]!.rawAccess).toContain("図書館・個人送信対象");
  });

  it("NDL only: チャルディーニ『影響力の武器』(誠信書房, 1991)", () => {
    expect(match("ndl_sru_digital_influence_cialdini.xml", "影響力の武器", "Cialdini").options).toMatchObject([
      { access: "ndl_onsite", pid: "13078070", year: 1991 },
    ]);
  });

  it("does not offer a copy to a different author", () => {
    expect(match("ndl_sru_digital_kagyuko.xml", "蝸牛考", "夏目漱石").options).toEqual([]);
  });

  it("matches a copy catalogued one volume at a time, and shows which volume", () => {
    const record = (title: string) => ({ title, authors: ["夏目, 漱石, 1867-1916"], copies: [{ pid: "1", title, authors: [], lang: "ja" as const, rawAccess: ["インターネット公開"] }] });
    const titles = ["吾輩は猫である. 下巻", "吾輩は猫である 上", "吾輩は猫である. 第2巻"];
    for (const t of titles) expect(matchNdlDigital([record(t)], "吾輩は猫である", ["夏目漱石"], T).options).toMatchObject([{ title: t }]);
    expect(matchNdlDigital([record("吾輩は猫である殺人事件")], "吾輩は猫である", ["夏目漱石"], T).options).toEqual([]);
    expect(matchNdlDigital([record("天井の下")], "天井の", ["夏目漱石"], T).options).toEqual([]);
  });

  it("lists a few copies of each level and counts the rest", () => {
    const m = match("ndl_sru_digital_rangaku_kotohajime.xml", "蘭学事始", "杉田玄白");
    const count = (a: NdlAccess) => m.options.filter((o) => o.access === a).length;
    expect([count("internet"), count("personal_transmission"), count("library_transmission"), count("ndl_onsite")]).toEqual([2, 3, 3, 3]);
    expect(m.omitted).toBe(7);
  });
});

describe("accessRoutes", () => {
  it("calls a copy NDL-only only when every stated value is understood", () => {
    expect(accessRoutes(["国立国会図書館内限定公開", "図書館・個人送信対象外"])).toEqual(["ndl_onsite"]);
    expect(accessRoutes(["国立国会図書館内限定公開"])).toEqual(["ndl_onsite"]);
    expect(accessRoutes(["国立国会図書館内限定公開", "まだ知らない公開範囲"])).toEqual(["unknown"]);
    expect(accessRoutes(["図書館・個人送信対象外", "まだ知らない公開範囲"])).toEqual(["unknown"]);
    expect(accessRoutes([])).toEqual(["unknown"]);
    expect(accessRoutes(["視覚障害者等用データ送信対象"])).toEqual(["unknown"]);
  });
});

describe("parseNdlSru", () => {
  it("reads NDL's no-record diagnostic as an empty answer", () => {
    expect(parseNdlSru(fx("ndl_sru_digital_none.xml"))).toMatchObject({ total: 0, records: [] });
  });
  it("refuses to read any other answer without a record count as empty", () => {
    expect(() => parseNdlSru("<error><code>429</code><message>Too Many Requests</message></error>")).toThrow(/^unreadable answer from NDL SRU$/);
    expect(() => parseNdlSru("<html>maintenance</html>")).toThrow(/unreadable/);
    expect(() => parseNdlSru("")).toThrow(/unreadable/);
  });
});

describe("ndlDigitalSearch", () => {
  it("asks for digitized books with the main title, and keeps quotes out of the query", async () => {
    let url: URL | undefined;
    await ndlDigitalSearch('蘭学事始 : 現代語訳 "x"', "杉田玄白", async (u) => {
      url = new URL(u);
      return new Response(fx("ndl_sru_digital_none.xml"));
    });
    expect(url!.pathname).toBe("/api/sru");
    expect(url!.searchParams.get("recordSchema")).toBe("dcndl_v3");
    expect(url!.searchParams.get("query")).toBe('title = "蘭学事始" AND creator = "杉田玄白" AND dpid = ndl-dl AND mediatype = books');
  });
});

describe("recommend with digitized copies", () => {
  const copy = (access: NdlAccess): ReadOption => ({
    kind: "ndl_digital", title: "t", lang: "ja", pid: "1", url: "u", access, note: "n", rawAccess: [], source: "ndl_digital", fetchedAt: T,
  });
  const shelf: ReadOption = {
    kind: "library", isbn13: "9784414304220", lang: "ja", systemId: "S", branch: "B", state: "available", rawState: "貸出可", calilUrl: "c", source: "calil", fetchedAt: T,
  };
  const loan: ReadOption = { ...shelf, state: "on_loan", rawState: "貸出中" } as ReadOption;

  it("treats an internet copy as free", () => {
    const internet = copy("internet");
    expect(recommend([shelf, internet], []).today).toBe(internet);
  });
  it("says when the free copy is only one volume", () => {
    const volume = { ...copy("internet"), volume: "下巻" } as ReadOption;
    expect(recommend([volume], []).reason).toMatch(/one volume of the work/);
    const whole = copy("internet");
    expect(recommend([volume, whole], []).today).toBe(whole);
  });
  it("states the conditions whenever it points to personal transmission", () => {
    const personal = copy("personal_transmission");
    const r = recommend([personal, loan], []);
    expect(r.today).toBe(personal);
    expect(r.wait).toBe(loan);
    expect(r.reason).toMatch(/本登録.*residence in Japan/);
    const withShelf = recommend([personal, shelf], []);
    expect(withShelf.today).toBe(shelf);
    expect(withShelf.reason).toMatch(/本登録/);
  });
  it("never says buying is the only route when a digitized copy exists", () => {
    for (const access of ["library_transmission", "ndl_onsite", "unknown"] as const) {
      const r = recommend([copy(access)], []);
      expect(r.today).toBeUndefined();
      expect(r.reason).toMatch(/digitized copy/);
      expect(r.reason).not.toMatch(/Buying/);
    }
  });
});

describe("ndl_digital status in a lookup", () => {
  const savedCache = process.env.YOMERU_CACHE_DIR;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "yomeru-digital-"));
    process.env.YOMERU_CACHE_DIR = dir;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
    if (savedCache === undefined) delete process.env.YOMERU_CACHE_DIR;
    else process.env.YOMERU_CACHE_DIR = savedCache;
  });

  async function lookup(sru: () => Response) {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/sru")) return sru();
      if (url.includes("/api/opensearch")) return new Response(fx("ndl_opensearch_any_influence_cialdini.xml"));
      return new Response("", { status: 404 });
    }));
    return findReadingOptions({ query: "影響力の武器", author: "Cialdini" }, { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 30000 });
  }
  const status = (plan: Awaited<ReturnType<typeof lookup>>) => plan.sources.find((s) => s.source === "ndl_digital");

  it("searches by the catalogue's family name, so a full name typed as one word does not drop copies", async () => {
    const queries: string[] = [];
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/sru")) {
        queries.push(new URL(url).searchParams.get("query")!);
        return new Response(fx("ndl_sru_digital_none.xml"));
      }
      if (url.includes("/api/opensearch")) return new Response(fx("ndl_opensearch_title_wagahai.xml").replace("</channel>", "<item><category>図書</category><dc:title>吾輩は猫である</dc:title><dc:creator>夏目, 漱石, 1867-1916</dc:creator></item></channel>"));
      return new Response("", { status: 404 });
    }));
    await findReadingOptions({ query: "吾輩は猫である", author: "夏目漱石" }, { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 30000 });
    expect(queries[0]).toContain('creator = "夏目" AND');
  }, 40000);

  it("found: returns the copy as a reading option", async () => {
    const plan = await lookup(() => new Response(fx("ndl_sru_digital_influence_cialdini.xml")));
    expect(status(plan)?.status).toBe("found");
    expect(plan.options.filter((o) => o.kind === "ndl_digital")).toMatchObject([{ access: "ndl_onsite", pid: "13078070" }]);
  }, 40000);

  it("not_found only when NDL answered that there is no record", async () => {
    expect(status(await lookup(() => new Response(fx("ndl_sru_digital_none.xml"))))?.status).toBe("not_found");
  }, 40000);

  it("partial when the hits were truncated and none matched", async () => {
    const truncated = fx("ndl_sru_digital_kagyuko.xml").replace("<numberOfRecords>8<", "<numberOfRecords>900<");
    const s = status(await lookup(() => new Response(truncated)));
    expect(s).toMatchObject({ status: "partial", detail: expect.stringMatching(/8 of 900/) });
  }, 40000);

  it("error when the answer is unreadable, never not_found", async () => {
    const plan = await lookup(() => new Response("<html>maintenance</html>"));
    expect(status(plan)?.status).toBe("error");
    expect(plan.recommendation.reason).toMatch(/ndl_digital \(error\)/);
    expect(plan.recommendation.reason).not.toMatch(/Buying is the remaining route/);
  }, 40000);

  it("rate_limited on NDL's 429", async () => {
    const plan = await lookup(() => new Response("", { status: 429, headers: { "retry-after": "0.01" } }));
    expect(status(plan)?.status).toBe("rate_limited");
  }, 40000);

  it.each([
    ["without a record", () => new Response("<rss><channel><openSearch:totalResults>0</openSearch:totalResults></channel></rss>")],
    ["unreachable", () => new Response("", { status: 503 })],
  ])("is reported as skipped when the ISBN lookup is %s, never left out", async (_, ndl) => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => ndl()));
    const plan = await findReadingOptions({ query: "9784000000000", author: "夏目漱石" }, { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 30000 });
    expect(plan.sources.find((s) => s.source === "ndl_digital")).toMatchObject({ status: "skipped", detail: expect.stringMatching(/ISBN/) });
  }, 40000);

  it("is searched when the only edition is neither Japanese nor English", async () => {
    const queries: string[] = [];
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/sru")) {
        queries.push(new URL(url).searchParams.get("query")!);
        return new Response(fx("ndl_sru_digital_none.xml"));
      }
      if (url.includes("/isbn/9782070612758.json")) return Response.json({ key: "/books/x", title: "Le Petit Prince", languages: [{ key: "/languages/fre" }], authors: [{ key: "/authors/a" }] });
      if (url.includes("/authors/a.json")) return Response.json({ name: "Antoine de Saint-Exupéry" });
      return new Response("", { status: 404 });
    }));
    const plan = await findReadingOptions({ query: "9782070612758" }, { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 30000 });
    expect(plan.editions.map((e) => e.lang)).toEqual(["other"]);
    expect(queries[0]).toContain('title = "Le Petit Prince"');
    expect(status(plan)?.status).toBe("not_found");
  }, 40000);
});
