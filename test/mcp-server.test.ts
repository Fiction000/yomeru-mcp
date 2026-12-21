import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/index.js";
import type { Config } from "../src/resolve.js";
import * as aozoraMood from "../src/sources/aozoraMood.js";
import { isAozoraMoodIndexLoaded } from "../src/sources/aozoraMood.js";

interface RpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class StdioHarness {
  private stdin = new PassThrough();
  private stdout = new PassThrough();
  private buf = "";
  private pending = new Map<number, (msg: RpcResponse) => void>();
  private nextId = 1;
  private server: ReturnType<typeof createServer>;

  constructor(cfg: Config) {
    this.server = createServer(cfg);
    this.stdout.setEncoding("utf8");
    this.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      for (;;) {
        const idx = this.buf.indexOf("\n");
        if (idx === -1) break;
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as RpcResponse;
        if (typeof msg.id === "number") {
          const resolve = this.pending.get(msg.id);
          if (resolve) {
            this.pending.delete(msg.id);
            resolve(msg);
          }
        }
      }
    });
  }

  async start() {
    await this.server.connect(new StdioServerTransport(this.stdin, this.stdout));
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}) {
    this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async initialize() {
    const res = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.1" },
    });
    this.notify("notifications/initialized");
    return res;
  }

  async close() {
    this.stdin.end();
    await this.server.close();
  }
}

