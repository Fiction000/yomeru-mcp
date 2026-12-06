import { politeFetch, type Fetcher } from "../http.js";
import { authorsOverlap, sameTitle } from "../normalize.js";
import type { Lang, NdlAccess, ReadOption } from "../types.js";
import { decode } from "./ndl.js";

/** SRU with dcndl_v3 is the NDL Search response that states an access level per digitized item. */
const BASE = "https://ndlsearch.ndl.go.jp/api/sru";
export const NDL_DIGITAL_MAX_RECORDS = 200;
/** A classic can have a hundred scans; list the newest few of each access level. */
const MAX_PER_ACCESS = 3;

/**
 * `dcterms:accessRights` values that decide how a copy can be read. NDL has one
 * value for both transmission services: personal transmission covers the library
 * transmission collection.
 */
const ROUTES: Record<string, NdlAccess[]> = {
  インターネット公開: ["internet"],
  "図書館・個人送信対象": ["personal_transmission", "library_transmission"],
  "図書館・個人送信対象外": ["ndl_onsite"],
};
/** Values that say nothing about transmission, so they never decide a route against another value. */
const NEUTRAL = new Set(["国立国会図書館内限定公開", "視覚障害者等用データ送信対象"]);

export function accessRoutes(rawAccess: string[]): NdlAccess[] {
  const deciding = rawAccess.filter((r) => !NEUTRAL.has(r));
  if (deciding.length === 0) return rawAccess.includes("国立国会図書館内限定公開") ? ["ndl_onsite"] : ["unknown"];
  const routes = deciding.map((r) => ROUTES[r]);
  const open = routes.find((r) => r && r[0] !== "ndl_onsite");
  if (open) return open;
  // An unrecognised value could grant transmission, so "NDL only" needs every value understood.
  return routes.every(Boolean) ? ["ndl_onsite"] : ["unknown"];
}

const NOTES: Record<NdlAccess, string> = {
  internet: "インターネット公開。ログインなしで、どこからでも読める。 Open to anyone online.",
  personal_transmission:
    "個人送信。国立国会図書館の利用者登録（本登録）が必要で、日本国内に居住している人が対象。 Needs NDL full registration (本登録) and residence in Japan. https://www.ndl.go.jp/use/digital_transmission_individuals",
  library_transmission:
    "図書館送信。参加館の館内で、その館の利用条件を満たす人が閲覧できる。 Readable on site at a participating library. https://www.ndl.go.jp/use/digital_transmission",
  ndl_onsite: "国立国会図書館内限定。館内の端末でだけ閲覧できる。 Readable only inside the National Diet Library.",
  unknown: "公開範囲を確認できなかった。デジタルコレクションのページで確認する。 Access level not confirmed; check the page.",
};

export interface DigitalCopy {
  pid: string;
  title: string;
  authors: string[];
  publisher?: string;
  year?: number;
  volume?: string;
  lang: Lang;
  rawAccess: string[];
}

export interface DigitalRecord {
  title: string;
  authors: string[];
  copies: DigitalCopy[];
}

const blocks = (xml: string, tag: string) => xml.match(new RegExp(`<${tag}(?:\\s[^>]*[^/>])?>[\\s\\S]*?</${tag}>`, "g")) ?? [];
const text = (xml: string, re: RegExp) => {
  const m = xml.match(re)?.[1];
  return m === undefined ? undefined : decode(m);
};
const foafName = /<foaf:name[^>]*>([^<]+)</;

function langOfRecord(codes: string[]): Lang {
  if (codes.includes("jpn")) return "ja";
  return codes.includes("eng") ? "en" : "other";
}

