# Paper-prove your AI agent

Use this prompt to evaluate an MCP agent in Tradewink's paper workflow before you rely on its ideas. It is a conservative draft: it does **not** enable an automated proving-ground mode, auto-confirm orders, or change broker permissions.

## Guardrail template

Paste and adapt this into your MCP client before a paper session:

```text
Run a paper-only trading evaluation. Do not place, confirm, or modify any order
without asking me for explicit confirmation first. Never authorize live or sandbox-broker orders.

Before proposing a new paper order, check these limits and tell me if any is
unknown:
- Maximum position size: [__]% of paper equity
- Maximum new trades today: [__]
- Daily paper loss stop: [__]% of starting paper equity
- Do not enter after an intraday run-up greater than: [__]%
- Options: no contract more than [__]% out of the money
- Trading window: [start time] to [end time] [time zone]

For each proposed order, show ticker, side, quantity, estimated price, the
applicable limits, and why the trade is not a chase. If a limit would be
breached, do not prepare the order; explain the block instead. Use
schedule_analysis only for research or reminders, never as authorization to
trade. At the end of each session, use get_trades, get_trade_analytics, and
get_audit_log to show every paper trade, rejected proposal, and unresolved
limit.

This is a paper exercise, not investment advice. I remain responsible for every
decision and explicit confirmation.
```

## What this does today

- Keeps the existing confirmation-first behavior: every paper order needs your explicit confirmation in the MCP client.
- Uses existing research, scheduling, trade-history, analytics, and audit-log tools to make the evaluation reviewable.
- Does not create a report card, persist guardrails server-side, or auto-confirm an order. Those require a future explicit opt-in proving-ground feature.

Review paper results critically: simulator and paper/sandbox fills can differ from live execution, and a paper result does not predict future performance.
