import assert from "node:assert/strict";
import test from "node:test";
import {
  SCOPE_LEGACY,
  applyRequestedScope,
  isTradeScopeError,
  requestedScope,
  staleReason,
} from "../src/scopes.ts";

test("requested scopes never request bare legacy mcp", () => {
  assert.equal(requestedScope(true), "mcp:read");
  assert.equal(requestedScope(false), "mcp:read mcp:trade");
  assert(!requestedScope(false).split(" ").includes(SCOPE_LEGACY));
});

test("applyRequestedScope overwrites scope and preserves other URL parameters", () => {
  const oldScope = new URL("https://example.test/auth?scope=mcp%20mcp%3Aread%20mcp%3Atrade&state=abc&x=1");
  applyRequestedScope(oldScope, requestedScope(false));
  assert.equal(oldScope.searchParams.get("scope"), "mcp:read mcp:trade");
  assert.equal(oldScope.searchParams.get("state"), "abc");
  assert.equal(oldScope.searchParams.get("x"), "1");

  const noScope = new URL("https://example.test/auth?state=def");
  applyRequestedScope(noScope, requestedScope(true));
  assert.equal(noScope.searchParams.get("scope"), "mcp:read");
  assert.equal(noScope.searchParams.get("state"), "def");
});

test("staleReason identifies only sessions that need re-consent", () => {
  const cases: Array<[string, Parameters<typeof staleReason>[0], boolean, string | null]> = [
    ["no tokens", {}, false, null],
    ["legacy scope", { tokens: { scope: "mcp" } }, false, "the cached sign-in does not include mcp:trade"],
    ["missing scope defaults to legacy", { tokens: {} }, false, "the cached sign-in does not include mcp:trade"],
    ["read scope in trade mode", { tokens: { scope: "mcp:read" } }, false, "the cached sign-in does not include mcp:trade"],
    ["trade scope", { tokens: { scope: "mcp:read mcp:trade" } }, false, null],
    ["legacy token read-only", { tokens: { scope: "mcp" } }, true, null],
    ["empty token scope read-only", { tokens: { scope: "" } }, true, "the cached sign-in has no recognized Tradewink MCP scope"],
  ];
  for (const [name, session, readOnly, expected] of cases) {
    assert.equal(staleReason(session, readOnly), expected, name);
  }
});

test("isTradeScopeError is conservative", () => {
  assert.equal(isTradeScopeError({ isError: true, content: [{ type: "text", text: "Account is read-only; mcp:trade is required." }] }), true);
  assert.equal(isTradeScopeError({ isError: true, content: [{ type: "text", text: "read-only account" }] }), false);
  assert.equal(isTradeScopeError({ isError: false, content: [{ type: "text", text: "read-only mcp:trade" }] }), false);
});

import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { isUnauthorizedError } from "../src/scopes.ts";

test("isUnauthorizedError matches the SDK class even without a name", () => {
  assert.equal(isUnauthorizedError(new UnauthorizedError()), true);
  const named = new Error("x");
  named.name = "UnauthorizedError";
  assert.equal(isUnauthorizedError(named), true);
  assert.equal(isUnauthorizedError(new Error("other")), false);
  assert.equal(isUnauthorizedError("nope"), false);
});
