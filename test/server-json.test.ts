import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = (n: string) => JSON.parse(readFileSync(new URL(`../${n}`, import.meta.url), "utf8"));

describe("server.json", () => {
  it("mirrors package.json so the MCP Registry accepts the published npm version", () => {
    const pkg = root("package.json");
    const server = root("server.json");
    expect(pkg.mcpName).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(server).toMatchObject({
      name: pkg.mcpName,
      version: pkg.version,
      packages: [{ registryType: "npm", identifier: pkg.name, version: pkg.version }],
    });
  });
});
