// Builds the golden set. Private groups (the owner's wishlist and Kindle library)
// go to eval/private/, which is gitignored; the NDL sample is public.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseNdlOpenSearch } from "../dist/sources/ndl.js";
import { loadOwned } from "../dist/sources/owned.js";
import { politeFetch } from "../dist/http.js";

const here = new URL(".", import.meta.url).pathname;
const kindleDir = process.env.YOMERU_KINDLE_DIR;
const wishlistFile = process.env.YOMERU_WISHLIST;

let seed = 20261202;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

const mainTitle = (t) => t.split(/\s*[:：(（]\s*|\s+-\s+/)[0].trim();
const family = (a) => (a.includes(",") ? a.split(",")[0] : a.split(/\s+/).at(-1)).trim();

async function ndlSample(target) {
  const out = [];
  const seen = new Set();
  // OpenSearch caps idx near 500, so spread the sample over class x year slices.
  const classes = ["007", "159", "210", "289", "336", "367", "377", "493", "498", "547", "596", "673", "726", "780", "816", "913", "914", "933", "953", "983"];
  for (let page = 0; out.length < target && page < 80; page++) {
    const ndc = classes[page % classes.length];
    const year = String(2005 + Math.floor(rand() * 20));
    const idx = 1 + Math.floor(rand() * 60);
    const p = new URLSearchParams({ dpid: "iss-ndl-opac", ndc, from: year, until: year, cnt: "10", idx: String(idx) });
    let eds;
    try {
      eds = parseNdlOpenSearch(await (await politeFetch(`https://ndlsearch.ndl.go.jp/api/opensearch?${p}`)).text()).editions;
    } catch (e) {
      console.error("sample page failed", ndc, idx, e.message);
      continue;
    }
    const picks = eds.filter((e) => e.isbn13?.startsWith("9784") && e.lang === "ja" && e.authors.length && !seen.has(e.isbn13));
    for (const e of picks.slice(0, 3)) {
      seen.add(e.isbn13);
      out.push({ id: `ndl-${e.isbn13}`, group: "ndl_jp", query: mainTitle(e.title), author: family(e.authors[0]), expect: { isbn13: e.isbn13, title: e.title, ndc }, });
      if (out.length >= target) break;
    }
    console.error(`ndl sample ${out.length}/${target} (page ${ndc} ${p.get("from")} idx ${p.get("idx")}: ${eds.length} records, ${picks.length} usable)`);
  }
  return out;
}

const pub = await ndlSample(Number(process.env.NDL_SAMPLE ?? 93));
await mkdir(`${here}private`, { recursive: true });
await writeFile(`${here}golden-ndl.json`, JSON.stringify(pub, null, 1));

const priv = [];
if (wishlistFile) {
  for (const line of (await readFile(wishlistFile, "utf8")).split("\n").filter(Boolean)) {
    const [title, author] = line.split(" — ");
    priv.push({ id: `wish-${priv.length + 1}`, group: "wishlist", query: mainTitle(title), author: family(author.split(/\s*&\s*/)[0]), expect: { work: title } });
  }
}
if (kindleDir) {
  for (const b of await loadOwned(kindleDir)) {
    if (!b.authors[0]) continue;
    priv.push({ id: `kindle-${b.asin ?? b.file}`, group: "kindle", query: mainTitle(b.title), author: family(b.authors[0]), expect: { owned: true, file: b.file } });
  }
}
await writeFile(`${here}private/golden-private.json`, JSON.stringify(priv, null, 1));
console.error(`public ${pub.length}, private ${priv.length}`);
