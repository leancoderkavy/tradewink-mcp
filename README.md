# @tradewink/mcp

Connect your AI assistant to [Tradewink](https://tradewink.com) research and paper trading for US stocks and ETFs via the [Model Context Protocol](https://modelcontextprotocol.io).

Ask for chart patterns or add a symbol to your watchlist. The bridge requests research and watchlist access by default. To place paper orders you confirm, add `--paper-trading` to the bridge arguments and approve the new sign-in.

> Public Tradewink plans are paper trading only. Tools return general research, not personalized investment advice. Trading involves substantial risk of loss.

## Quick Start

### 1. Configure Your Client

No API key needed — `@tradewink/mcp` uses OAuth 2.1. The first time you use a Tradewink tool, a browser window opens to authorize your [tradewink.com](https://tradewink.com) account; finish sign-in, then ask again. Tokens are cached in `~/.tradewink/mcp/` and refresh automatically.

#### Automatic Setup (Recommended)

Auto-detect and configure all your installed AI clients with one command:

```bash
npx @tradewink/mcp setup
```

This detects and configures: Claude Code, Claude Desktop, VS Code (Copilot), Cursor, Windsurf, and OpenAI Codex CLI.

#### Manual Setup

<details>
<summary>Claude Code</summary>

```bash
claude mcp add tradewink -- npx -y @tradewink/mcp
```
</details>

<details>
<summary>Claude Desktop</summary>

Add to your `claude_desktop_config.json`:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "tradewink": {
      "command": "npx",
      "args": ["-y", "@tradewink/mcp"]
    }
  }
}
```
</details>

<details>
<summary>VS Code (Copilot)</summary>

Add to your VS Code settings (`.vscode/settings.json` or global settings). No API key is needed; the first Tradewink tool you use opens the OAuth flow. Set `TRADEWINK_API_KEY` in `env` only for a headless machine that cannot open a browser.

```json
{
  "mcp": {
    "servers": {
      "tradewink": {
        "command": "npx",
        "args": ["-y", "@tradewink/mcp"]
      }
    }
  }
}
```
</details>

<details>
<summary>Cursor</summary>

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "tradewink": {
      "command": "npx",
      "args": ["-y", "@tradewink/mcp"]
    }
  }
}
```
</details>

<details>
<summary>OpenAI Codex CLI</summary>

```bash
codex mcp add tradewink -- npx -y @tradewink/mcp
```
</details>

