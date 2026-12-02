// Runs every golden case through the resolver, appending one JSON line per case
// so an interrupted run resumes where it stopped.
import { appendFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { findReadingOptions, configFromEnv } from "../dist/resolve.js";

const here = new URL(".", import.meta.url).pathname;
const out = `${here}private/results.jsonl`;
const cases = [
  ...JSON.parse(await readFile(`${here}golden-ndl.json`, "utf8")),
  ...(existsSync(`${here}private/golden-private.json`) ? JSON.parse(await readFile(`${here}private/golden-private.json`, "utf8")) : []),
];
const done = new Set(
  existsSync(out) ? (await readFile(out, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l).id) : [],
);
const cfg = configFromEnv();
let n = 0;
for (const c of cases) {
  if (done.has(c.id)) continue;
  const t = Date.now();
  let plan, error;
  try {
    plan = await findReadingOptions({ query: c.query, author: c.author }, cfg);
  } catch (e) {
    error = String(e?.stack ?? e);
  }
  await appendFile(out, JSON.stringify({ id: c.id, group: c.group, case: c, ms: Date.now() - t, plan, error }) + "\n");
  console.error(`${++n} ${c.id} ${((Date.now() - t) / 1000).toFixed(1)}s ${error ? "ERROR" : ""}`);
}
