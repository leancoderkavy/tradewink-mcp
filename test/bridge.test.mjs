// Behavior of the stdio bridge (dist/index.js) against a local mock of the
// hosted server and its OAuth authorization server.
// Run after `npm run build`: node --test --test-concurrency=1 test/bridge.test.mjs
//
// The bridge runs with HOME and PATH pointed at a temporary directory that only
// holds `node`, so it never reads real credentials and cannot open a browser.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { REMOTE_TOOLS, startMockTradewink } from "./mock-tradewink.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BRIDGE = join(ROOT, "dist", "index.js");
const BUNDLED = JSON.parse(readFileSync(join(ROOT, "src", "bundled-tools.json"), "utf-8"));
const SIGN_IN_URL = /https?:\/\/\S+\/oauth\/authorize\?\S+/;

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "tradewink-bridge-test-"));
  symlinkSync(process.execPath, join(home, "node"));
  return home;
}

function sessionPath(home, endpoint) {
  return join(home, ".tradewink", "mcp", `${new URL(endpoint).host.replace(/[^a-z0-9._-]/gi, "_")}.json`);
}

/** Point sign-in at a free loopback port so tests never touch 33418. */
async function seedRedirectPort(home, endpoint) {
  const port = await freePort();
  mkdirSync(join(home, ".tradewink", "mcp"), { recursive: true });
  writeFileSync(sessionPath(home, endpoint), JSON.stringify({ redirectUri: `http://127.0.0.1:${port}/callback` }));
  return port;
}

