// A local stand-in for the hosted Tradewink MCP server and its OAuth 2.1
// authorization server (services/mcp_server/oauth.py), for bridge tests.
// Nothing here contacts the network beyond 127.0.0.1.

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });

const s256 = (verifier) => createHash("sha256").update(verifier).digest("base64url");

export const REMOTE_TOOLS = [
  {
    name: "get_account",
    description: "Remote account tool",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "remote_only_tool",
    description: "Only the signed-in remote lists this tool",
    inputSchema: { type: "object", properties: {} },
  },
];

export async function startMockTradewink({ apiKey = null } = {}) {
  const state = {
    registrations: [],
    tokenRequests: 0,
    refreshRequests: 0,
    refreshTokens: new Map(),
    codes: new Map(),
    accessTokens: new Set(),
    toolCalls: [],
    activeToolCalls: 0,
    maxActiveToolCalls: 0,
    toolDelayMs: 0,
    mcpRequests: 0,
    mcpPostRequests: 0,
  };
  let base = "";

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    const body = await readBody(req);

    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
      return json(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: ["mcp", "mcp:read", "mcp:trade"],
        bearer_methods_supported: ["header"],
      });
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (req.method === "POST" && url.pathname === "/oauth/register") {
      const payload = JSON.parse(body || "{}");
      const client_id = `twmcp_${state.registrations.length + 1}`;
      state.registrations.push({ client_id, ...payload });
      return json(res, 201, {
        ...payload,
        client_id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        token_endpoint_auth_method: "none",
      });
    }
    if (req.method === "POST" && url.pathname === "/oauth/token") {
      state.tokenRequests += 1;
      if (state.stallTokenExchange) { res.writeHead(200, {"Content-Type":"application/json"}); res.write("{"); return; }
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "refresh_token") {
        state.refreshRequests++;
        const old = form.get("refresh_token");
        if (state.refreshTokens.get(old) !== form.get("client_id")) return json(res,400,{error:"invalid_grant"});
        state.refreshTokens.delete(old);
        const access = `tw_at_${randomBytes(12).toString("hex")}`;
        const refresh = `tw_rt_${randomBytes(12).toString("hex")}`;
        state.accessTokens.add(access);
        state.refreshTokens.set(refresh, form.get("client_id"));
        return json(res,200,{access_token:access,refresh_token:refresh,token_type:"Bearer",expires_in:3600,scope:state.registrations.find((registration) => registration.client_id === form.get("client_id")).scope});
      }
      if (form.get("grant_type") !== "authorization_code") {
        return json(res, 400, { error: "unsupported_grant_type" });
      }
      const grant = state.codes.get(form.get("code"));
      if (
        !grant ||
        grant.clientId !== form.get("client_id") ||
        grant.redirectUri !== form.get("redirect_uri") ||
        grant.challenge !== s256(form.get("code_verifier") ?? "")
      ) {
        return json(res, 400, { error: "invalid_grant" });
      }
      state.codes.delete(form.get("code"));
      const access = `tw_at_${randomBytes(12).toString("hex")}`;
      state.accessTokens.add(access);
      const refresh = `tw_rt_${randomBytes(12).toString("hex")}`;
      state.refreshTokens.set(refresh,form.get("client_id"));
      return json(res, 200, {
        access_token: access,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: refresh,
        scope: grant.scope,
      });
    }
    if (url.pathname === "/mcp") {
      state.mcpRequests += 1;
      if (req.method === "POST") state.mcpPostRequests += 1;
      const auth = req.headers.authorization ?? "";
      if (auth && state.failAuthenticatedMcp) return json(res, 503, {error: "unavailable"});
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!state.accessTokens.has(token) && !(apiKey && token === apiKey)) {
        return json(
          res,
          401,
          { error: "Unauthorized" },
          {
            "WWW-Authenticate": `Bearer realm="tradewink-mcp", error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
          },
        );
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const message = JSON.parse(body);
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const reply = (result) => json(res, 200, { jsonrpc: "2.0", id: message.id, result });
      switch (message.method) {
        case "initialize":
          return reply({
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "mock-tradewink", version: "1.0.0" },
          });
        case "tools/list":
          return reply({ tools: REMOTE_TOOLS });
        case "tools/call":
          state.toolCalls.push(message.params.name);
          state.activeToolCalls++;
          state.maxActiveToolCalls = Math.max(state.maxActiveToolCalls, state.activeToolCalls);
          if (state.toolDelayMs) await new Promise(resolve => setTimeout(resolve, state.toolDelayMs));
          state.activeToolCalls--;
          return reply({ content: [{ type: "text", text: `remote ran ${message.params.name}` }] });
        case "resources/list":
          return reply({ resources: [] });
        default:
          return json(res, 200, {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not found" },
          });
      }
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    endpoint: `${base}/mcp`,
    state,
    /**
     * Play the browser: approve the consent for an authorize URL the bridge
     * handed out, then follow the redirect to the bridge's loopback listener.
     */
    async approve(authorizeUrl) {
      const params = new URL(authorizeUrl).searchParams;
      const code = `twac_${randomBytes(12).toString("hex")}`;
      state.codes.set(code, {
        clientId: params.get("client_id"),
        redirectUri: params.get("redirect_uri"),
        challenge: params.get("code_challenge"),
        scope: params.get("scope") ?? "mcp:read",
      });
      const callback = new URL(params.get("redirect_uri"));
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", params.get("state") ?? "");
      return fetch(callback);
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
