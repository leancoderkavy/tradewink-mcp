#!/usr/bin/env node

/**
 * @tradewink/mcp — MCP stdio-to-HTTP bridge for the Tradewink trading platform.
 *
 * Runs as a local stdio MCP server and proxies every tool/resource call to the
 * remote Tradewink MCP server over Streamable HTTP.
 *
 * Startup never waits for the network or for sign-in. MCP hosts give a server
 * about a minute to start, and registry scanners only list tools. tools/list
 * comes from the remote when a saved session (or TRADEWINK_API_KEY) works,
 * otherwise from the last list the remote returned, otherwise from the tool
 * list bundled with this package (src/bundled-tools.json).
 *
 * Two auth modes, in order of preference:
 *   1. OAuth 2.1 (default) — the first tool call that needs an account opens a
 *      browser to https://tradewink.com/mcp/authorize and returns a tool error
 *      with the link. The bridge finishes PKCE + code exchange in the
 *      background and caches the tokens and the client registration at
 *      ~/.tradewink/mcp/<host>.json, then refreshes tokens automatically.
 *      Retry the tool once sign-in is done.
 *   2. TRADEWINK_API_KEY=tw_…        — a manual API key, for headless CI or
 *      sandboxes with no browser.
 *
 * Usage:
 *   npx @tradewink/mcp                                  # OAuth flow
 *   TRADEWINK_API_KEY=tw_xxx npx @tradewink/mcp         # API key fallback
 *   npx @tradewink/mcp --endpoint https://...           # custom endpoint
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createLockServer } from "node:net";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import bundledTools from "./bundled-tools.json";

// Keep DEFAULT_ENDPOINT on the live Fly hostname until
// `fly certs add mcp.tradewink.com` succeeds. Then switch to
// https://mcp.tradewink.com/mcp (grey-cloud CNAME required for ACME).
const DEFAULT_ENDPOINT = "https://tradewink-mcp.fly.dev/mcp";
const CLIENT_NAME = "Tradewink MCP Bridge";
const DEFAULT_REDIRECT_URI = "http://127.0.0.1:33418/callback";
// Long enough to create a Tradewink account mid-flow.
const SIGN_IN_TIMEOUT_MS = 15 * 60 * 1000;
// How long tools/list waits for a saved session to connect before answering
// from the cached or bundled list. Hosts time requests out after ~60 s.
const LIST_WAIT_MS = 10_000;

// The tool list the hosted server registers, generated from
// services/mcp_server; tests/mcp_server/test_fastmcp_import.py keeps it in step.
const BUNDLED_TOOLS = bundledTools as unknown as Tool[];

const readOnly = process.argv.includes("--read-only") || /^(1|true)$/i.test(process.env.TRADEWINK_MCP_READ_ONLY ?? "");
const paperTrading = process.argv.includes("--paper-trading") && !readOnly;
const requestedScope = paperTrading ? "mcp:read mcp:trade" : "mcp:read";
const tradeTools = new Set(["place_order", "close_position", "cancel_order", "update_preference", "reset_preference"]);

interface Config {
  endpoint: string;
  apiKey: string | null;
}

function loadConfig(): Config {
  let endpoint = DEFAULT_ENDPOINT;
  const endpointIdx = process.argv.indexOf("--endpoint");
  if (endpointIdx !== -1 && process.argv[endpointIdx + 1]) {
    endpoint = process.argv[endpointIdx + 1];
  }
  endpoint = process.env.TRADEWINK_ENDPOINT ?? endpoint;

  const target = new URL(endpoint);
  if (target.username || target.password || (target.protocol !== "https:" &&
      !(target.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(target.hostname)))) {
    throw new Error("Tradewink endpoints must use HTTPS (HTTP is allowed only on loopback).");
  }
  const apiKey = process.env.TRADEWINK_API_KEY || null;
  if (apiKey && !apiKey.startsWith("tw_")) {
    console.error(
      'Error: Invalid TRADEWINK_API_KEY format. Keys start with "tw_".',
    );
    process.exit(1);
  }
  return { endpoint, apiKey };
}

function log(message: string): void {
  console.error(`[tradewink-mcp] ${message}`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Disk-backed state: OAuth session and the last remote tool list
// ---------------------------------------------------------------------------

interface SessionState {
  requestedScope?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  redirectUri?: string;
}

function stateDir(): string {
  return join(homedir(), ".tradewink", "mcp");
}

function hostFileStem(endpoint: string): string {
  return new URL(endpoint).host.replace(/[^a-z0-9._-]/gi, "_");
}

function sessionSuffix(): string {
  const index = process.argv.indexOf("--session");
  const name = process.env.TRADEWINK_SESSION ?? (index >= 0 ? process.argv[index + 1] : undefined);
  if (index >= 0 && !name) throw new Error("--session requires a name.");
  if (!name) return "";
  if (!/^[a-z0-9_-]{1,64}$/i.test(name)) throw new Error("Invalid session name; use 1-64 letters, digits, underscores or hyphens.");
  return `.${name}`;
}

/** A JSON file written atomically. Falls back to memory if the disk is read-only. */
class JsonFile<T extends object> {
  private memory: T | null = null;
  private warned = false;

