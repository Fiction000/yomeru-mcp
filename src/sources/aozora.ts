import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate";
import { cacheDir, politeFetch, type Fetcher } from "../http.js";
import { authorsOverlap, coreTitle, sameTitle } from "../normalize.js";
import type { ReadOption } from "../types.js";

const LIST_URL = "https://www.aozora.gr.jp/index_pages/list_person_all_extended_utf8.zip";
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** The real CSV is about 17 MB; stop inflating far past that instead of trusting the zip header. */
export const MAX_CSV_BYTES = 200 * 1024 * 1024;

/**
 * Inflates the first .csv entry, counting bytes as they come out, so a zip whose
 * header understates its size (a decompression bomb) is stopped at `limit`.
 */
export function extractCsv(zip: Uint8Array, limit = MAX_CSV_BYTES): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let found = false;
  let done = false;
  let err: Error | undefined;
  const un = new Unzip((file) => {
    if (found || !file.name.endsWith(".csv")) return;
    found = true;
    file.ondata = (e, data, final) => {
      if (err) return;
      if (e) {
        err = e;
        return;
      }
      total += data.length;
      if (total > limit) {
        err = new Error(`Aozora CSV expands past ${limit} bytes`);
        file.terminate();
        return;
      }
      chunks.push(data);
      if (final) done = true;
    };
    file.start();
  });
  un.register(UnzipInflate);
  un.register(UnzipPassThrough);
  const STEP = 64 * 1024;
  for (let i = 0; i < zip.length && !err; i += STEP) un.push(zip.subarray(i, i + STEP), i + STEP >= zip.length);
  if (err) throw err;
  if (!found) throw new Error("Aozora list archive has no CSV");
  if (!done) throw new Error("Aozora list archive ended before the CSV did");
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
export const AOZORA_ATTRIBUTION = "作品データ: 青空文庫（https://www.aozora.gr.jp/）";

export interface AozoraWork {
  id: string;
  title: string;
  subtitle: string;
  authors: string[];
  translators: string[];
  copyrighted: boolean;
  cardUrl: string;
  htmlUrl: string;
  textUrl: string;
}

export function parseAozoraCsv(csv: string): AozoraWork[] {
  const rows = parse(csv, { bom: true, columns: true, relax_quotes: true, skip_empty_lines: true }) as Record<string, string>[];
  const works = new Map<string, AozoraWork>();
  for (const r of rows) {
    const id = r["作品ID"]!;
    let w = works.get(id);
    if (!w) {
      w = {
        id,
        title: r["作品名"] ?? "",
        subtitle: r["副題"] ?? "",
        authors: [],
        translators: [],
        copyrighted: r["作品著作権フラグ"] === "あり",
        cardUrl: r["図書カードURL"] ?? "",
        htmlUrl: r["XHTML/HTMLファイルURL"] ?? "",
        textUrl: r["テキストファイルURL"] ?? "",
      };
      works.set(id, w);
    }
    const name = `${r["姓"] ?? ""}${r["名"] ?? ""}`;
    const latin = [r["名ローマ字"], r["姓ローマ字"]].filter(Boolean).join(" ");
    const bucket = r["役割フラグ"] === "翻訳者" ? w.translators : r["役割フラグ"] === "著者" ? w.authors : undefined;
    if (bucket && name) {
      bucket.push(name);
      if (latin) bucket.push(latin);
    }
  }
  return [...works.values()];
}

let loaded: Promise<Map<string, AozoraWork[]>> | undefined;

async function fetchList(f: Fetcher): Promise<string> {
  const dir = cacheDir();
  const file = join(dir, "aozora_list_person_all_extended_utf8.zip");
  let zip: Uint8Array | undefined;
  try {
    const s = await stat(file);
    if (Date.now() - s.mtimeMs < MAX_AGE_MS) zip = new Uint8Array(await readFile(file));
  } catch {
    zip = undefined;
  }
  if (!zip) {
    const res = await f(LIST_URL, { timeoutMs: 60000 });
    zip = new Uint8Array(await res.arrayBuffer());
    await mkdir(dir, { recursive: true });
    await writeFile(file, zip);
  }
  return new TextDecoder("utf-8").decode(extractCsv(zip));
}

export function indexByTitle(works: AozoraWork[]): Map<string, AozoraWork[]> {
  const idx = new Map<string, AozoraWork[]>();
  for (const w of works) {
    const k = coreTitle(w.title);
    if (!k) continue;
    idx.set(k, [...(idx.get(k) ?? []), w]);
  }
  return idx;
}

export function loadAozora(f: Fetcher = politeFetch): Promise<Map<string, AozoraWork[]>> {
  loaded ??= fetchList(f).then((csv) => indexByTitle(parseAozoraCsv(csv)));
  loaded.catch(() => (loaded = undefined));
  return loaded;
}

export function matchAozora(idx: Map<string, AozoraWork[]>, title: string, authors: string[], fetchedAt: string): ReadOption[] {
  const hits = (idx.get(coreTitle(title)) ?? []).filter(
    (w) => sameTitle(w.title, title) && authors.length > 0 && authorsOverlap(authors, w.authors),
  );
  return hits.map((w) => ({
    kind: "public_domain" as const,
    title: w.subtitle ? `${w.title} ${w.subtitle}` : w.title,
    lang: "ja" as const,
    url: w.cardUrl,
    formats: [w.htmlUrl && "html", w.textUrl && "text(zip)"].filter(Boolean) as string[],
    source: "aozora" as const,
    basis: w.copyrighted
      ? "著作権者の許諾を得て青空文庫が無料公開している"
      : w.translators.length > 0
        ? "青空文庫が著作権の消滅を確認して公開（訳者の権利も含む）"
        : "青空文庫が著作権の消滅を確認して公開",
    fetchedAt,
  }));
}
