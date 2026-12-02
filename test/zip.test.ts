import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { extractCsv } from "../src/sources/aozora.js";

const enc = (s: string) => new TextEncoder().encode(s);

describe("extractCsv", () => {
  it("returns the CSV entry", () => {
    const zip = zipSync({ "readme.txt": enc("x"), "list.csv": enc("a,b\n1,2\n") });
    expect(new TextDecoder().decode(extractCsv(zip))).toBe("a,b\n1,2\n");
  });
  it("stops a bomb by counting inflated bytes, whatever the header says", () => {
    const zip = zipSync({ "list.csv": new Uint8Array(5 * 1024 * 1024) }, { level: 9 });
    expect(zip.length).toBeLessThan(64 * 1024);
    // Lie in the central directory and local header: claim 10 bytes uncompressed.
    const v = new DataView(zip.buffer, zip.byteOffset);
    v.setUint32(22, 10, true);
    for (let i = zip.length - 22; i >= 0; i--) if (v.getUint32(i, true) === 0x02014b50) { v.setUint32(i + 24, 10, true); break; }
    expect(() => extractCsv(zip, 1024 * 1024)).toThrow(/expands past/);
  });
  it("fails when there is no CSV", () => {
    expect(() => extractCsv(zipSync({ "a.txt": enc("x") }))).toThrow(/no CSV/);
  });
});
