import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { authorsOverlap, sameTitle, volumeKey } from "../normalize.js";
import type { ReadOption } from "../types.js";

export interface OwnedBook {
  title: string;
  authors: string[];
  asin?: string;
  isbn13?: string;
  file: string;
}

/**
 * Reads Markdown notes with a `kindle-sync:` front-matter block, as written by
 * the Obsidian Kindle Highlights plugin. Only the title, author and ASIN keys are read.
 */
export function parseKindleNote(text: string, file: string): OwnedBook | undefined {
  const fm = text.match(/^---\n([\s\S]*?)\n---/)?.[1];
  if (!fm || !/^kindle-sync:/m.test(fm)) return undefined;
  const value = (key: string) => {
    const folded = fm.match(new RegExp(`^\\s+${key}:\\s*>-\\n((?:\\s{4,}.+\\n?)+)`, "m"));
    if (folded) return folded[1]!.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
    return fm.match(new RegExp(`^\\s+${key}:\\s*(.+)$`, "m"))?.[1]?.trim().replace(/^['"]|['"]$/g, "");
  };
  const title = value("title");
  if (!title) return undefined;
  const author = value("author") ?? "";
  return {
    title,
    authors: author.split(/\s*(?:,|&| and |、)\s*/).filter(Boolean),
    asin: value("asin"),
    file,
  };
}

export async function loadOwned(dir: string): Promise<OwnedBook[]> {
  const out: OwnedBook[] = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".md")) continue;
    const b = parseKindleNote(await readFile(join(dir, name), "utf8"), name);
    if (b) out.push(b);
  }
  return out;
}

/**
 * Owned only on an exact main-title match plus a shared author family name.
 * When the query names a volume or issue, an owned copy of a different one is not a match.
 */
export function matchOwned(owned: OwnedBook[], titles: string[], authors: string[], fetchedAt: string, query?: string): ReadOption[] {
  const want = query ? volumeKey(query) : undefined;
  return owned
    .filter((b) => titles.some((t) => sameTitle(b.title, t)) && authors.length > 0 && authorsOverlap(authors, b.authors))
    .flatMap((b) => {
      const have = volumeKey(b.title);
      // A query naming a volume needs an owned copy of that same volume.
      if (want && want !== have) return [];
      return [
        {
          kind: "owned" as const,
          title: b.title,
          url: b.asin ? `kindle://book?action=open&asin=${b.asin}` : undefined,
          source: "owned" as const,
          match: !want && have ? ("series_volume" as const) : ("exact_title_author" as const),
          fetchedAt,
        },
      ];
    });
}
