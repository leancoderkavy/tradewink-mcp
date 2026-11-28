import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";

/** OAuth scope handling kept separate from the executable bridge entrypoint. */

export const SCOPE_READ = "mcp:read";
export const SCOPE_TRADE = "mcp:trade";
export const SCOPE_LEGACY = "mcp";

export function requestedScope(readOnly: boolean): string {
  return readOnly ? SCOPE_READ : `${SCOPE_READ} ${SCOPE_TRADE}`;
}

export function parseScopes(scope: string | undefined): Set<string> {
  return new Set((scope ?? "").split(/\s+/).filter(Boolean));
}

export function hasTradeScope(scope: string | undefined): boolean {
  return parseScopes(scope).has(SCOPE_TRADE);
}

/** Set the exact scope sent to the authorization endpoint. */
export function applyRequestedScope(url: URL, scope: string): URL {
  url.searchParams.set("scope", scope);
  return url;
}

export interface ScopeSession {
  tokens?: { scope?: string };
  clientInformation?: { scope?: string };
}

export function staleReason(session: ScopeSession, readOnly: boolean): string | null {
  if (!session.tokens) return null;

  // Pre-0.3.2 token responses did not include scope; they were legacy mcp.
  const scopes = parseScopes(session.tokens.scope ?? SCOPE_LEGACY);
  if (!readOnly && !scopes.has(SCOPE_TRADE)) {
    return "the cached sign-in does not include mcp:trade";
  }
  if (
    readOnly &&
    !scopes.has(SCOPE_LEGACY) &&
    !scopes.has(SCOPE_READ) &&
    !scopes.has(SCOPE_TRADE)
  ) {
    return "the cached sign-in has no recognized Tradewink MCP scope";
  }
  return null;
}

interface ToolResultLike {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
}

/** Conservatively identify the server's missing-trade-scope error response. */
export function isTradeScopeError(result: ToolResultLike): boolean {
  if (!result.isError || !Array.isArray(result.content)) return false;
  return result.content.some(
    (item) =>
      item.type === "text" &&
      typeof item.text === "string" &&
      item.text.toLowerCase().includes("read-only") &&
      item.text.toLowerCase().includes("mcp:trade"),
  );
}

/**
 * SDK >= 1.32 does not set `name` on UnauthorizedError, so match the class
 * (a name-only check made the interactive sign-in flow unreachable).
 */
export function isUnauthorizedError(err: unknown): boolean {
  return (
    err instanceof UnauthorizedError ||
    (err instanceof Error && err.name === "UnauthorizedError")
  );
}
