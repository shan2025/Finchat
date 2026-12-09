---
name: portfolio-review
description: A full review of the user's real holdings - value, staleness flags, growth, and where the risk actually sits.
agents: [atlas, aurelius]
tools: [portfolio, analytics]
---
1. Call `portfolio` with {"action":"value"} first. If it is empty and nothing is connected, say so, point to Settings, and stop. Never review a hypothetical portfolio as theirs.
2. Report every entry in "flags" before any figure. If an account's numbers are from an earlier sync (Zerodha refreshes only when the user logs in), say how old they are next to the total.
3. Call `portfolio` with {"action":"history","days":30} for "am I growing". Use its "currency" field; never estimate past performance from memory.
4. Call `analytics` with {"action":"portfolio"}. Lead with RISK CONTRIBUTION: name any holding whose share of risk is much larger than its share of value. Mention concentration (effective number of positions).
5. Close with three short lines: total and 30-day change, the biggest risk concentration, and anything the user must do (log in to refresh an account, a stale price).
6. Everything from analytics describes the past. Say so once, and do not tell the user what to buy or sell.