function startBridge({ home, endpoint, apiKey, session, args = [] }) {
  const env = { HOME: home, USERPROFILE: home, PATH: home, TRADEWINK_ENDPOINT: endpoint };
  if (apiKey) env.TRADEWINK_API_KEY = apiKey;
  if (session) env.TRADEWINK_SESSION = session;
  const child = spawn(process.execPath, [BRIDGE, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const listeners = new Set();
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    let newline;
    while ((newline = stdout.indexOf("\n")) >= 0) {
      const line = stdout.slice(0, newline).trim();
      stdout = stdout.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id).resolve(message);
        pending.delete(message.id);
      } else if (message.method) {
        notifications.push(message);
        for (const listener of listeners) listener(message);
      }
    }
  });
  const exited = new Promise((resolve) =>
    child.on("exit", (code) => {
      // A bridge that dies must fail the test, not leave it waiting forever.
      for (const { reject } of pending.values()) reject(new Error(`bridge exited (${code}): ${stderr}`));
      pending.clear();
      resolve(code);
    }),
  );

  const bridge = {
    child,
    exited,
    notifications,
    get stderr() {
      return stderr;
    },
    send(message) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    },
    request(method, params = {}) {
      const id = nextId++;
      const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      if (child.exitCode !== null) {
        pending.delete(id);
        return Promise.reject(new Error(`bridge exited (${child.exitCode}): ${stderr}`));
      }
      bridge.send({ id, method, params });
      return reply;
    },
    async initialize() {
      const reply = await bridge.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "bridge-test", version: "1.0.0" },
      });
      bridge.send({ method: "notifications/initialized" });
      return reply;
    },
    async callTool(name) {
      const reply = await bridge.request("tools/call", { name, arguments: {} });
      assert.ok(reply.result, JSON.stringify(reply));
      return reply.result;
    },
    waitForNotification(method, timeoutMs = 10_000) {
      const seen = notifications.find((message) => message.method === method);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${method} within ${timeoutMs} ms`)), timeoutMs);
        const listener = (message) => {
          if (message.method !== method) return;
          clearTimeout(timer);
          listeners.delete(listener);
          resolve(message);
        };
        listeners.add(listener);
      });
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null && !child.stdin.destroyed) child.stdin.end();
      await exited;
    },
  };
  return bridge;
}

const resultText = (result) => result.content.map((part) => part.text).join("\n");

function signInUrl(result) {
  assert.equal(result.isError, true, resultText(result));
  const text = resultText(result);
  assert.match(text, /Finish sign-in in your browser, then retry\./);
  const match = text.match(SIGN_IN_URL);
  assert.ok(match, text);
  return match[0];
}

async function withSetup(run, { apiKey } = {}) {
  const mock = await startMockTradewink({ apiKey });
  const home = makeHome();
  const bridges = [];
  try {
    await run({
      mock,
      home,
      launch: (options = {}) => {
        const bridge = startBridge({ home, endpoint: mock.endpoint, apiKey, ...options });
        bridges.push(bridge);
        return bridge;
      },
    });
  } finally {
    await Promise.all(bridges.map((bridge) => bridge.stop()));
    await mock.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("stdio bridge", { timeout: 120_000 }, () => {
  it("starts and lists the bundled tools with no saved session, without any network call", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      const bridge = launch();
      const started = Date.now();
      const init = await bridge.initialize();
      assert.equal(init.result.serverInfo.name, "tradewink");
      assert.deepEqual(init.result.capabilities.tools, { listChanged: true });
      assert.ok(Date.now() - started < 5_000, "initialize must not wait for sign-in");

      const list = await bridge.request("tools/list");
      assert.deepEqual(list.result.tools, BUNDLED);
      assert.ok(list.result.tools.length >= 39);

      // No registration or credentials: only the temporary ownership file exists.
      assert.equal(mock.state.mcpRequests, 0);
      assert.equal(mock.state.registrations.length, 0);
      assert.equal(existsSync(sessionPath(home, mock.endpoint)), false);
      assert.equal(existsSync(`${sessionPath(home, mock.endpoint)}.owner`), true);
      await bridge.stop();
      assert.equal(existsSync(`${sessionPath(home, mock.endpoint)}.owner`), false);
    });
  });

  it("keeps running and answers with a clear error when the endpoint is unreachable", async () => {
    const home = makeHome();
    const endpoint = `http://127.0.0.1:${await freePort()}/mcp`;
    const bridge = startBridge({ home, endpoint });
    try {
      await bridge.initialize();
      const list = await bridge.request("tools/list");
      assert.equal(list.result.tools.length, BUNDLED.length);
      const result = await bridge.callTool("get_account");
      assert.equal(result.isError, true);
      assert.match(resultText(result), /Could not reach Tradewink at http:\/\/127\.0\.0\.1:\d+\/mcp/);
      assert.equal(bridge.child.exitCode, null);
    } finally {
      await bridge.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("first tool call starts exactly one sign-in, reuses it, and works once signed in", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      await seedRedirectPort(home, mock.endpoint);
      const bridge = launch();
      await bridge.initialize();
      await bridge.request("tools/list"); // served from the bundled list

      const [first, concurrent] = await Promise.all([bridge.callTool("get_account"), bridge.callTool("get_positions")]);
      const url = signInUrl(first);
      assert.equal(signInUrl(concurrent), url);
      assert.equal(signInUrl(await bridge.callTool("get_watchlist")), url);
      assert.equal(mock.state.registrations.length, 1);
      assert.equal(mock.state.registrations[0].client_name, "Tradewink MCP Bridge");
      assert.match(bridge.stderr, /Sign in to Tradewink in your browser/);
      assert.equal(mock.state.toolCalls.length, 0);

      const callback = await mock.approve(url);
      assert.equal(callback.status, 200);
      assert.match(await callback.text(), /Connected/);

      // The host is told to re-list: the live list replaces the bundled one.
      await bridge.waitForNotification("notifications/tools/list_changed");
      const live = await bridge.request("tools/list");
      assert.deepEqual(
        live.result.tools.map((tool) => tool.name),
        REMOTE_TOOLS.map((tool) => tool.name),
      );

      const result = await bridge.callTool("get_account");
      assert.notEqual(result.isError, true, resultText(result));
      assert.equal(resultText(result), "remote ran get_account");
      assert.deepEqual(mock.state.toolCalls, ["get_account"]);
      assert.equal(mock.state.registrations.length, 1);
      assert.equal(mock.state.tokenRequests, 1);
    });
  });

  it("reuses the saved client registration and session across launches", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      await seedRedirectPort(home, mock.endpoint);

      // Launch 1: sign-in starts, but the host quits before the user finishes.
      const first = launch();
      await first.initialize();
      const firstUrl = signInUrl(await first.callTool("get_account"));
      assert.equal(new URL(firstUrl).searchParams.get("scope"), "mcp:read");
      assert.equal(mock.state.registrations[0].scope, "mcp:read");
      await first.stop();
      assert.equal(mock.state.registrations.length, 1);

      // Launch 2: a new sign-in with the same registered client.
      const second = launch();
      await second.initialize();
      const secondUrl = signInUrl(await second.callTool("get_account"));
      const clientId = (url) => new URL(url).searchParams.get("client_id");
      assert.equal(clientId(secondUrl), clientId(firstUrl));
      assert.equal(mock.state.registrations.length, 1);
      await mock.approve(secondUrl);
      await second.waitForNotification("notifications/tools/list_changed");
      await second.stop();

      // Launch 3: the saved session lists live tools and calls them at once.
      const third = launch();
      await third.initialize();
      const list = await third.request("tools/list");
      assert.ok(list.result.tools.some((tool) => tool.name === "remote_only_tool"));
      const result = await third.callTool("get_account");
      assert.equal(resultText(result), "remote ran get_account");
      assert.equal(mock.state.registrations.length, 1);
      assert.equal(mock.state.tokenRequests, 1);

      // The registration and tokens live in the session file, owner-only.
      const saved = JSON.parse(readFileSync(sessionPath(home, mock.endpoint), "utf-8"));
      assert.equal(saved.clientInformation.client_id, clientId(firstUrl));
      assert.ok(saved.tokens.access_token);
      if (process.platform !== "win32") {
        const { statSync } = await import("node:fs");
        assert.equal(statSync(sessionPath(home, mock.endpoint)).mode & 0o077, 0);
      }
    });
  });

  it("requires fresh consent to move a read session to paper trading", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      await seedRedirectPort(home, mock.endpoint);
      const reader = launch();
      await reader.initialize();
      assert.match(resultText(await reader.callTool("place_order")), /--paper-trading/);
      const readUrl = signInUrl(await reader.callTool("get_account"));
      await mock.approve(readUrl);
      await reader.waitForNotification("notifications/tools/list_changed");
      await reader.stop();
      const paper = launch({ args: ["--paper-trading"] });
      await paper.initialize();
      const paperUrl = signInUrl(await paper.callTool("get_account"));
      assert.equal(new URL(paperUrl).searchParams.get("scope"), "mcp:read mcp:trade");
      assert.equal(mock.state.registrations.length, 2);
    });
  });

  it("reports a busy sign-in port instead of crashing", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      const port = await seedRedirectPort(home, mock.endpoint);
      const blocker = createServer();
      await new Promise((resolve) => blocker.listen(port, "127.0.0.1", resolve));
      try {
        const bridge = launch();
        await bridge.initialize();
        const result = await bridge.callTool("get_account");
        assert.equal(result.isError, true);
        assert.match(resultText(result), new RegExp(`port ${port} on this computer is in use`));
        assert.equal(bridge.child.exitCode, null);
      } finally {
        await new Promise((resolve) => blocker.close(resolve));
      }
    });
  });

  it("exits when the host closes stdin, even with a sign-in open", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      const port = await seedRedirectPort(home, mock.endpoint);
      const bridge = launch();
      await bridge.initialize();
      signInUrl(await bridge.callTool("get_account"));
      bridge.child.stdin.end();
      assert.equal(await bridge.exited, 0);
      // The loopback listener is gone with it.
      const probe = createServer();
      await new Promise((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", resolve);
      });
      await new Promise((resolve) => probe.close(resolve));
    });
  });

  it("blocks a second process from changing a pending browser PKCE session", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      await seedRedirectPort(home, mock.endpoint);
      const first = launch();
      await first.initialize();
      const url = signInUrl(await first.callTool("get_account"));
      const before = readFileSync(sessionPath(home, mock.endpoint), "utf8");
      const second = launch();
      await second.initialize();
      const listed = await second.request("tools/list");
      assert.equal(listed.result.tools.length, BUNDLED.length);
      const blocked = await second.callTool("get_positions");
      assert.equal(blocked.isError, true);
      assert.match(resultText(blocked), /Another Tradewink bridge owns the saved sign-in/);
      assert.equal(readFileSync(sessionPath(home, mock.endpoint), "utf8"), before);
      assert.equal(mock.state.registrations.length, 1);
      await mock.approve(url);
      await first.waitForNotification("notifications/tools/list_changed");
      assert.equal(resultText(await first.callTool("get_account")), "remote ran get_account");
      await first.stop();
      await second.stop();
      const successor = launch();
      await successor.initialize();
      assert.equal(resultText(await successor.callTool("get_account")), "remote ran get_account");
    });
  });

  it("blocks shared saved tokens before another process can refresh or use them", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      await seedRedirectPort(home, mock.endpoint);
      const first = launch();
      await first.initialize();
      const url = signInUrl(await first.callTool("get_account"));
      await mock.approve(url);
      await first.waitForNotification("notifications/tools/list_changed");
      const before = readFileSync(sessionPath(home, mock.endpoint), "utf8");
      const requestCount = mock.state.mcpPostRequests;
      const tokenCount = mock.state.tokenRequests;
      const second = launch();
      await second.initialize();
      const blocked = await second.callTool("get_account");
      assert.equal(blocked.isError, true);
      assert.match(resultText(blocked), /Another Tradewink bridge owns/);
      assert.equal(mock.state.mcpPostRequests, requestCount);
      assert.equal(mock.state.tokenRequests, tokenCount);
      assert.equal(readFileSync(sessionPath(home, mock.endpoint), "utf8"), before);
    });
  });

  it("recovers automatically after SIGKILL without changing saved tokens", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      await seedRedirectPort(home, mock.endpoint);
      const first = launch(); await first.initialize();
      await mock.approve(signInUrl(await first.callTool("get_account")));
      await first.waitForNotification("notifications/tools/list_changed");
      const before = readFileSync(sessionPath(home, mock.endpoint), "utf8");
      first.child.kill("SIGKILL"); await first.exited;
      const second = launch(); await second.initialize();
      assert.equal(resultText(await second.callTool("get_account")), "remote ran get_account");
      assert.equal(readFileSync(sessionPath(home, mock.endpoint), "utf8"), before);
    });
  });

  it("isolates simultaneous host PKCE and tokens", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      const first = launch({session: "cursor"}); const second = launch({session: "codex"});
      await Promise.all([first.initialize(), second.initialize()]);
      const urls = await Promise.all([first, second].map(async b => signInUrl(await b.callTool("get_account"))));
      assert.notEqual(new URL(urls[0]).searchParams.get("client_id"), new URL(urls[1]).searchParams.get("client_id"));
      const replies = await Promise.all(urls.map(url => mock.approve(url)));
      assert.ok(replies.every(r => r.status === 200));
      await Promise.all([first,second].map(b => b.waitForNotification("notifications/tools/list_changed")));
      assert.ok((await Promise.all([first,second].map(b => b.callTool("get_account")))).every(r => !r.isError));
      const base = sessionPath(home, mock.endpoint).slice(0,-5);
      const a = JSON.parse(readFileSync(`${base}.cursor.json`, "utf8"));
      const b = JSON.parse(readFileSync(`${base}.codex.json`, "utf8"));
      assert.notEqual(a.tokens.refresh_token,b.tokens.refresh_token);
      assert.notEqual(a.codeVerifier,b.codeVerifier);
      mock.state.accessTokens.clear();
      const results = await Promise.all([first,second].map(b => b.callTool("get_account")));
      assert.ok(results.every(r => !r.isError),JSON.stringify(results));
      assert.equal(mock.state.refreshRequests,2);
      const freshA = JSON.parse(readFileSync(`${base}.cursor.json`, "utf8"));
      const freshB = JSON.parse(readFileSync(`${base}.codex.json`, "utf8"));
      assert.notEqual(freshA.tokens.refresh_token,a.tokens.refresh_token);
      assert.notEqual(freshB.tokens.refresh_token,b.tokens.refresh_token);
      assert.equal(mock.state.refreshTokens.has(a.tokens.refresh_token),false);
      assert.equal(mock.state.refreshTokens.has(b.tokens.refresh_token),false);
    });
  });

  it("rejects malformed callback URLs without ending the valid sign-in", async () => {
    await withSetup(async ({mock,home,launch}) => {
      const port = await seedRedirectPort(home,mock.endpoint);
      const bridge = launch(); await bridge.initialize();
      const url = signInUrl(await bridge.callTool("get_account"));
      const raw = await new Promise((resolve,reject) => {
        const socket = connect(port,"127.0.0.1",() => socket.write("GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"));
        let data=""; socket.on("data",chunk => data+=chunk); socket.on("end",()=>resolve(data)); socket.on("error",reject);
      });
      assert.match(raw,/400 Bad Request/);
      assert.equal((await mock.approve(url)).status,200);
      await bridge.waitForNotification("notifications/tools/list_changed");
      assert.equal(resultText(await bridge.callTool("get_account")),"remote ran get_account");
    });
  });

  it("survives reconnect failure after successful OAuth completion", async () => {
    await withSetup(async ({mock,home,launch}) => {
      await seedRedirectPort(home,mock.endpoint);
      const bridge = launch(); await bridge.initialize();
      const url = signInUrl(await bridge.callTool("get_account"));
      mock.state.failAuthenticatedMcp = true;
      const response = await mock.approve(url);
      assert.equal(response.status,200);
      assert.match(await response.text(),/Connected/);
      const failed = await bridge.callTool("get_account");
      assert.equal(failed.isError,true);
      mock.state.failAuthenticatedMcp = false;
      assert.equal(resultText(await bridge.callTool("get_account")),"remote ran get_account");
      assert.equal(bridge.child.exitCode,null);
      assert.doesNotMatch(bridge.stderr,/ERR_HTTP_HEADERS_SENT/);
    });
  });

  it("aborts stalled token response bodies and allows a fresh sign-in", async () => {
    await withSetup(async ({mock,home,launch}) => {
      await seedRedirectPort(home,mock.endpoint);
      const bridge = launch(); await bridge.initialize();
      const url = signInUrl(await bridge.callTool("get_account"));
      mock.state.stallTokenExchange = true;
      const response = await mock.approve(url);
      assert.equal(response.status,500);
      assert.match(await response.text(),/Sign-in failed/);
      assert.equal(JSON.parse(readFileSync(sessionPath(home,mock.endpoint),"utf8")).tokens,undefined);
      mock.state.stallTokenExchange = false;
      const retry = signInUrl(await bridge.callTool("get_account"));
      assert.notEqual(retry,url);
      assert.equal((await mock.approve(retry)).status,200);
      assert.equal(resultText(await bridge.callTool("get_account")),"remote ran get_account");
    });
  });

  it("reports exchange failure in the callback page", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      const port = await seedRedirectPort(home,mock.endpoint);
      const bridge = launch(); await bridge.initialize();
      const url = new URL(signInUrl(await bridge.callTool("get_account")));
      const response = await fetch(`http://127.0.0.1:${port}/callback?code=invalid&state=${url.searchParams.get("state")}`);
      assert.equal(response.status,500);
      assert.match(await response.text(),/Sign-in failed/);
      assert.equal(JSON.parse(readFileSync(sessionPath(home,mock.endpoint),"utf8")).tokens,undefined);
    });
  });

  it("rejects a sign-in callback with a missing or wrong OAuth state (KAV-245)", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      const port = await seedRedirectPort(home, mock.endpoint);
      const bridge = launch(); await bridge.initialize();
      const url = signInUrl(await bridge.callTool("get_account"));
      const expected = new URL(url).searchParams.get("state");
      assert.ok(expected && expected.length >= 16, "authorize URL carries a random state");
      for (const query of ["code=twac_forged&state=attacker", "code=twac_forged", `code=twac_forged&state=${expected}x`]) {
        const response = await fetch(`http://127.0.0.1:${port}/callback?${query}`);
        assert.equal(response.status, 400, query);
        assert.match(await response.text(), /Sign-in link expired/);
      }
      assert.equal(mock.state.tokenRequests, 0);
      assert.equal(JSON.parse(readFileSync(sessionPath(home, mock.endpoint), "utf8")).tokens, undefined);
      // The real sign-in is still pending and completes with the right state.
      assert.equal((await mock.approve(url)).status, 200);
      await bridge.waitForNotification("notifications/tools/list_changed");
      assert.equal(resultText(await bridge.callTool("get_account")), "remote ran get_account");
      assert.equal(mock.state.tokenRequests, 1);
    });
  });

  it("fails sign-in when token persistence fails", async () => {
    await withSetup(async ({ mock, home, launch }) => {
      await seedRedirectPort(home,mock.endpoint);
      const bridge = launch(); await bridge.initialize();
      const url = signInUrl(await bridge.callTool("get_account"));
      const path = sessionPath(home,mock.endpoint);
      mkdirSync(`${path}.${bridge.child.pid}.tmp`);
      const response = await mock.approve(url);
      assert.equal(response.status,500);
      assert.match(await response.text(),/Sign-in failed/);
      assert.equal(JSON.parse(readFileSync(path,"utf8")).tokens,undefined);
    });
  });

  it("rejects insecure non-loopback endpoints before sending credentials", async () => {
    const home = makeHome();
    const bridge = startBridge({home,endpoint:"http://example.com/mcp",apiKey:"tw_test"});
    try { assert.equal(await bridge.exited,1); assert.match(bridge.stderr,/must use HTTPS/); }
    finally { await bridge.stop(); rmSync(home,{recursive:true,force:true}); }
  });

  it("serializes concurrent tool requests sharing rotating credentials", async () => {
    await withSetup(async ({ mock, launch }) => {
      mock.state.toolDelayMs = 30;
      const bridge = launch();
      await bridge.initialize();
      await bridge.request("tools/list");
      const results = await Promise.all([bridge.callTool("get_account"), bridge.callTool("get_positions")]);
      assert.ok(results.every(result => !result.isError));
      assert.equal(mock.state.toolCalls.length, 2);
      assert.equal(mock.state.maxActiveToolCalls, 1);
    }, { apiKey: "tw_test_key_for_bridge" });
  });

  it("uses TRADEWINK_API_KEY without any OAuth registration", async () => {
    await withSetup(
      async ({ mock, launch }) => {
        const bridge = launch();
        await bridge.initialize();
        const list = await bridge.request("tools/list");
        assert.ok(list.result.tools.some((tool) => tool.name === "remote_only_tool"));
        assert.equal(resultText(await bridge.callTool("get_account")), "remote ran get_account");
        assert.equal(mock.state.registrations.length, 0);
      },
      { apiKey: "tw_test_key_for_bridge" },
    );
  });
});
