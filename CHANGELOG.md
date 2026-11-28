# Changelog

## 0.3.2 (unreleased, HOLD-PUBLISH)

- Request `mcp:read mcp:trade` rather than the legacy `mcp` scope (KAV-750), including an explicit authorize-URL scope rewrite.
- Detect stale legacy/read-only cached sessions and re-consent once; use `--read-only` for read-only access without re-consent.
- Fix the interactive sign-in flow being unreachable with MCP SDK 1.32: `UnauthorizedError` has no `name`, so the bridge now matches the class (`instanceof`). Without this, first sign-in and re-consent failed with `Unauthorized`.
- Add a runtime hint when a tool call is denied because `mcp:trade` is missing.
- Includes the unpublished 0.3.1 changes (`mcpName`, Alpaca positioning) plus KAV-245 (OAuth state check) and KAV-241 (SDK/audit bump), already on main.
- **Upgrade:** reinstall/re-authenticate once with `npx @tradewink/mcp@latest`; the browser opens once to grant the new scope.

## 0.3.1 (unreleased, HOLD-PUBLISH)

- Add `mcpName: io.github.leancoderkavy/tradewink` so the Official MCP Registry can verify the npm package (KAV-91).
- Document the recommended Tradewink signals + official Alpaca MCP execution workflow, with paper trading enabled by default and a risk disclaimer.
- Update package metadata to highlight agent signals, Alpaca pairing, and paper trading.

## 0.3.0 — 2026-05-12

- Bridge `tradewink-mcp-bridge` and stdio server now report `version: "0.3.0"`.
- `TRADEWINK_ENDPOINT` env var continues to override `DEFAULT_ENDPOINT` (`https://tradewink-mcp.fly.dev/mcp`); `--endpoint <url>` CLI flag also supported. Set this for self-hosted backends or while the production endpoint is being restored.
- Compliance copy on https://tradewink.com/mcp updated to comply with FINRA Rule 2210 / SEC Marketing Rule 206(4)-1: prominent risk disclosure in hero, "informational only — not a recommendation" on multi-agent capability, AI-misinterpretation warning on order-placement capability, broker-capability variance note, comparison-table data-as-of footnote, dedicated FAQs for liability / PDT / crypto-CFTC / discretion.

## 0.2.0 — 2026-04

- OAuth 2.1 + PKCE flow (replaces API-key-only mode).
- Token cache at `~/.tradewink/mcp/<host>.json`, mode 0600.
- Auto-refresh via SDK auth provider.

## 0.1.x — 2026-03/04

- Initial stdio bridge.
- API-key auth via `TRADEWINK_API_KEY`.
