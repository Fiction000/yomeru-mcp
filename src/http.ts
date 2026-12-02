import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export const USER_AGENT = `yomeru-mcp/${pkg.version} (+https://github.com/Fiction000/yomeru-mcp)`;

export class RateLimited extends Error {
  constructor(public host: string) {
    super(`rate limited by ${host}`);
  }
}

export class HttpError extends Error {
  constructor(public status: number, public url: string) {
    super(`HTTP ${status} from ${new URL(url).host}`);
  }
}

/** Minimum gap between requests to one host. Requests to a host run one at a time. */
const MIN_INTERVAL_MS: Record<string, number> = {
  "ndlsearch.ndl.go.jp": 2000,
  "openlibrary.org": 1000,
  "gutendex.com": 500,
  "api.calil.jp": 2000,
  "www.aozora.gr.jp": 1000,
};

/**
 * NDL latency swings from 0.1s to 40s+ for the same query, and a timed-out
 * query is usually answered fast on the next try (the server finishes and
 * caches it), so a timeout gets one retry.
 */
const TIMEOUT_MS: Record<string, number> = { "ndlsearch.ndl.go.jp": 30000 };
const RETRY_ON_TIMEOUT = new Set(["ndlsearch.ndl.go.jp"]);

const isTimeout = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

const queues = new Map<string, Promise<unknown>>();
const lastAt = new Map<string, number>();

export type Fetcher = (url: string, init?: { timeoutMs?: number; maxBytes?: number }) => Promise<Response>;

/** Largest body accepted from any source. The biggest real one (Gutenberg catalogue) is about 6 MB. */
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

export class TooLarge extends Error {
  constructor(public host: string, limit: number) {
    super(`response from ${host} exceeded ${limit} bytes`);
  }
}

async function readCapped(r: Response, limit: number, host: string): Promise<ArrayBuffer> {
  if (Number(r.headers.get("content-length") ?? 0) > limit) {
    await r.body?.cancel().catch(() => {});
    throw new TooLarge(host, limit);
  }
  if (!r.body) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
    n += c.byteLength;
    if (n > limit) {
      await r.body?.cancel().catch(() => {});
      throw new TooLarge(host, limit);
    }
    chunks.push(c);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out.buffer;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function politeOnce(url: string, timeoutMs: number): Promise<Response> {
  const host = new URL(url).host;
  const gap = MIN_INTERVAL_MS[host] ?? 1000;
  const wait = (lastAt.get(host) ?? 0) + gap - Date.now();
  if (wait > 0) await sleep(wait);
  lastAt.set(host, Date.now());
  return fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "*/*" },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "follow",
  });
}

/**
 * Serial, rate-limited GET. NDL's 429 is a shared concurrency cap that clears
 * within seconds, so a 429 gets two backoffs (honouring Retry-After up to 10s)
 * before RateLimited is thrown and the caller reports an unknown, not an absence.
 */
const politeQueued: Fetcher = (url, init) => {
  const host = new URL(url).host;
  const timeoutMs = init?.timeoutMs ?? TIMEOUT_MS[host] ?? 15000;
  const maxBytes = init?.maxBytes ?? DEFAULT_MAX_BYTES;
  const run = async () => {
    const once = async () => {
      try {
        const r = await politeOnce(url, timeoutMs);
        // Read the body under the same timeout, so a stalled body also counts as a timeout.
        const body = await readCapped(r, maxBytes, host);
        return new Response(body, { status: r.status, headers: r.headers });
      } catch (e) {
        if (!RETRY_ON_TIMEOUT.has(host) || !isTimeout(e)) throw e;
        const r = await politeOnce(url, timeoutMs);
        return new Response(await readCapped(r, maxBytes, host), { status: r.status, headers: r.headers });
      }
    };
    let res = await once();
    for (const backoff of [3000, 6000]) {
      if (res.status !== 429) break;
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : backoff, 10000));
      res = await once();
    }
    if (res.status === 429) throw new RateLimited(host);
    if (!res.ok && res.status !== 404) throw new HttpError(res.status, url);
    return res;
  };
  const prev = queues.get(host) ?? Promise.resolve();
  const next = prev.then(run, run);
  queues.set(host, next.catch(() => undefined));
  return next;
};

export function cacheDir(): string {
  return process.env.YOMERU_CACHE_DIR ?? join(homedir(), ".cache", "yomeru-mcp");
}

/** Catalogue answers change slowly; a day-old answer is fine and spares the free APIs. */
const RESPONSE_TTL_MS = 24 * 3600 * 1000;
const CACHEABLE = new Set(["ndlsearch.ndl.go.jp", "openlibrary.org"]);

export const politeFetch: Fetcher = async (url, init) => {
  const host = new URL(url).host;
  if (!CACHEABLE.has(host)) return politeQueued(url, init);
  const file = join(cacheDir(), "http", createHash("sha256").update(url).digest("hex"));
  try {
    if (Date.now() - (await stat(file)).mtimeMs < RESPONSE_TTL_MS) {
      const { status, type, body } = JSON.parse(await readFile(file, "utf8")) as { status: number; type: string; body: string };
      return new Response(body, { status, headers: { "content-type": type } });
    }
  } catch {
    /* cache miss */
  }
  const res = await politeQueued(url, init);
  const body = await res.text();
  const type = res.headers.get("content-type") ?? "";
  if (res.status === 200 || res.status === 404) {
    await mkdir(join(cacheDir(), "http"), { recursive: true });
    await writeFile(file, JSON.stringify({ status: res.status, type, body }));
  }
  return new Response(body, { status: res.status, headers: { "content-type": type } });
};
