import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (n: string) => JSON.parse(readFileSync(new URL(`../${n}`, import.meta.url), "utf8"));
const pkg = read("package.json");
const server = read("server.json");

describe("server.json", () => {
  it("names the server with the mcpName that npm publishes, so the registry can verify ownership", () => {
    expect(server.name).toBe(pkg.mcpName);
  });

  it("lives under the GitHub owner's namespace", () => {
    const [, owner, repo] = /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(pkg.repository.url) ?? [];
    expect(server.name.startsWith(`io.github.${owner}/`)).toBe(true);
    expect(server.repository).toEqual({ url: `https://github.com/${owner}/${repo}`, source: "github" });
  });

  it("points at this npm package and version", () => {
    expect(server.version).toBe(pkg.version);
    expect(server.packages).toHaveLength(1);
    expect(server.packages[0]).toMatchObject({
      registryType: "npm",
      identifier: pkg.name,
      version: pkg.version,
      transport: { type: "stdio" },
    });
  });

  it("lists the same environment variables as the README configuration table", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const documented = [...readme.matchAll(/^\| `([A-Z][A-Z0-9_]+)` \|/gm)].map((m) => m[1]);
    const declared = server.packages[0].environmentVariables.map((v: { name: string }) => v.name);
    expect(declared).toEqual(documented);
  });

  it("keeps the description within the registry's 100-character limit", () => {
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
