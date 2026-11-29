// Keeps the MCP registry manifest (server.json) in step with package.json.
// Run: node --test --test-concurrency=1 test/server-json.test.mjs
// Nothing here publishes or contacts a registry.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { REQUIRED, nodeMeetsSecurityFloor } = require(join(root, "bin/check-node.cjs"));
const readJson = (name) => JSON.parse(readFileSync(join(root, name), "utf-8"));
const pkg = readJson("package.json");
const server = readJson("server.json");

describe("package.json engines", () => {
  it("pins Node to patched LTS/current floors (KAV-286)", () => {
    assert.equal(pkg.engines?.node, REQUIRED);
  });

  it("accepts patched floors and rejects EOL/unpatched versions", () => {
    assert.equal(nodeMeetsSecurityFloor("22.23.4"), true);
    assert.equal(nodeMeetsSecurityFloor("24.22.1"), true);
    assert.equal(nodeMeetsSecurityFloor("26.12.1"), true);
    assert.equal(nodeMeetsSecurityFloor("27.0.0"), true);
    assert.equal(nodeMeetsSecurityFloor("18.20.8"), false);
    assert.equal(nodeMeetsSecurityFloor("20.19.5"), false);
    assert.equal(nodeMeetsSecurityFloor("22.23.3"), false);
    assert.equal(nodeMeetsSecurityFloor("24.22.0"), false);
    assert.equal(nodeMeetsSecurityFloor("26.12.0"), false);
  });
});

describe("server.json", () => {
  it("uses the registry schema and the package's mcpName", () => {
    assert.match(server.$schema, /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/\d{4}-\d{2}-\d{2}\/server\.schema\.json$/);
    assert.equal(typeof pkg.mcpName, "string");
    assert.equal(server.name, pkg.mcpName);
    assert.equal(server.name, "io.github.leancoderkavy/tradewink");
    // The registry validates the GitHub namespace and its name pattern.
    assert.match(server.name, /^io\.github\.[a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+$/);
  });

  it("keeps the registry description within the schema limit", () => {
    assert.ok(server.description.length >= 1 && server.description.length <= 100, `length ${server.description.length}`);
  });

  it("version equals package.json version, for the server and the npm package entry", () => {
    assert.equal(server.version, pkg.version);
    const npm = server.packages.find((entry) => entry.registryType === "npm");
    assert.ok(npm, "an npm package entry is required");
    assert.equal(npm.identifier, pkg.name);
    assert.equal(npm.version, pkg.version);
    assert.equal(npm.transport.type, "stdio");
  });

  it("describes the OAuth remote without any required header", () => {
    assert.equal(server.remotes.length, 1);
    const [remote] = server.remotes;
    assert.equal(remote.type, "streamable-http");
    assert.match(remote.url, /^https:\/\/[^\s]+\/mcp$/);
    // The hosted server signs clients in with OAuth (dynamic client
    // registration), so a registry client must not be told to send a header.
    assert.equal("headers" in remote, false);
    assert.equal(JSON.stringify(remote).toLowerCase().includes("authorization"), false);
  });

  it("never marks the optional API key as required", () => {
    for (const entry of server.packages) {
      for (const variable of entry.environmentVariables ?? []) {
        assert.equal(variable.isRequired ?? false, false, variable.name);
      }
    }
  });
});