<details>
<summary>Windsurf</summary>

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "tradewink": {
      "command": "npx",
      "args": ["-y", "@tradewink/mcp"]
    }
  }
}
```
</details>

<details>
<summary>Any MCP-Compatible Client</summary>

Any client that supports MCP stdio servers works:

```bash
npx @tradewink/mcp
```
</details>

### 2. Start Using It

Ask your AI assistant things like:

- "What's my paper account balance?"
- "Show me my open paper positions"
- "Show the chart patterns available for NVDA"
- "Add TSLA to my watchlist"
- "What are my active trading strategies?"
- "Show my paper trades from the past week"

## Cursor & Claude Desktop Skill

For **Cursor** and **Claude Desktop** users, we also publish a public [Tradewink MCP skill](https://github.com/leancoderkavy/tradewink-mcp-skill) that provides guided workflows, research templates, and paper-trading-first prompts. The included [paper-proving template](./PROVING_GROUND_TEMPLATE.md) gives an agent a conservative, confirmation-first workflow and guardrail checklist.

- **Latest stable release:** [v0.1.0](https://github.com/leancoderkavy/tradewink-mcp-skill/releases/tag/v0.1.0)
- **Recommended for:** research-first workflows, signal validation, paper trading practice

The skill is optional — `@tradewink/mcp` works standalone.

> **Paper-only draft workflow:** the template does not enable proving-ground mode or auto-confirm any order. Today, every order still requires explicit confirmation in your MCP client. Never use it to authorize live or sandbox-broker orders.

## Available Tools

The table lists every tool the server registers (`services/mcp_server/tools/`); `tests/mcp_server/test_fastmcp_import.py` fails when it drifts from the server.

| Category | Tools |
|----------|-------|
| **Account** | `get_account`, `get_positions`, `get_portfolio_live` |
| **Watchlist** | `get_watchlist`, `add_to_watchlist`, `remove_from_watchlist` |
| **Research** | `get_technical_analysis`, `get_chart_patterns` (beta, read-only), `backtest_reality_check` (your own returns, read-only) |
| **Market data, news and vendor-fed analysis (currently unavailable)** | `get_quote`, `batch_quote`, `get_historical`, `get_market_movers`, `get_screener_results`, `get_news`, `get_analyst_ratings`, `get_earnings`, `analyze_ticker`, `get_insights` |
| **Trading (paper accounts)** | `place_order`, `close_position`, `get_open_orders`, `cancel_order` |
| **Strategies & Agent** | `get_strategies`, `get_strategy`, `get_exit_strategies`, `get_sell_confidence`, `get_alerts`, `get_market_status`, `get_agent_workspace` |
| **Trade History** | `get_trades`, `get_trade_analytics`, `get_trade_executions`, `get_audit_log` |
| **AI Analysis** | `ask_ai` |
| **Preferences** | `get_preferences`, `list_preference_options`, `update_preference`, `reset_preference` |
| **Scheduling** | `schedule_analysis`, `list_scheduled_jobs`, `cancel_scheduled_job` |

The hosted server does not currently serve raw quotes, price history, market movers, screener results, news, analyst ratings or earnings data. `analyze_ticker` and `get_insights` are built from that data, so they are unavailable too. Those ten tools stay registered so existing clients keep working, but they return an "unavailable" status. Strategy, exit-plan, sell-confidence, portfolio and order-preview tools still answer; their quote fields are empty and the response carries `raw_prices_withheld: true`. Chart patterns are returned without key levels. Order tools are for paper accounts, and every order needs your confirmation.

## Configuration

API-key and OAuth clients default to read access. Pass `--paper-trading` for paper orders and preference updates or resets. OAuth clients also grant the requested scope at sign-in. `--read-only` or `TRADEWINK_MCP_READ_ONLY=true` overrides that flag. Use distinct `--session` names to retain separate read and paper credentials.

| Environment Variable | Required | Default | Description |
|---------------------|----------|---------|-------------|
| `TRADEWINK_API_KEY` | No | — | Skip the OAuth flow and use a manual API key (`tw_...`). Useful for headless CI. |
| `TRADEWINK_ENDPOINT` | No | `https://tradewink-mcp.fly.dev/mcp` | Custom MCP server endpoint (`https://mcp.tradewink.com/mcp` after Fly certs) |

You can also pass `--endpoint` as a CLI argument:

```bash
npx @tradewink/mcp --endpoint https://custom.example.com/mcp
```

## Auth

OAuth 2.1 is the default. The bridge starts right away and lists its tools before you sign in. The first time you use a tool, a browser window opens to `tradewink.com/mcp/authorize` and the tool replies with the same link plus "finish sign-in in your browser, then retry". Approve the request, then ask again. The bridge caches an access + refresh token pair and its client registration at `~/.tradewink/mcp/<host>.json`, so later launches neither sign in nor register again. Access tokens live for 1 hour and refresh automatically for 60 days. You can revoke access anytime from your [dashboard](https://tradewink.com/dashboard/api-keys).

Sign-in listens for the browser redirect on `127.0.0.1:33418`. If another window is already signing in, finish or close that sign-in, then retry.

Set `TRADEWINK_API_KEY=tw_...` to skip OAuth and use a manual key (e.g. for CI, sandboxes, or pinned long-lived access).

## How It Works

This package runs a local MCP server over stdio and proxies every tool/resource call to the remote Tradewink MCP server over HTTPS. OAuth tokens are minted per-device and scoped to your account.

```
Your LLM Client ←stdio→ @tradewink/mcp ←HTTPS (Bearer token)→ Tradewink MCP Server
```

## License

MIT

### Saved sign-in ownership

Setup assigns each host its own secure sign-in (`--session cursor`, `--session codex`,
and so on). Manual configurations should also supply a distinct session name for
each host; each host signs in once. Tokens and PKCE verifiers are never shared
between named sessions. Use distinct names for multiple independent windows too.

A kernel-owned loopback socket prevents two processes using the same session.
It releases automatically on exit or crash, including forced termination; restart
the bridge to reconnect. A conflicting local port fails closed. API-key bridges
have no saved OAuth state. Stop older bridge versions before upgrading.