export function parseNdlSru(xml: string): { total: number; returned: number; records: DigitalRecord[] } {
  const total = xml.match(/<numberOfRecords>(\d+)</)?.[1];
  if (total === undefined) {
    if (/<message>Record does not exist<\/message>/.test(xml)) return { total: 0, returned: 0, records: [] };
    const why = text(xml, /<message>([^<]+)</);
    throw new Error("unreadable answer from NDL SRU", why ? { cause: why } : undefined);
  }
  const raw = blocks(xml, "record");
  const records = raw.flatMap((r): DigitalRecord[] => {
    const bib = blocks(r, "dcndl:BibResource").find((b) => b.includes("<dcterms:title>"));
    const title = bib && text(bib, /<dcterms:title>([^<]+)</);
    if (!bib || !title) return [];
    const authors = blocks(bib, "dcterms:creator").flatMap((c) => text(c, foafName) ?? []);
    const issued = text(bib, /<dcterms:issued[^>]*>(\d{4})/);
    const volume = blocks(bib, "dcndl:volume")[0];
    const shared = {
      title,
      authors,
      publisher: text(blocks(bib, "dcterms:publisher")[0] ?? "", foafName),
      year: issued ? Number(issued) : undefined,
      volume: volume && text(volume, /<rdf:value>([^<]+)</),
      lang: langOfRecord([...bib.matchAll(/<dcterms:language[^>]*>([^<]+)</g)].map((m) => m[1]!)),
    };
    const copies = blocks(r, "dcndl:Item").flatMap((item): DigitalCopy[] => {
      const pid = item.match(/rdf:resource="https:\/\/dl\.ndl\.go\.jp\/pid\/(\d+)"/)?.[1];
      if (!pid) return [];
      const rawAccess = [...item.matchAll(/<dcterms:accessRights>([^<]+)</g)].map((m) => decode(m[1]!));
      return [{ ...shared, pid, rawAccess }];
    });
    return [{ title, authors, copies }];
  });
  return { total: Number(total), returned: raw.length, records };
}

const cql = (s: string) => `"${s.replace(/["\\]/g, " ").trim()}"`;

/** One search over the digitized books for a title; NDL matches title and creator as substrings. */
export async function ndlDigitalSearch(title: string, author: string | undefined, f: Fetcher = politeFetch) {
  const main = title.split(/\s*[:：;；(（]|\s[-–—]\s/)[0]!.trim() || title;
  const query = [`title = ${cql(main)}`, ...(author ? [`creator = ${cql(author)}`] : []), "dpid = ndl-dl", "mediatype = books"].join(" AND ");
  const p = new URLSearchParams({
    operation: "searchRetrieve",
    recordSchema: "dcndl_v3",
    recordPacking: "xml",
    maximumRecords: String(NDL_DIGITAL_MAX_RECORDS),
    query,
  });
  const res = await f(`${BASE}?${p}`);
  return parseNdlSru(await res.text());
}

export interface DigitalMatch {
  options: Extract<ReadOption, { kind: "ndl_digital" }>[];
  /** Matching records whose digitized item could not be read from the answer. */
  unreadable: number;
  /** Copies left out of the list because their access level already has enough. */
  omitted: number;
}

/** A volume marker NDL appends to the title of a work catalogued one volume at a time. */
const VOLUME_SUFFIX = /(?:[.．]\s*|\s+)(?:第?\s*[0-9０-９一二三四五六七八九十]+\s*巻|[上中下](?:巻|篇|編)?|巻之?[上中下])$/u;

export function matchNdlDigital(records: DigitalRecord[], title: string, authors: string[], fetchedAt: string): DigitalMatch {
  const hits = records.filter((r) => (sameTitle(r.title, title) || sameTitle(r.title.replace(VOLUME_SUFFIX, ""), title)) && authorsOverlap(authors, r.authors));
  const copies = [...new Map(hits.flatMap((r) => r.copies).map((c) => [c.pid, c])).values()].sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
  const listed = new Map<NdlAccess, number>();
  const shown = new Set<string>();
  const options: DigitalMatch["options"] = [];
  for (const c of copies) {
    for (const access of accessRoutes(c.rawAccess)) {
      const n = listed.get(access) ?? 0;
      if (n >= MAX_PER_ACCESS) continue;
      listed.set(access, n + 1);
      shown.add(c.pid);
      options.push({
        kind: "ndl_digital",
        title: c.title,
        volume: c.volume,
        publisher: c.publisher,
        year: c.year,
        lang: c.lang,
        pid: c.pid,
        url: `https://dl.ndl.go.jp/pid/${c.pid}`,
        access,
        note: NOTES[access],
        rawAccess: c.rawAccess,
        source: "ndl_digital",
        fetchedAt,
      });
    }
  }
  const order = Object.keys(NOTES);
  options.sort((a, b) => order.indexOf(a.access) - order.indexOf(b.access));
  return { options, unreadable: hits.filter((r) => r.copies.length === 0).length, omitted: copies.length - shown.size };
}