  constructor(private readonly path: string, private readonly required = false) {}

  read(): T | null {
    if (!existsSync(this.path)) return this.memory;
    try {
      const value = JSON.parse(readFileSync(this.path, "utf-8"));
      return value && typeof value === "object" ? (value as T) : this.memory;
    } catch {
      return this.memory;
    }
  }

  write(value: T): void {
    try {
      mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
      renameSync(tmp, this.path);
      this.memory = value;
    } catch (err) {
      if (this.required) throw new Error("Could not securely save Tradewink sign-in; retry after fixing local storage.");
      this.memory = value;
      if (!this.warned) {
        this.warned = true;
        log(`Could not save ${this.path} (${errorMessage(err)}); sign-in will last only for this session.`);
      }
    }
  }
}

class SessionStore {
  private readonly file: JsonFile<SessionState>;
  readonly ready: Promise<void>;

  constructor(endpoint: string) {
    const path = join(stateDir(), `${hostFileStem(endpoint)}${sessionSuffix()}.json`);
    // Kernel ownership ends even on SIGKILL. Collisions fail closed.
    const port = 20000 + createHash("sha256").update(path).digest().readUInt32BE(0) % 20000;
    const server = createLockServer(socket => socket.destroy());
    this.ready = new Promise<void>((resolve, reject) => {
      server.once("error", () => reject(new Error(
        "Another Tradewink bridge owns the saved sign-in. Use a different --session name for each host, or close the other window and restart.",
      )));
      server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
        try {
          const legacy = `${path}.owner`;
          if (existsSync(legacy)) {
            const owner = JSON.parse(readFileSync(legacy, "utf8"));
            if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error("Invalid legacy session owner.");
            try {
              process.kill(owner.pid, 0);
              throw new Error("Another Tradewink bridge owns the saved sign-in.");
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
            }
            unlinkSync(legacy);
          }
          // Also fence older bridge versions that only understand owner files.
          const ownership = JSON.stringify({ pid: process.pid, token: randomBytes(16).toString("hex") });
          mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
          writeFileSync(legacy, ownership, { flag: "wx", mode: 0o600 });
          process.once("exit", () => {
            try { if (readFileSync(legacy, "utf8") === ownership) unlinkSync(legacy); }
            catch { /* A later owner can recover after this process exits. */ }
          });
          server.unref(); resolve();
        } catch (err) { server.close(); reject(err); }
      });
    });
    this.ready.catch(() => {});
    this.file = new JsonFile(path, true);
  }

  read(): SessionState {
    return this.file.read() ?? {};
  }

  /** Update while this process exclusively owns the session. */
  update(change: (state: SessionState) => void): void {
    const state = this.read();
    change(state);
    this.file.write(state);
  }
}

