import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findReadingOptions } from "../src/resolve.js";

afterEach(() => vi.unstubAllGlobals());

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
});
