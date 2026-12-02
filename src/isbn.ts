const digits = (s: string) => s.replace(/[^0-9Xx]/g, "").toUpperCase();

function isbn10Valid(d: string): boolean {
  if (!/^\d{9}[\dX]$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += (d[i] === "X" ? 10 : Number(d[i])) * (10 - i);
  return sum % 11 === 0;
}

function isbn13Check(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return String((10 - (sum % 10)) % 10);
}

/** Returns a valid ISBN-13 or undefined. Accepts ISBN-10/13 with or without hyphens. */
export function toIsbn13(input: string): string | undefined {
  const d = digits(input);
  if (d.length === 13 && /^97[89]\d{10}$/.test(d)) {
    return isbn13Check(d.slice(0, 12)) === d[12] ? d : undefined;
  }
  if (d.length === 10 && isbn10Valid(d)) {
    const core = "978" + d.slice(0, 9);
    return core + isbn13Check(core);
  }
  return undefined;
}

export function toIsbn10(isbn13: string): string | undefined {
  if (!isbn13.startsWith("978")) return undefined;
  const core = isbn13.slice(3, 12);
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(core[i]) * (10 - i);
  const c = (11 - (sum % 11)) % 11;
  return core + (c === 10 ? "X" : String(c));
}

/** The query is an ISBN only when the whole trimmed string is one. */
export function parseIsbnQuery(q: string): string | undefined {
  const t = q.trim();
  if (!/^[0-9Xx\-\s]{10,17}$/.test(t)) return undefined;
  return toIsbn13(t);
}
