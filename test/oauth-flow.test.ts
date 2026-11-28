// Integration test (KAV-750): runs the BUILT bridge (dist/index.js) against a
// local mock OAuth/MCP server. Requires `npm run build` first (npm test does).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SCOPES = ["mcp", "mcp:read", "mcp:trade"];

function startMock(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const json = (o: unknown, status = 200) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(o));
      };
      if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
        // Like the real server: advertises ALL scopes, including legacy "mcp".
        return json({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: SCOPES });
      }
      if (req.url?.startsWith("/.well-known/oauth-authorization-server")) {
        return json({
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: SCOPES,
        });
      }
      if (req.url === "/oauth/register") {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => json({ ...JSON.parse(body), client_id: "mock-client" }, 201));
        return;
      }
      res.statusCode = 401;
      res.setHeader("www-authenticate", `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
      res.end("{}");
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}

async function freePort(): Promise<number> {
  const { server, port } = await startMock();
  server.close();
  return port;
}

/** Run the bridge until it prints the authorize URL (or exits), then kill it. */
function runBridge(port: number, home: string, extra: string[]): Promise<{ stderr: string; authorizeUrl: URL | null }> {
  return new Promise((resolve) => {
    const child = spawn("node", ["dist/index.js", "--endpoint", `http://127.0.0.1:${port}/mcp`, ...extra], {
      cwd: ROOT,
      env: { ...process.env, HOME: home, USERPROFILE: home, TRADEWINK_API_KEY: "" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    const finish = () => {
      child.kill("SIGKILL");
      const m = stderr.match(new RegExp(`http://127\\.0\\.0\\.1:${port}/oauth/authorize\\S*`));
      resolve({ stderr, authorizeUrl: m ? new URL(m[0]) : null });
    };
    child.stderr!.on("data", (d) => {
      stderr += d;
      if (/oauth\/authorize\S*/.test(stderr)) setTimeout(finish, 200);
    });
    child.on("exit", finish);
    setTimeout(finish, 8000).unref();
  });
}

async function setup(session: unknown) {
  const { server, port } = await startMock();
  const home = mkdtempSync(join(tmpdir(), "tw-mcp-test-"));
  const dir = join(home, ".tradewink", "mcp");
  mkdirSync(dir, { recursive: true });
  const redirect = `http://127.0.0.1:${await freePort()}/callback`;
  writeFileSync(join(dir, `127.0.0.1_${port}.json`), JSON.stringify({ redirectUri: redirect, ...(session as object) }));
  return { server, port, home, dir };
}

const legacySession = {
  tokens: { access_token: "stale-access", token_type: "Bearer", scope: "mcp" },
  clientInformation: { client_id: "old-client", scope: "mcp" },
};

test("trade mode: legacy-only cached session is cleared and re-consent requests exactly mcp:read mcp:trade", async () => {
  const { server, port, home, dir } = await setup(legacySession);
  try {
    const { stderr, authorizeUrl } = await runBridge(port, home, []);
    assert.match(stderr, /requires mcp:trade/);
    assert.ok(authorizeUrl, "authorize URL printed");
    assert.equal(authorizeUrl!.searchParams.get("scope"), "mcp:read mcp:trade");
    const saved = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf-8"));
    assert.equal(saved.tokens, undefined, "stale tokens cleared");
    assert.notEqual(saved.clientInformation?.client_id, "old-client", "stale client registration cleared");
  } finally {
    server.close();
  }
});

test("--read-only requests only mcp:read and does not announce re-consent for legacy tokens", async () => {
  const { server, port, home } = await setup(legacySession);
  try {
    const { stderr, authorizeUrl } = await runBridge(port, home, ["--read-only"]);
    assert.doesNotMatch(stderr, /requires mcp:trade/);
    assert.ok(authorizeUrl, "authorize URL printed (mock rejects the fake token)");
    assert.equal(authorizeUrl!.searchParams.get("scope"), "mcp:read");
  } finally {
    server.close();
  }
});

test("fresh install (no cache) never requests bare legacy mcp", async () => {
  const { server, port, home } = await setup({});
  try {
    const { authorizeUrl } = await runBridge(port, home, []);
    assert.ok(authorizeUrl);
    const scope = authorizeUrl!.searchParams.get("scope")!.split(" ");
    assert.deepEqual(scope.sort(), ["mcp:read", "mcp:trade"]);
  } finally {
    server.close();
  }
});
