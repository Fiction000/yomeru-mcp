import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sample = readFileSync(new URL("./fixtures/pg_catalog_sample.csv", import.meta.url), "utf8");
const savedCache = process.env.YOMERU_CACHE_DIR;
const downloaded = new Date("2026-11-01T00:00:00.000Z");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yomeru-pg-"));
  process.env.YOMERU_CACHE_DIR = dir;
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
  if (savedCache === undefined) delete process.env.YOMERU_CACHE_DIR;
  else process.env.YOMERU_CACHE_DIR = savedCache;
});

function oldCache() {
  const file = join(dir, "pg_catalog.csv.gz");
  writeFileSync(file, gzipSync(sample));
  utimesSync(file, downloaded, downloaded);
}

async function lookup(query: string, author: string) {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => {
    if (/gutenberg/.test(url)) return new Response("down", { status: 503 });
    return new Response("", { status: 404 });
  }));
  const { findReadingOptions } = await import("../src/resolve.js");
  const plan = await findReadingOptions({ query, author }, { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 20000 });
  return { plan, gutenberg: plan.sources.find((s) => s.source === "gutenberg")! };
}

describe("Gutenberg catalogue download failure", () => {
  it("answers from the old copy and says when it was fetched", async () => {
    oldCache();
    const { plan, gutenberg } = await lookup("Pride and Prejudice", "Jane Austen");
    expect(gutenberg).toMatchObject({ status: "found", fetchedAt: downloaded.toISOString() });
    expect(gutenberg.detail).toContain(`fetched ${downloaded.toISOString()}`);
    expect(plan.options.find((o) => o.kind === "public_domain" && o.source === "gutenberg")).toMatchObject({
      url: "https://www.gutenberg.org/ebooks/1342",
      fetchedAt: downloaded.toISOString(),
    });
  }, 30000);

  it("does not claim the download failed while it is still running", async () => {
    oldCache();
    const { loadGutenberg } = await import("../src/sources/gutenberg.js");
    await loadGutenberg(() => new Promise<Response>(() => undefined), 20);
    const { gutenberg } = await lookup("Pride and Prejudice", "Jane Austen");
    expect(gutenberg.detail).toMatch(/failed or is still running/);
    expect(gutenberg.detail).toContain(`fetched ${downloaded.toISOString()}`);
  }, 30000);

  it("does not call a miss in the old copy not_found", async () => {
    oldCache();
    const { plan, gutenberg } = await lookup("A Book Added Yesterday", "Jane Austen");
    expect(gutenberg).toMatchObject({ status: "partial", fetchedAt: downloaded.toISOString() });
    expect(plan.recommendation.reason).toMatch(/gutenberg \(partial\)/);
    expect(plan.recommendation.reason).not.toMatch(/Buying is the remaining route/);
  }, 30000);

  it("reports error, never not_found, when there is no copy at all", async () => {
    const { plan, gutenberg } = await lookup("Pride and Prejudice", "Jane Austen");
    expect(gutenberg.status).toBe("error");
    expect(gutenberg.detail).toMatch(/503/);
    expect(plan.recommendation.reason).not.toMatch(/Buying is the remaining route/);
  }, 30000);

  it("serves the old copy when the download hangs, then picks up the refresh", async () => {
    oldCache();
    const { loadGutenberg } = await import("../src/sources/gutenberg.js");
    let release!: (r: Response) => void;
    const hanging = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
    const first = await loadGutenberg(hanging, 20);
    expect(first).toMatchObject({ stale: true, fetchedAt: downloaded.toISOString() });
    release(new Response(gzipSync(sample)));
    await vi.waitFor(async () => expect((await loadGutenberg(hanging, 20)).stale).toBe(false));
    expect(hanging).toHaveBeenCalledTimes(1);
  });

  it("does not retry on every lookup after a failure, and does retry later", async () => {
    oldCache();
    const { loadGutenberg } = await import("../src/sources/gutenberg.js");
    const down = vi.fn(async (): Promise<Response> => {
      throw new Error("unreachable");
    });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    expect((await loadGutenberg(down, 1000)).stale).toBe(true);
    await loadGutenberg(down, 1000);
    expect(down).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(start + 11 * 60 * 1000);
    await loadGutenberg(down, 1000);
    expect(down).toHaveBeenCalledTimes(4);
  });
});
