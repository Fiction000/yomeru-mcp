import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findReadingOptions } from "../src/resolve.js";
import { parseNdlSru } from "../src/sources/ndlDigital.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));
const aozoraZip = zipSync({ "list.csv": strToU8(fx("aozora_sample.csv").toString("utf8")) });
const pgCatalog = gzipSync(fx("pg_catalog_sample.csv"));

const savedCache = process.env.YOMERU_CACHE_DIR;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yomeru-err-"));
  process.env.YOMERU_CACHE_DIR = join(dir, "cache");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
  if (savedCache === undefined) delete process.env.YOMERU_CACHE_DIR;
  else process.env.YOMERU_CACHE_DIR = savedCache;
});

describe("external error body sanitization", () => {
  it("parseNdlSru does not expose external <message> text in the thrown error message", () => {
    const xml = "<error><code>500</code><message>SECRET_NDL_UPSTREAM_BODY_991</message></error>";
    let caught: unknown;
    try {
      parseNdlSru(xml);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/unreadable/i);
    expect((caught as Error).message).not.toContain("SECRET_NDL_UPSTREAM_BODY_991");
  });

  it("keeps HTML/JSON parse snippets, NDL <message> bodies, and local filesystem paths out of sources[].detail", async () => {
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const secretLocalDir = join(dir, "secret-local-folder-777");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("aozora.gr.jp")) return new Response(aozoraZip);
        if (url.includes("pg_catalog")) return new Response(pgCatalog);
        if (url.includes("/api/opensearch")) {
          return new Response(
            "<rss><channel><openSearch:totalResults>1</openSearch:totalResults>" +
              "<item><category>図書</category><dc:title>Influence</dc:title><dc:creator>Cialdini, Robert B</dc:creator>" +
              '<dc:identifier xsi:type="dcndl:ISBN">9784414304220</dc:identifier><dcndl:publicationPlace>JP</dcndl:publicationPlace></item>' +
              "</channel></rss>",
          );
        }
        if (url.includes("openlibrary.org")) {
          return new Response("<html><body>SECRET_OL_HTML_442</body></html>", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/sru")) {
          return new Response("<error><message>SECRET_SRU_DIAGNOSTIC_553</message></error>", { status: 200 });
        }
        if (url.includes("api.calil.jp")) {
          return new Response("<html><body>SECRET_CALIL_HTML_664</body></html>", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("", { status: 404 });
      }),
    );

    const plan = await findReadingOptions(
      { query: "Influence", author: "Cialdini" },
      {
        calilAppkey: "secret-key-xyz",
        librarySystemIds: ["Tokyo_Setagaya"],
        ownedDir: secretLocalDir,
        jurisdiction: "JP",
        deadlineMs: 30000,
      },
    );

    const ol = plan.sources.find((s) => s.source === "openlibrary")!;
    expect(ol.status).toBe("error");
    expect(ol.detail).toBeTruthy();
    expect(ol.detail).not.toContain("SECRET_OL_HTML_442");
    expect(ol.detail).not.toMatch(/Unexpected token|<html/i);

    const digital = plan.sources.find((s) => s.source === "ndl_digital")!;
    expect(digital.status).toBe("error");
    expect(digital.detail).toBeTruthy();
    expect(digital.detail).not.toContain("SECRET_SRU_DIAGNOSTIC_553");

    const calil = plan.sources.find((s) => s.source === "calil")!;
    expect(calil.status).toBe("error");
    expect(calil.detail).toBeTruthy();
    expect(calil.detail).not.toContain("SECRET_CALIL_HTML_664");
    expect(calil.detail).not.toMatch(/Unexpected token|<html/i);

    const owned = plan.sources.find((s) => s.source === "owned")!;
    expect(owned.status).toBe("error");
    expect(owned.detail).toBeTruthy();
    expect(owned.detail).not.toContain("secret-local-folder-777");

    expect(stderrSpy).toHaveBeenCalled();
    const stderrText = stderrSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(stderrText).not.toContain("secret-key-xyz");
  }, 40000);
});