class ToolCache {
  private readonly file: JsonFile<{ tools: Tool[] }>;

  constructor(endpoint: string) {
    this.file = new JsonFile(join(stateDir(), `${hostFileStem(endpoint)}.tools.json`));
  }

  load(): Tool[] | null {
    const tools = this.file.read()?.tools;
    return Array.isArray(tools) && tools.length > 0 ? tools : null;
  }

  save(tools: Tool[]): void {
    if (tools.length > 0) this.file.write({ tools });
  }
}

// ---------------------------------------------------------------------------
// Browser sign-in (loopback redirect, RFC 8252)
// ---------------------------------------------------------------------------

interface PendingSignIn {
  /** The authorize URL the user opens; reused until sign-in ends. */
  url: string;
  /** Resolves with the authorization code from the loopback redirect. */
  code: Promise<string>;
  cancel(): void;
  complete(error?: unknown): void;
}

function openBrowser(url: string): void {
  if (!["http:", "https:"].includes(new URL(url).protocol)) return;
  // Windows shell launchers interpret OAuth URL metacharacters. The link is
  // still printed and returned in the tool result for the user to open.
  if (process.platform === "win32") return;
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    const child = spawn(cmd, [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Best-effort: the copyable link remains available.
  }
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c]!,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html><meta charset=utf-8><title>Tradewink MCP</title><body style="font-family:system-ui;padding:2rem;background:#0b0e1a;color:#fafafa"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body>`;
}

/**
 * Listen on the loopback redirect URI, then open the browser. Rejects (e.g.
 * EADDRINUSE) before anything opens when the port cannot be bound.
 */
async function listenForSignIn(authorizationUrl: URL, redirectUri: string): Promise<PendingSignIn> {
  const redirect = new URL(redirectUri);
  const expectedState = authorizationUrl.searchParams.get("state");
  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  code.catch(() => {}); // Observed by the sign-in task; never an unhandled rejection.

  let response: import("node:http").ServerResponse | undefined;
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const settle = (outcome: { code: string } | { error: Error }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    if ("code" in outcome) resolveCode(outcome.code);
    else rejectCode(outcome.error);
  };

  const server = createServer((req, res) => {
    let url: URL;
    try { url = new URL(req.url ?? "/", redirect); }
    catch { res.writeHead(400, { Connection: "close" }).end("Invalid callback URL"); return; }
    if (req.method !== "GET" || url.origin !== redirect.origin) {
      res.writeHead(400, { Connection: "close" }).end("Invalid callback request"); return;
    }
    const reply = (status: number, title: string, body: string) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(page(title, body));
    };
    if (url.pathname !== redirect.pathname) {
      res.writeHead(404, { Connection: "close" }).end();
      return;
    }
    // A callback for another (older) sign-in must not end this one.
    // Fail closed: a callback without the exact state of this sign-in is rejected.
    if (!expectedState || url.searchParams.get("state") !== expectedState) {
      reply(400, "Sign-in link expired", "Return to your AI assistant and retry the tool to get a new link.");
      return;
    }
    const error = url.searchParams.get("error");
    if (error) {
      reply(200, "Authorization failed", error);
      settle({ error: new Error(`Sign-in was not completed (${error}).`) });
      return;
    }
    if (settled) { reply(409, "Sign-in in progress", "Return to your assistant when sign-in finishes."); return; }
    const authCode = url.searchParams.get("code");
    if (!authCode) {
      reply(400, "Missing code", "Retry the tool in your AI assistant to start again.");
      return;
    }
    response = res;
    settle({ code: authCode });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(redirect.port) || 33418, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  // Never keep the process alive on its own: when the host closes stdin, exit.
  server.unref();
  timer = setTimeout(() => settle({ error: new Error("Sign-in timed out after 15 minutes.") }), SIGN_IN_TIMEOUT_MS);
  timer.unref();

  const urlStr = authorizationUrl.toString();
  log(`Sign in to Tradewink in your browser to finish connecting:\n  ${urlStr}`);
  openBrowser(urlStr);
  return {
    url: urlStr,
    code,
    cancel: () => { response?.destroy(); settle({ error: new Error("Sign-in canceled.") }); },
    complete: (error?: unknown) => {
      const pending = response;
      response = undefined;
      if (!pending || pending.writableEnded || pending.destroyed) return;
      pending.writeHead(error ? 500 : 200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      pending.end(page(error ? "Sign-in failed" : "Connected", error
        ? "Return to your assistant and retry sign-in."
        : "You can close this window and retry the tool in your AI assistant."));
    },
  };
}

function portInUse(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE";
}

// ---------------------------------------------------------------------------
// Disk-backed OAuth client provider
// ---------------------------------------------------------------------------

class TradewinkOAuthProvider implements OAuthClientProvider {
  /** True only while a tool call connects. Only then may sign-in open a browser. */
  interactive = false;
  private pending: PendingSignIn | null = null;
  private started: PendingSignIn | null = null;
  private readonly redirect: string;

  get ready(): Promise<void> { return this.session.ready; }

  constructor(private readonly session: SessionStore) {
    // Nothing is written at startup; the redirect URI is saved with the
    // client registration it belongs to.
    this.redirect = session.read().redirectUri || (sessionSuffix()
      ? `http://127.0.0.1:${40000 + createHash("sha256").update(sessionSuffix()).digest().readUInt16BE(0) % 20000}/callback`
      : DEFAULT_REDIRECT_URI);
  }

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: CLIENT_NAME,
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: requestedScope,
    };
  }

  // The client registration is saved with the session and reused by every
  // later launch, so the bridge registers once per machine and endpoint.
  clientInformation(): OAuthClientInformationMixed | undefined {
    const saved = this.session.read();
    return saved.requestedScope === requestedScope ? saved.clientInformation : undefined;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.session.update((s) => {
      if (s.requestedScope !== requestedScope) {
        delete s.tokens;
        delete s.codeVerifier;
      }
      s.requestedScope = requestedScope;
      s.clientInformation = info;
      s.redirectUri = this.redirect;
    });
  }

  tokens(): OAuthTokens | undefined {
    const saved = this.session.read();
    return saved.requestedScope === requestedScope ? saved.tokens : undefined;
  }

  saveTokens(tokens: OAuthTokens): void {
    const granted = new Set((tokens.scope ?? "").split(/\s+/).filter(Boolean));
    if (!granted.has("mcp:read") || granted.has("mcp:trade") !== paperTrading || granted.size !== (paperTrading ? 2 : 1)) {
      throw new Error("The authorized scope differs from the requested Tradewink access. Sign in again.");
    }
    this.session.update((s) => void (s.tokens = tokens));
  }

  saveCodeVerifier(verifier: string): void {
    // Keep the verifier of a sign-in that is already open in the browser.
    if (this.pending) return;
    this.session.update((s) => void (s.codeVerifier = verifier));
  }

  codeVerifier(): string {
    const verifier = this.session.read().codeVerifier;
    if (!verifier) {
      throw new Error("No PKCE code verifier cached — retry the tool to sign in again");
    }
    return verifier;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    this.session.update((s) => {
      if (scope === "all" || scope === "client") delete s.clientInformation;
      if (scope === "all" || scope === "tokens") delete s.tokens;
      if (scope === "all" || scope === "verifier") delete s.codeVerifier;
    });
  }

  state(): string {
    return randomBytes(16).toString("base64url");
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (this.pending) return; // One sign-in at a time: reuse the open one.
    if (!this.interactive) return; // Never open a browser outside a tool call.
    authorizationUrl.searchParams.set("scope", requestedScope);
    const pending = await listenForSignIn(authorizationUrl, this.redirect);
    this.pending = pending;
    this.started = pending;
  }

  /** The sign-in waiting in the browser, if any. */
  currentSignIn(): PendingSignIn | null {
    return this.pending;
  }

  /** The sign-in started by the last connection attempt, handed over once. */
  takeStartedSignIn(): PendingSignIn | null {
    const started = this.started;
    this.started = null;
    return started;
  }

  endSignIn(signIn: PendingSignIn): void {
    if (this.pending === signIn) this.pending = null;
  }

  cancelSignIn(): void {
    this.pending?.cancel();
    this.pending = null;
  }
}

