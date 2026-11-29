# Changelog

## 0.3.3 — 2026-11-28

Research and watchlist access is the default. Pass `--paper-trading` and sign in again to request confirmed paper orders.

## 0.3.2 — 2026-10-27

- Security (KAV-286): `engines.node` is `^22.23.4 || ^24.22.1 || >=26.12.1` so local installs refuse EOL Node 18/20 and unpatched 22/24/26 floors from the Oct 21 2026 Node security release. `bin/cli.cjs` and `bin/setup.cjs` warn on older runtimes without exiting.
- Security (KAV-245): the loopback sign-in callback only accepts the exact OAuth `state` of the sign-in it opened. A callback with a missing or different `state` gets a 400 "Sign-in link expired" page, no token exchange runs, and the pending sign-in stays open. A bridge test covers wrong and missing `state`.
- Security (KAV-241): lockfile bumps zod 4.6.7, body-parser 2.4.0, fast-uri 3.1.9, ip-address 10.7.5, qs 6.17.0 (`npm audit` clean).
- 0.3.1 was never published to npm; 0.3.2 ships everything listed under 0.3.1 as well.

- Fix sign-in. The bridge exited with "Failed to connect … Unauthorized" right after registering an OAuth client, before it printed or opened the authorize link: the SDK's `UnauthorizedError` does not set `name`, so the `err.name` check never matched. No bridge user could finish sign-in, and every launch in a fresh environment registered another client.
- Start the stdio server immediately. `tools/list` comes from the remote when a saved session or `TRADEWINK_API_KEY` works, otherwise from the last list the remote returned, otherwise from a bundled copy of the server's tool list (`src/bundled-tools.json`, kept in step by `tests/mcp_server/test_fastmcp_import.py`). Starting and listing tools makes no network call without a session, so registry scans no longer register clients.
- Sign-in starts on the first tool call that needs an account. The call returns a tool error with the authorize link and "Finish sign-in in your browser, then retry"; later calls reuse that sign-in instead of starting another. Once it completes the bridge connects and sends `notifications/tools/list_changed`.
- The client registration and tokens stay in `~/.tradewink/mcp/<host>.json` and are reused across launches. Nothing is written until sign-in starts. The callback checks `state`, a missing browser opener no longer crashes the bridge, and the bridge exits when the host closes stdin, closing any open sign-in listener.
- Always declare the tools and resources capabilities. The bridge used to crash with "Server does not support resources" when the remote returned no resources.
- Add `mcpName` (`io.github.leancoderkavy/tradewink-mcp`) to `package.json` and a `server.json` for the MCP registry. It lists this npm package (stdio) and the hosted Streamable HTTP endpoint, which signs clients in with OAuth, so the remote declares no required header. A test keeps `server.json` and `package.json` in step. Neither file publishes anything; registry submission needs a separate approval.

## 0.3.1 — 2026-10-22

- Add a `mcp` bin alias. With two bins and none named after the package, `npx -y @tradewink/mcp` exited with "could not determine executable to run" on 0.3.0. From 0.3.1 `npx -y @tradewink/mcp` runs the bridge; until 0.3.1 is on npm, docs keep using `npx -y -p @tradewink/mcp tradewink-mcp`.
- Bridge `tradewink-mcp-bridge` and stdio server now report `version: "0.3.1"`.
- Paper-only copy. The README and package description describe research and paper trading for US stocks and ETFs, drop the "autonomous trading platform" wording and the `crypto` keyword, and add a short paper-only and risk note.
- The README no longer advertises quotes, price history or market movers. While the server's `[public] raw_market_data_enabled` flag is off (the default since #2430), the hosted server returns an "unavailable" status from `get_quote`, `batch_quote`, `get_historical`, `get_market_movers` and `get_screener_results`; the tool table still lists them, under their own row, so it matches the server.
- README tool table now lists every registered tool (`get_alerts`, `get_market_status`, `get_agent_workspace` were missing) and is checked against the server in CI.
- VS Code snippet no longer pastes an API key: OAuth is the default, `TRADEWINK_API_KEY` is for headless machines only.
- Tagline says "place paper orders you confirm" — public plans are paper trading only.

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
