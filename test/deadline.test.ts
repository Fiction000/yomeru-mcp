import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEADLINE_MS, MAX_DEADLINE_MS, configFromEnv, findReadingOptions, parseDeadline } from "../src/resolve.js";

const savedCache = process.env.YOMERU_CACHE_DIR;
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedCache === undefined) delete process.env.YOMERU_CACHE_DIR;
  else process.env.YOMERU_CACHE_DIR = savedCache;
});

describe("parseDeadline", () => {
  it("rejects non-finite or non-positive values and caps huge ones", () => {
    for (const v of ["Infinity", "NaN", "-5", "0", "", undefined, "abc"]) expect(parseDeadline(v)).toBeUndefined();
    expect(parseDeadline("99999999999")).toBe(MAX_DEADLINE_MS);
    expect(parseDeadline("5000")).toBe(5000);
    expect(configFromEnv({ YOMERU_DEADLINE_MS: "Infinity" }).deadlineMs).toBeUndefined();
    expect(DEFAULT_DEADLINE_MS).toBeLessThan(60000);
  });
});

describe("request deadline", () => {
  it("answers on time and reports a stalled source as unknown, not absent", async () => {
    process.env.YOMERU_CACHE_DIR = mkdtempSync(join(tmpdir(), "yomeru-deadline-"));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.includes("gutenberg")) {
          // A catalogue download that never finishes (until aborted).
          return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
        }
        return new Response("", { status: 404 });
      }),
    );
    const t0 = Date.now();
    const plan = await findReadingOptions(
      { query: "Pride and Prejudice", author: "Jane Austen" },
      { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 1500 },
    );
    expect(Date.now() - t0).toBeLessThan(4000);
    const g = plan.sources.find((s) => s.source === "gutenberg");
    expect(g?.status).toBe("error");
    expect(g?.detail).toMatch(/no answer within/);
    expect(plan.recommendation.reason).not.toMatch(/Buying is the remaining route/);
  }, 20000);

  it("keeps an answer that is already there when an earlier source used up the time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yomeru-ready-"));
    process.env.YOMERU_CACHE_DIR = dir;
    writeFileSync(join(dir, "pg_catalog.csv.gz"), gzipSync(readFileSync(new URL("./fixtures/pg_catalog_sample.csv", import.meta.url))));
    vi.resetModules();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.includes("ndlsearch")) return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
        return new Response("", { status: 404 });
      }),
    );
    const fresh = await import("../src/resolve.js");
    const plan = await fresh.findReadingOptions(
      { query: "Pride and Prejudice", author: "Jane Austen" },
      { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 1500 },
    );
    expect(plan.sources.find((s) => s.source === "ndl")?.status).toBe("error");
    expect(plan.sources.find((s) => s.source === "gutenberg")?.status).toBe("found");
  }, 20000);
});