// ---------------------------------------------------------------------------
// Remote MCP client (HTTP connection to Tradewink), connected on demand
// ---------------------------------------------------------------------------

class SignInRequired extends Error {
  constructor(readonly authorizationUrl: string) {
    super("Tradewink sign-in required");
  }
}

function isUnauthorized(err: unknown): boolean {
  // The SDK's UnauthorizedError does not set `name`, so compare the class.
  return err instanceof UnauthorizedError;
}

const delay = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(resolve, ms, value).unref());

class RemoteBridge {
  readonly provider: TradewinkOAuthProvider | null;
  /** Called after every new connection; `afterSignIn` once browser sign-in completes. */
  onConnected: ((afterSignIn: boolean) => void) | null = null;
  private client: Client | null = null;
  private connecting: Promise<Client | null> | null = null;
  private requests: Promise<unknown> = Promise.resolve();
  private ownershipError: Error | null = null;

  /** Serialize requests sharing rotating OAuth credentials. */
  async request<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.requests.then(operation);
    this.requests = result.catch(() => {});
    return result;
  }

  constructor(private readonly config: Config) {
    this.provider = null;
    if (!config.apiKey) {
      try {
        this.provider = new TradewinkOAuthProvider(new SessionStore(config.endpoint));
      } catch (err) {
        this.ownershipError = err instanceof Error ? err : new Error(errorMessage(err));
        log(this.ownershipError.message);
      }
    }
  }

  /** Whether the bridge can connect without asking the user to sign in. */
  hasCredentials(): boolean {
    return Boolean(this.config.apiKey) || Boolean(this.provider?.tokens());
  }

  /**
   * The connected client, connecting with saved credentials when there are
   * any. Never opens a browser. Returns null when not signed in, unreachable,
   * or still connecting after `waitMs`.
   */
  async quietClient(waitMs?: number): Promise<Client | null> {
    try { await this.provider?.ready; } catch { return null; }
    if (this.client) return this.client;
    if (this.provider?.currentSignIn() || !this.hasCredentials()) return null;
    const attempt = this.connect(false).catch((err) => {
      log(connectionErrorMessage(err, this.config));
      return null;
    });
    return waitMs === undefined ? attempt : Promise.race([attempt, delay(waitMs, null)]);
  }

  /**
   * A connected client for a tool call. Without a valid session this starts
   * browser sign-in once (or reuses the one already open) and throws
   * SignInRequired with its authorize URL.
   */
  async clientForCall(): Promise<Client> {
    await this.provider?.ready;
    if (this.ownershipError) throw this.ownershipError;
    if (this.client) return this.client;
    const open = this.provider?.currentSignIn();
    if (open) throw new SignInRequired(open.url);
    const client = await this.connect(true);
    if (client) return client;
    const pending = this.provider?.currentSignIn();
    if (pending) throw new SignInRequired(pending.url);
    throw new Error("Tradewink did not accept the saved sign-in. Retry the tool to sign in again.");
  }

  /** Forget a client the server stopped accepting (e.g. revoked tokens). */
  dropClient(client: Client): void {
    if (this.client === client) this.client = null;
    void client.close().catch(() => {});
  }

  close(): void {
    this.provider?.cancelSignIn();
    const client = this.client;
    this.client = null;
    void client?.close().catch(() => {});
  }

  private async connect(interactive: boolean, afterSignIn = false): Promise<Client | null> {
    // One attempt at a time, so concurrent tool calls share one sign-in.
    while (this.connecting) {
      const result = await this.connecting.catch(() => null);
      if (this.client) return this.client;
      if (!interactive || this.provider?.currentSignIn()) return result;
    }
    const attempt = this.attempt(interactive, afterSignIn);
    this.connecting = attempt;
    try {
      return await attempt;
    } finally {
      if (this.connecting === attempt) this.connecting = null;
    }
  }

  private async attempt(interactive: boolean, afterSignIn: boolean): Promise<Client | null> {
    const client = new Client(
      { name: "tradewink-mcp-bridge", version: "0.3.3" },
      { capabilities: {} },
    );
    const url = new URL(this.config.endpoint);
    const provider = this.provider;
    const exchangeAbort = new AbortController();
    const transport = provider
      ? new StreamableHTTPClientTransport(url, {
          authProvider: provider,
          fetch: (input, init) => {
            let body = init?.body;
            // SDK discovery can supply every supported scope to dynamic registration.
            // Keep the bridge registration scoped to the same access as its consent URL.
            if (init?.method === "POST" && typeof body === "string" &&
                new URL(input instanceof Request ? input.url : input.toString()).pathname.endsWith("/register")) {
              const registration = JSON.parse(body);
              body = JSON.stringify({ ...registration, scope: requestedScope });
            }
            return fetch(input, {
              ...init, body,
              signal: init?.signal ? AbortSignal.any([init.signal, exchangeAbort.signal]) : exchangeAbort.signal,
            });
          },
        })
      : new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: `Bearer ${this.config.apiKey}` } },
        });

    if (provider) provider.interactive = interactive;
    try {
      await client.connect(transport);
    } catch (err) {
      if (provider && isUnauthorized(err)) {
        const started = provider.takeStartedSignIn();
        if (started) this.finishSignIn(transport, started, exchangeAbort);
        return null;
      }
      throw err;
    } finally {
      if (provider) provider.interactive = false;
    }
    this.client = client;
    client.onclose = () => {
      if (this.client === client) this.client = null;
    };
    this.onConnected?.(afterSignIn);
    return client;
  }

  /** Exchange the code from the browser for tokens, then connect for real. */
  private finishSignIn(transport: StreamableHTTPClientTransport, signIn: PendingSignIn, exchangeAbort: AbortController): void {
    const provider = this.provider!;
    let deadline: NodeJS.Timeout | undefined;
    signIn.code
      .then(async (code) => {
        deadline = setTimeout(() => exchangeAbort.abort(new Error("Token exchange timed out.")), 15_000);
        deadline.unref();
        try { await transport.finishAuth(code); }
        finally { clearTimeout(deadline); }
      })
      .then(() => {
        signIn.complete();
        provider.endSignIn(signIn);
        log("Signed in to Tradewink.");
        return this.connect(false, true);
      })
      .catch((err) => { signIn.complete(err); log(`Tradewink sign-in did not complete: ${errorMessage(err)}`); })
      .finally(() => provider.endSignIn(signIn));
  }
}