const bareCfg: Config = { librarySystemIds: [], jurisdiction: "JP", deadlineMs: 5000 };
const keyedCfg: Config = { ...bareCfg, calilAppkey: "test-calil-secret-key" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MCP server protocol contract (stdio JSON-RPC)", () => {
  it("sends concise server instructions under 2,000 chars in initialize", async () => {
    const h = new StdioHarness(bareCfg);
    await h.start();
    try {
      const init = await h.initialize();
      const instructions = init.result?.instructions;
      expect(typeof instructions).toBe("string");
      const text = instructions as string;
      expect(text.length).toBeGreaterThanOrEqual(800);
      expect(text.length).toBeLessThan(2000);
      expect(text).toMatch(/^yomeru\b/i);
      expect(text).toMatch(/not_found/);
      expect(text).toMatch(/unknown/i);
      expect(text).toMatch(/untrusted/i);
      expect(text).toMatch(/\bauthor\b/);
      expect(text).toMatch(/list_libraries/);
      expect(text).toMatch(/YOMERU_LIBRARIES/);
      expect(text).toMatch(/discover_aozora_by_mood/);
    } finally {
      await h.close();
    }
  });

  it("omits list_libraries from tools/list when CALIL_APPKEY is unset and registers it when set", async () => {
    const withoutKey = new StdioHarness(bareCfg);
    await withoutKey.start();
    try {
      await withoutKey.initialize();
      const res = await withoutKey.request("tools/list");
      const tools = res.result?.tools as Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
        annotations?: Record<string, unknown>;
      }>;
      expect(tools.map((t) => t.name)).toEqual(["find_reading_options", "discover_aozora_by_mood"]);
      // Index stays lazy until discover_aozora_by_mood is actually invoked.
      expect(isAozoraMoodIndexLoaded()).toBe(false);

      const findTool = tools[0]!;
      expect(findTool.inputSchema.additionalProperties).toBe(false);
      expect(findTool.description).toMatch(/45 seconds/i);
      expect(findTool.description).toMatch(/8 MB/i);
      expect(findTool.description).toMatch(/CALIL_APPKEY.*YOMERU_LIBRARIES/);
      expect(findTool.description).toMatch(/Kindle/i);
      expect(findTool.description).not.toMatch(/Every title, author, branch name, status and URL in the result comes from public catalogues/i);

      const moodTool = tools[1]!;
      expect(moodTool.inputSchema.additionalProperties).toBe(false);
      expect(moodTool.annotations).toEqual({ readOnlyHint: true, openWorldHint: false, idempotentHint: true });
      expect(moodTool.description).toMatch(/untrusted/i);
      expect(moodTool.description).toMatch(/583/);
    } finally {
      await withoutKey.close();
    }

    const withKey = new StdioHarness(keyedCfg);
    await withKey.start();
    try {
      await withKey.initialize();
      const res = await withKey.request("tools/list");
      const tools = res.result?.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>;
      expect(tools.map((t) => t.name)).toEqual(["find_reading_options", "discover_aozora_by_mood", "list_libraries"]);
      expect(tools[1]!.inputSchema.additionalProperties).toBe(false);
      expect(tools[2]!.inputSchema.additionalProperties).toBe(false);
    } finally {
      await withKey.close();
    }
  });

  it("rejects unknown arguments with -32602 before invoking handlers", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error("handler must not be reached"));
    vi.stubGlobal("fetch", fetchSpy);

    const h = new StdioHarness(keyedCfg);
    await h.start();
    try {
      await h.initialize();

      const findRes = await h.request("tools/call", {
        name: "find_reading_options",
        arguments: { query: "Influence", authour: "Cialdini" },
      });
      expect(findRes.result?.isError).toBe(true);
      const findText = ((findRes.result?.content as Array<{ text: string }>)[0]!).text;
      expect(findText).toContain("-32602");
      expect(findText).toContain("authour");

      const libRes = await h.request("tools/call", {
        name: "list_libraries",
        arguments: { pref: "東京都", bogusArg: "x" },
      });
      expect(libRes.result?.isError).toBe(true);
      const libText = ((libRes.result?.content as Array<{ text: string }>)[0]!).text;
      expect(libText).toContain("-32602");
      expect(libText).toContain("bogusArg");

      const moodRes = await h.request("tools/call", {
        name: "discover_aozora_by_mood",
        arguments: { mood: "quiet", extraKey: 1 },
      });
      expect(moodRes.result?.isError).toBe(true);
      const moodText = ((moodRes.result?.content as Array<{ text: string }>)[0]!).text;
      expect(moodText).toContain("-32602");
      expect(moodText).toContain("extraKey");

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it("runs discover_aozora_by_mood locally without network calls and rejects invalid minute ranges", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error("discover_aozora_by_mood must not make network calls"));
    vi.stubGlobal("fetch", fetchSpy);

    const h = new StdioHarness(bareCfg);
    await h.start();
    try {
      await h.initialize();

      const badRange = await h.request("tools/call", {
        name: "discover_aozora_by_mood",
        arguments: { min_minutes: 30, max_minutes: 10 },
      });
      expect(badRange.result?.isError).toBe(true);
      const badText = ((badRange.result?.content as Array<{ text: string }>)[0]!).text;
      expect(badText).toBe("Invalid range: min_minutes must be less than or equal to max_minutes.");

      const okRes = await h.request("tools/call", {
        name: "discover_aozora_by_mood",
        arguments: { mood: "quiet", season: "winter", max_minutes: 15, limit: 3 },
      });
      expect(okRes.result?.isError).toBeFalsy();
      const parsed = JSON.parse(((okRes.result?.content as Array<{ text: string }>)[0]!).text) as {
        total_matches: number;
        returned_count: number;
        dataset: { clean_works_count: number; canonical_synopsis_count: number; unverified_drafts_excluded: boolean; quarantined_excluded: number };
        results: Array<{ work_id: string; reading_minutes: number; season: string; primary_mood: string | null; secondary_mood: string | null }>;
      };
      expect(parsed.dataset.clean_works_count).toBe(2986);
      expect(parsed.dataset.canonical_synopsis_count).toBe(583);
      expect(parsed.dataset.unverified_drafts_excluded).toBe(true);
      expect(parsed.dataset.quarantined_excluded).toBe(14);
      expect(parsed.total_matches).toBeGreaterThan(0);
      expect(parsed.returned_count).toBe(3);
      expect(parsed.results).toHaveLength(3);
      for (const w of parsed.results) {
        expect(w.work_id).toMatch(/^\d{6}$/);
        expect(w.season).toBe("winter");
        expect(w.reading_minutes).toBeLessThanOrEqual(15);
        expect(w.primary_mood === "quiet" || w.secondary_mood === "quiet").toBe(true);
      }

      expect(isAozoraMoodIndexLoaded()).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it("sanitizes unexpected load/parse exceptions from discover_aozora_by_mood without leaking local paths", async () => {
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(aozoraMood, "discoverAozoraByMood").mockImplementationOnce(() => {
      throw new Error("ENOENT: no such file or directory, open '/private/secret-mood-dir-999/aozora-mood-index.json.br'");
    });

    const h = new StdioHarness(bareCfg);
    await h.start();
    try {
      await h.initialize();
      const res = await h.request("tools/call", {
        name: "discover_aozora_by_mood",
        arguments: { mood: "quiet" },
      });
      expect(res.result?.isError).toBe(true);
      const errText = ((res.result?.content as Array<{ text: string }>)[0]!).text;
      expect(errText).toBe("Aozora Bunko catalogue could not be loaded; try again later");
      expect(errText).not.toContain("secret-mood-dir-999");
      expect(errText).not.toContain("ENOENT");
      expect(stderrSpy).toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it("rejects list_libraries calls when CALIL_APPKEY is unset", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error("must not be called"));
    vi.stubGlobal("fetch", fetchSpy);

    const h = new StdioHarness(bareCfg);
    await h.start();
    try {
      await h.initialize();
      const res = await h.request("tools/call", {
        name: "list_libraries",
        arguments: { pref: "東京都" },
      });
      expect(res.result?.isError).toBe(true);
      const text = ((res.result?.content as Array<{ text: string }>)[0]!).text;
      expect(text).toContain("-32602");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it("preserves list_libraries output field names and sanitizes upstream HTML/parse errors", async () => {
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json([
            { systemid: "Tokyo_Setagaya", systemname: "東京都世田谷区", formal: "世田谷区立中央図書館", pref: "東京都", city: "世田谷区" },
          ]),
        )
        .mockResolvedValueOnce(
          new Response("<html><body>SECRET_CALIL_LIST_HTML_888</body></html>", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
    );

    const h = new StdioHarness(keyedCfg);
    await h.start();
    try {
      await h.initialize();

      const okRes = await h.request("tools/call", {
        name: "list_libraries",
        arguments: { pref: "東京都", city: "世田谷区" },
      });
      expect(okRes.result?.isError).toBeFalsy();
      const parsed = JSON.parse(((okRes.result?.content as Array<{ text: string }>)[0]!).text) as Array<Record<string, unknown>>;
      expect(parsed).toEqual([
        { systemid: "Tokyo_Setagaya", systemname: "東京都世田谷区", branches: ["世田谷区立中央図書館"] },
      ]);

      const errRes = await h.request("tools/call", {
        name: "list_libraries",
        arguments: { pref: "東京都" },
      });
      expect(errRes.result?.isError).toBe(true);
      const errText = ((errRes.result?.content as Array<{ text: string }>)[0]!).text;
      expect(errText).not.toContain("SECRET_CALIL_LIST_HTML_888");
      expect(errText).not.toMatch(/Unexpected token|<html/i);

      const stderrText = stderrSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(stderrText).not.toContain("test-calil-secret-key");
    } finally {
      await h.close();
    }
  });
});

describe("README factual alignment", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

  it("clarifies that owned titles are not sent to external catalogues while returned to the MCP client", () => {
    expect(readme).not.toContain("titles never leave your machine");
    expect(readme).toMatch(/external catalogues.*MCP client/i);
  });

  it("clarifies that author family-name filtering applies when author is passed", () => {
    expect(readme).toMatch(/when you pass `author`, only records that also share an author family name are kept/i);
  });
});
