# MCP tool catalogue

Mirror of Tab 3 §5 "MCP tool catalogue". `club-openapi` appends a row when a path gets an agent scope. T2 tools never move money: they create a pending intent a human approves with a passkey.

| Tool | Tier | Scope | Returns / effect | Operation |
|---|---|---|---|---|
| `get_balances` | T0 | `balances:read` | Purses per member the grant covers | — |
| `list_transactions` | T0 | `transactions:read` | One purse, last 90 days, newest first, at most 100 (25 by default), filters by kind and direction; `complete` is false when older or further matching rows inside the 90 days were left out; merchant text, and an `mcc` or `country` not in its own shape, in an `untrusted` field | — |
| `spending_summary` | T0 | `transactions:read` | Money out over 90 days (no reversed rows) by category and ISO week (ISO weeks in UTC); card spend counts at the amount charged once cleared, and at the amount held while still on hold, and a correction that takes money out of the purse counts under `reversal`; one entry per purse in ₪ or $, one purse or all; at most 2,000 rows a purse, with `complete` and `from` | — |
| `get_card_status` | T0 | `card:status:read` | Status, controls (no card data) | — |
| `get_esim_usage` | T0 | `esim:read` | Per fulfilled eSIM (newest 20): the ICCID's last four digits, data used, left and total, expiry and when the usage was read; `usage: 'not_read_yet'` and no numbers until then | — |
| `freeze_card` / `unfreeze_card` | T1 | `card:freeze` | Immediate; unfreeze requires in-app confirmation | — |
| `propose_limit_change` | T1 | `limits:propose` | Creates a pending intent | — |
| `propose_p2p` | T2 | `p2p:propose` | Creates a pending intent; human approves with a passkey | — |
| `propose_load` | T2 | `load:propose` | Creates a pending intent for the funder | — |