// ---------------------------------------------------------------------------
// Local MCP server (stdio, exposed to the user's LLM client)
// ---------------------------------------------------------------------------

function toolError(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function signInMessage(url: string): string {
  return [
    "Sign in to Tradewink to use this tool.",
    "A browser window should have opened. If it did not, open this link:",
    url,
    "Finish sign-in in your browser, then retry.",
  ].join("\n");
}

function connectionErrorMessage(err: unknown, config: Config): string {
  if (err instanceof SignInRequired) return signInMessage(err.authorizationUrl);
  if (portInUse(err)) {
    const port = (err as { port?: number }).port ?? 33418;
    return (
      `Tradewink sign-in could not start because port ${port} on this computer is in use, most ` +
      "likely by another window that is already signing in to Tradewink. Finish or close that " +
      "sign-in, then retry."
    );
  }
  if (err instanceof StreamableHTTPError && (err.code === 401 || err.code === 403)) {
    return config.apiKey
      ? "Tradewink did not accept TRADEWINK_API_KEY. Check the key, or remove it to sign in with your browser instead."
      : "Tradewink did not accept the saved sign-in. Retry the tool to sign in again.";
  }
  return `Could not reach Tradewink at ${config.endpoint} (${errorMessage(err)}). Check your connection, then retry.`;
}

/** Tokens the server keeps rejecting are forgotten, so the next call signs in again. */
function forgetRejectedSession(err: unknown, remote: RemoteBridge): void {
  if (err instanceof StreamableHTTPError && err.code === 401) {
    remote.provider?.invalidateCredentials("tokens");
  }
}

async function main() {
  const config = loadConfig();
  const remote = new RemoteBridge(config);
  const toolCache = new ToolCache(config.endpoint);

  const server = new Server(
    { name: "tradewink", version: "0.3.3" },
    { capabilities: { tools: { listChanged: true }, resources: {} } },
  );

  // Tell the host to re-fetch tools once sign-in completes, or when the remote
  // connects after tools/list was answered from the cached or bundled list.
  let servedFallbackTools = false;
  remote.onConnected = (afterSignIn) => {
    if (!afterSignIn && !servedFallbackTools) return;
    servedFallbackTools = false;
    void server.sendToolListChanged().catch(() => {});
  };

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const client = await remote.quietClient(LIST_WAIT_MS);
    if (client) {
      try {
        const result = await remote.request(() => client.listTools(request.params));
        if (!request.params?.cursor) toolCache.save(result.tools);
        return result;
      } catch (err) {
        if (isUnauthorized(err)) remote.dropClient(client);
        log(`Listing tools from Tradewink failed: ${errorMessage(err)}`);
      }
    }
    servedFallbackTools = true;
    return { tools: toolCache.load() ?? BUNDLED_TOOLS };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const params = { name: request.params.name, arguments: request.params.arguments };
    if (!paperTrading && tradeTools.has(params.name)) {
      return toolError("This tool requires --paper-trading with read-only mode disabled. OAuth users must grant paper-trading access.");
    }
    for (let attempt = 0; ; attempt++) {
      let client: Client;
      try {
        client = await remote.clientForCall();
      } catch (err) {
        forgetRejectedSession(err, remote);
        return toolError(connectionErrorMessage(err, config));
      }
      try {
        return await remote.request(() => client.callTool(params));
      } catch (err) {
        if (err instanceof McpError) throw err;
        if (isUnauthorized(err) && attempt === 0) {
          // Expired or revoked session: drop it and sign in again once.
          remote.dropClient(client);
          continue;
        }
        remote.dropClient(client);
        forgetRejectedSession(err, remote);
        return toolError(connectionErrorMessage(err, config));
      }
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    const client = await remote.quietClient(LIST_WAIT_MS);
    if (!client) return { resources: [] };
    try {
      return await remote.request(() => client.listResources(request.params));
    } catch (err) {
      log(`Listing resources from Tradewink failed: ${errorMessage(err)}`);
      return { resources: [] };
    }
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const client = await remote.quietClient(LIST_WAIT_MS);
    if (!client) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        "Sign in to Tradewink first: call any Tradewink tool, finish sign-in in your browser, then retry.",
      );
    }
    return remote.request(() => client.readResource(request.params));
  });

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    remote.close();
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The host closed the pipe: stop, including any sign-in still listening.
  process.stdin.once("end", shutdown);

  await server.connect(new StdioServerTransport());

  // Connect in the background when a session or API key exists, so the first
  // tools/list can come from the remote. Never opens a browser.
  if (remote.hasCredentials()) void remote.quietClient();
}

if (process.argv[2] === "setup") {
  import("./setup.js");
} else {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
