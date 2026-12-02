// Scores eval/private/results.jsonl. Claims that would mislead a reader
// (owned / free / library) are checked one by one; any wrong one is a hard fail.
import { readFile, writeFile } from "node:fs/promises";

const here = new URL(".", import.meta.url).pathname;
const rows = (await readFile(`${here}private/results.jsonl`, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));

const by = (g) => rows.filter((r) => r.group === g);
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
const lines = [];
const out = (s) => lines.push(s);

// 1. NDL sample: did the expected ISBN come back among the editions?
const ndl = by("ndl_jp");
const ndlAnswered = ndl.filter((r) => r.plan && !r.plan.sources.some((s) => s.source === "ndl" && s.status !== "found" && s.status !== "not_found"));
const ndlHit = ndlAnswered.filter((r) => r.plan.editions.some((e) => e.isbn13 === r.case.expect.isbn13));
const ndlMiss = ndlAnswered.filter((r) => !ndlHit.includes(r));
out(`NDL sample: ${ndl.length} cases, ${ndlAnswered.length} answered (rest rate-limited/error), ISBN found ${ndlHit.length} = ${pct(ndlHit.length, ndlAnswered.length)}`);

// 2. Kindle: every owned book should be reported as owned.
const kindle = by("kindle");
const kOwned = kindle.filter((r) => r.plan?.options.some((o) => o.kind === "owned"));
out(`Kindle owned recall: ${kOwned.length}/${kindle.length} = ${pct(kOwned.length, kindle.length)}`);

// 3. False claims across all groups.
const owned = rows.flatMap((r) => (r.plan?.options ?? []).filter((o) => o.kind === "owned").map((o) => ({ r, o })));
const free = rows.flatMap((r) => (r.plan?.options ?? []).filter((o) => o.kind === "public_domain").map((o) => ({ r, o })));
out(`Owned claims: ${owned.length}. Free claims: ${free.length}. (Each listed below for manual check.)`);

// 4. Speed and failures.
const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
const q = (p) => ms[Math.min(ms.length - 1, Math.floor(p * ms.length))];
out(`Latency: p50 ${(q(0.5) / 1000).toFixed(1)}s, p90 ${(q(0.9) / 1000).toFixed(1)}s, max ${(ms.at(-1) / 1000).toFixed(1)}s`);
const crashes = rows.filter((r) => r.error);
out(`Crashes: ${crashes.length}`);
const failedSrc = {};
for (const r of rows) for (const s of r.plan?.sources ?? []) if (s.status === "error" || s.status === "rate_limited") failedSrc[`${s.source}:${s.status}`] = (failedSrc[`${s.source}:${s.status}`] ?? 0) + 1;
out(`Source failures: ${JSON.stringify(failedSrc)}`);

out("\n## Wishlist");
for (const r of by("wishlist")) {
  const p = r.plan;
  out(`- ${r.case.query} / ${r.case.author}: editions ${p?.editions.length ?? "-"} (ja ${p?.editions.filter((e) => e.lang === "ja").length ?? "-"}), options ${p?.options.map((o) => o.kind).join(",") || "none"} | ${p?.recommendation.reason ?? r.error}`);
}
out("\n## Owned claims");
for (const { r, o } of owned) out(`- [${r.group}] ${r.case.query} → ${o.title}`);
out("\n## Free claims");
for (const { r, o } of free) out(`- [${r.group}] ${r.case.query} / ${r.case.author} → ${o.source} ${o.title} ${o.url}`);
out("\n## NDL misses");
for (const r of ndlMiss) out(`- ${r.case.query} / ${r.case.author} expected ${r.case.expect.isbn13} (${r.case.expect.title}); got ${r.plan.editions.length} editions; ${r.plan.notes.join(" ")}`);
out("\n## Kindle not recognised as owned");
for (const r of kindle.filter((r) => !kOwned.includes(r))) out(`- ${r.case.query} / ${r.case.author} (${r.case.expect.file}); sources ${r.plan?.sources.map((s) => s.source + "=" + s.status).join(" ")}`);

await writeFile(`${here}private/score.md`, lines.join("\n") + "\n");
console.log(lines.slice(0, 8).join("\n"));
