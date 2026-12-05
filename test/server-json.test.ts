import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const server = JSON.parse(read("server.json"));
const entry = server.packages[0];

function readmeVariables(): string[] {
  const section = read("README.md").split(/^## Configuration$/m)[1]?.split(/^## /m)[0] ?? "";
  return [...section.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((m) => m[1]!);
}

describe("server.json", () => {
  it("name matches package.json mcpName", () => {
    expect(server.name, "server.json name drifted from package.json mcpName").toBe(pkg.mcpName);
  });

  it("describes the single npm package", () => {
    expect(server.packages).toHaveLength(1);
    expect(entry.identifier, "package identifier drifted from package.json name").toBe(pkg.name);
    expect(entry.registryType).toBe("npm");
  });

  it("versions match package.json", () => {
    expect(server.version, "server.json version drifted").toBe(pkg.version);
    expect(entry.version, "package entry version drifted").toBe(pkg.version);
  });

  it("repository url matches package.json", () => {
    const url = pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
    expect(server.repository.url, "repository url drifted").toBe(url);
  });

  it("description fits the registry limit", () => {
    expect(server.description.length).toBeGreaterThanOrEqual(1);
    expect(server.description.length, "description over 100 chars").toBeLessThanOrEqual(100);
  });

  it("environment variables match the README Configuration table", () => {
    const names = entry.environmentVariables.map((v: { name: string }) => v.name);
    expect(new Set(names), "server.json env vars drifted from README table").toEqual(new Set(readmeVariables()));
  });
});
