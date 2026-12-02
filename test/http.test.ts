import { afterEach, describe, expect, it, vi } from "vitest";
import { politeFetch, RateLimited, TooLarge } from "../src/http.js";

const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

describe("politeFetch", () => {
  afterEach(() => vi.unstubAllGlobals());
  process.env.YOMERU_CACHE_DIR = `${process.env.TMPDIR ?? "/tmp"}/yomeru-test-${process.pid}`;

  it("retries an NDL timeout once", async () => {
    const f = vi.fn().mockRejectedValueOnce(timeout()).mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", f);
    const r = await politeFetch(`https://ndlsearch.ndl.go.jp/api/opensearch?t=${Date.now()}`);
    expect(await r.text()).toBe("ok");
    expect(f).toHaveBeenCalledTimes(2);
  }, 15000);

  it("gives up after the second NDL timeout", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(timeout()));
    await expect(politeFetch(`https://ndlsearch.ndl.go.jp/api/opensearch?u=${Date.now()}`)).rejects.toThrow(/timeout/);
  }, 15000);

  it("turns a persistent 429 into RateLimited, never an empty answer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response("busy", { status: 429, headers: { "retry-after": "0" } })));
    await expect(politeFetch(`https://ndlsearch.ndl.go.jp/api/opensearch?v=${Date.now()}`)).rejects.toBeInstanceOf(RateLimited);
  }, 30000);

  it("refuses an oversized body instead of buffering it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(new Uint8Array(2048), { status: 200 })));
    await expect(politeFetch(`https://www.aozora.gr.jp/x?${Date.now()}`, { maxBytes: 1024 })).rejects.toBeInstanceOf(TooLarge);
  }, 15000);
});
