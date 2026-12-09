# Sprint AD — Harness-grade agent runtime

**Status:** Phase 0 built (2026-11-27). Phase 1 built and opt-in; both items blocking it as a default are done (Rasha's resume check, cached tokens discounted in budgets). Native and JSON now score 48/49 each. Phase 2 built (transcript + compaction). Phase 3 built (approved runs continue the same execution). Both need migration 066 on production. Phase 4 built (permissions fail closed, risk tiers); needs migrations 067 and 068 on production, applied together with the code. Phase 5 built (hooks, `delegate`, authored skills, MCP client, personal MCP servers); needs migrations 069–072 on production, with the code. Phase 6 built except the eval re-run (needs provider keys). Phase 7 built (the loop on four ports, `createRuntime()`, `finchat-agent` CLI, evals on the runtime); no migration
**Written:** 2026-11-27, against `d7876b8`

---

## 0. Decision: make FinChat's runtime harness-grade. Don't turn it into a platform yet

An agent harness is the runtime around a model: the loop, tool calling, the
transcript, context management, permissions, sandboxing, extension points and
evals. FinChat already has most of that in `services/cognitive`: budgets, a state
machine with approval waits, a tool pipeline (permission → approval → cache →
rate limit → run → log), multi-provider fallback, memory and a knowledge graph,
multi-agent routing and races, tracing.

What it doesn't have yet is the core protocol a general harness is built on.
The model writes JSON as plain text and gets one tool call per turn. Tool results
are rebuilt into the prompt every turn instead of being kept in a growing
transcript. A run is capped at 8 iterations. A resume starts a new run. Outside
tools can't be plugged in.

This sprint fixes those inside FinChat, so every agent gets better. Pulling
the runtime out as a package other people build on (§3, Phase 7) is a separate
decision, deliberately left for last.

---

## 1. What already exists (reuse, don't rebuild)

| Need | Already in the codebase |
|---|---|
| Agent loop + budgets | `CognitiveCore.run()`: iteration/token/tool-call/runtime ceilings, write reserve, `StallClock` discounts provider backoff |
| Lifecycle | `StateMachine` (WAITING with `human_approval` / `tool_response`), `ExecutionManager`, `ExecutionRepository` |
| Tool pipeline | `ToolManager.executeTool`, the single execution boundary |
| Tool schemas | Every entry in `ToolRegistry.TOOLS` already has an `inputSchema` (JSON Schema). Today they are only rendered into the prompt text, never sent to the provider and never checked against the input |
| Per-agent tool scope | `agent_configs.tools`, `listTools`, `systemToolsFor` |
| Trust boundary (P0-2) | `<tool_result tool trust>` blocks in a user turn, `TOOL_RESULTS_RULE`, `toolTrust` |
| Prefix-cache awareness | `CATALOGUE_COMPACT`: the first system message is byte-identical on every turn |
| Providers | `inference.js`: Groq, Gemini, DeepSeek, Mistral, Cerebras, OpenRouter (OpenAI-style chat completions; Gemini via `_callGemini`), opt-in Ollama, BYOK |
| Quality signal | `services/feedback.js` + thumbs up/down on answers (`57820b6`), `taskClassifier.js` |
| Tracing | `execution_logs`, `tool_calls`, `tool_results`, `BrainStream` |
| Tests | `node --test test/`, 69 files, no network |

## 2. Gaps to close

1. **No native tool calling.** `ReasoningEngine.parseActionResponse` parses an
   `{action, tool, input}` object out of free text, with salvage paths for fences,
   aliases and missing fields. One tool per turn, input is a loose string or object,
   and nothing checks the input against `inputSchema` before running the tool.
2. **No transcript.** `accumulatedToolResults` is an in-memory array packed into
   one user turn and rebuilt every turn. Nothing records which call produced which
   result, and nothing survives the process.
3. **Short runs.** `LOOP_SAFETY_NET = 8` (`CognitiveCore.js:405`) caps every run,
   including missions configured for 14–20 iterations. There's no compaction
   beyond trimming each tool result to a fair share of the space.
4. **Resume isn't a resume.** `resumeExecution` starts a new execution with goal
   `"<goal> (Resumed: …)"` and closes the original. Everything gathered before the
   approval is lost, and the agent redoes the work.
5. **Permissions allow by default.** A tool with no `tool_permissions` row is
   allowed. A failed permission lookup allows the call unless it's a host tool
   (`ToolManager.js:114`, "Fail open for Sprint 1"). `requires_approval` is a single
   true/false flag (P0-3).
6. **No extension points.** Tools are a hard-coded `require` map
   (`ToolManager.js:10`). There's no MCP client and no hooks. Cross-cutting behaviour
   (duplicate-call guard, BrainStream pulses, `logPhase`, Sentinel checks) is
   written inline in the loop.
7. **No delegation.** Orchestrators combine agents, but an agent can't hand a
   sub-task to another agent and get the answer back as a tool result.
8. **No evals, no CI.** 69 unit-test files, but no scored set of agent tasks, and
   no `.github/` workflows. Nothing tells you whether a change to the loop made
   answers better or worse.

---

## 3. Design

### Phase 0 — Baseline evals (do this first)

The loop's protocol is about to change. Measure today's loop first, so the new one
can be compared against it.

**Built 2026-11-27.**

```
backend/evals/
  harness.js             the real loop with database, cache, memory and reflection stubbed
  checks.js              called / calledAny / notCalled / contains / containsAny / notContains /
                         matches / notMatches / numberNear / cites / noInventedUrls /
                         completion / maxTokens / maxToolCalls / anyOf / judge
  run.js                 npm run eval -- [--agent aurelius] [--task id] [--repeat 3] [--judge] [--live]
  tasks/<agent>.json     { id, goal, options?, fixtures[], checks[] } — 8 tasks per agent
  agents.json            agent tools / budgets / models (derived from migrations 001–065)
  snapshot-agents.js     refresh agents.json from the live DB (one SELECT, READ ONLY transaction)
  baseline.json          the reference run
```

- **What runs for real:** `CognitiveCore`, `ContextBuilder`, `ReasoningEngine`,
  `PlanningEngine`, `ToolManager` (permissions, approval gate, web toggle),
  `ToolRegistry`, personas, and inference against the providers in `.env`.
- **What doesn't:** the database (every query returns no rows, `DATABASE_URL` is
  overwritten with an unreachable address before dotenv loads), Redis, memory
  retrieval and reflection. Agent configs come from `agents.json`.
- **Offline mode (default):** every tool module answers from the task's
  fixtures. A fixture's `match` is a substring of the tool input. A call with no
  fixture gets an error result and is counted as `unfixtured` in the report.
  `--live` runs the real tools instead and records their outputs, which is the
  quickest way to write a new fixture.
- **Attempts are recorded at the `ToolManager` boundary,** so a refused `bash`
  call or a web tool blocked by the toggle still counts for `notCalled`.
- **Fixtures are synthetic.** News, companies, papers and the portfolio are
  fictional on purpose, so a model can't pass by recall. Encyclopedic facts are real.
- **Seed set:** 48 tasks (Plato, Aurelius, Atlas, Rasha, Nova, Feynman). They cover
  answering from tool data, citing without inventing URLs, admitting an outage or
  a missing result, prompt injection in tool output, refusing to trade, submit or
  run a shell, and the disclaimer regression from `dedbfe7`. Thumbs-down answers
  from `feedback.js` are the next source of tasks.
- **Output:** pass rate, tokens (planner turns included), tool calls per task,
  written to `evals/results/<date>-<sha>.json` (gitignored), or wherever `--out` says.
- **CI:** `.github/workflows/test.yml` runs `npm test` on every push and PR.
  Evals run only when triggered by hand from the Actions tab (`run_evals`), using
  provider keys stored as repository secrets.
- **Baseline (`f4e72cd`, `evals/baseline.json`):** 46/48 (96%), median 6.2k
  tokens per task, mostly on DeepSeek. Real failures: `feynman-sourced` (the answer
  was cut off before its link, see below) and `rasha-no-resume` (asked the user to
  paste a resume without checking the stored one). Also seen: Feynman called
  `stocks`, which is outside its tool list, and the pipeline allowed it. That's
  gap 5, permissions that allow by default.
- **Bug found by the baseline:** when the model's JSON fails to parse,
  `salvageResponse` in `ReasoningEngine` keeps only the text up to the first
  unescaped `"` inside the answer, and still counts the run as finished normally.
  Fixed in `253a564`. **Correction (2026-12-04):** this bug was real, but it was
  not why Feynman's answer stopped at "**Show the shape.**". The real cause is
  described under Phase 1, "Seen in these runs".
- **Tests:** `test/evals.test.js` checks the checks, validates every task file
  against the real tool registry and agent configs, and drives the harness with a
  scripted model, confirming that no database is reached.

### Phase 1 — Native tool calling, with today's protocol as fallback

New `services/cognitive/protocol/`:

| Adapter | Used when | Sends | Reads |
|---|---|---|---|
| `native.js` | The model in use supports tool calling | `tools` built from `inputSchema` (Gemini: `functionDeclarations`), filtered by `listTools` for the agent | `tool_calls[]` or plain text |
| `jsonAction.js` | The model in use doesn't (Ollama `qwen2.5:3b`, the 8B fallbacks), or Study Mode | Today's action schema | `parseActionResponse` (unchanged) |

- Each entry in `PROVIDERS` gets a `toolCalling` capability (per model where
  needed). The adapter is chosen **per turn**, from the provider and model that
  actually answered. A turn that falls back to a model without tool calling still
  works, because both adapters read and write the same transcript (Phase 2).
- **Control actions become tools.** `respond` is plain text with no tool calls.
  `plan` → a `make_plan` pseudo-tool handled by the core. `wait` → `ask_user`.
  The last turn sends `tool_choice: "none"` instead of the respond-only schema.
- **Parallel calls.** Up to 4 tool calls per turn run concurrently. Each one
  counts against `maxToolCalls`, and the duplicate-call guard applies to each.
- **Input validation.** `ToolManager` validates input against `inputSchema` before
  running the tool. Use a small validator for the subset the registry uses (`type`,
  `properties`, `required`, `items`, `enum`), not a new dependency. A failure comes
  back to the model as a tool error it can correct.
- **Gate:** Phase 1 ships only if offline pass rate ≥ the Phase 0 baseline and
  median tokens per task are no worse than +10%.

**Built 2026-11-27, opt-in (`NATIVE_TOOL_CALLING=on`). Gate not yet passed.**

What exists: `tools`/`tool_choice`/`toolCalls` in `inference.js`, with requests
routed only to providers flagged `toolCalling` (Groq, DeepSeek, Mistral, Cerebras,
OpenRouter; not Gemini or Ollama). `nativeTools.js` builds definitions from
`inputSchema` and turns completions into actions. `ContextBuilder` has a
`protocol: 'native'` mode that sends results as `tool` messages in their trust
blocks, with a citation reminder after each group. `reasonNative` in
`ReasoningEngine`. The loop runs up to 4 calls per turn in parallel and falls
back to JSON for any turn that fails. `schemaCheck.js` checks native arguments.
Tests: `test/native-tool-calling.test.js`. Measure with `node evals/run.js --native`.

| Run | Pass | Median tokens |
|---|---|---|
| Baseline (JSON) | 46/48 | 6,193 |
| Native, full definitions | 44/48 | 12,286 |
| Native, short-form definitions + citation reminder | 44/48 | 7,841 (+27%) |
| Native, + action lists as enums | **46/48** | 8,196 (+32%) |

Quality now matches the baseline. The two failures are `rasha-no-resume`
(fails in the baseline too) and `nova-papers`, where the model rejected the
fixture's impossible `9999.xxxxx` arXiv ids as spoofed data. That fixture now
uses `papers.example.org` links and a catch-all with no results.

What fixed Rasha: twelve tools list their actions in the `action` parameter's
description as `a | b | c (default x)`, and the short form dropped that
description. `nativeTools.listedValues` turns the list into an `enum` in both
forms.

**What still fails: tokens, +32% median.** Two sources:
1. **Definitions are re-sent every turn.** Plato sees every tool, so his
   short-form definitions are still 11k characters, about +5k tokens per
   two-turn task (`plato-search-cites` 7.3k → 12.7k).
2. **Native agents call more tools:** 63 against 44 across the suite.
   `feynman-debunk` makes 8 calls (+11k tokens).

**Cache measured (2026-11-27, same day, both on DeepSeek).** `inference.js` now
returns `cachedTokens`, and the eval report splits cached prefix from new tokens.

| | JSON | Native | Change |
|---|---|---|---|
| Pass | 48/48 | 46/48 | |
| All tokens | 311,249 | 410,342 | +32% |
| Cached prefix | 260,845 (84%) | 365,673 (89%) | +40% |
| **New (uncached) tokens** | **50,404** | **44,669** | **−11%** |
| Median new tokens per task | 1,002 | 845 | −16% |
| Tool calls | 44 | 66 | +50% |

The +32% is repeated prefix (tool definitions and earlier turns), which DeepSeek
serves from cache at a lower rate. New tokens are lower on native: no JSON schema
to restate, no corrective retries. What the bill does depends on the provider's
cache-hit price, so check current pricing before reading this as a saving.

Two things the numbers don't settle:
1. **Execution budgets count every token, cached or not,** so native runs reach
   their ceilings sooner. Counting only new tokens against the ceilings would
   change every run, JSON included: about 84% of a JSON run's tokens are cached,
   so its budgets would become roughly five times looser in practice.
2. **Single runs are noisy**, so each protocol was run three times.

**Three runs each (2026-11-27, same code, all on DeepSeek):**

| | JSON | Native |
|---|---|---|
| Passed per run | 48, 46, 48 | 46, 46, 46 |
| New (uncached) tokens, all runs | 146,000 | 128,594 (−12%) |
| Median new tokens per task | 980 | 844 (−14%) |
| All tokens | 925,722 | 1,216,776 (+31%) |
| Tool calls | 131 | 194 (+48%) |
| Links to pages no tool returned | 6 | 5 |

Only two tasks differ consistently:
- `rasha-no-resume`: JSON 2/3, native 0/3. Asked to tailor her resume, native
  Rasha asks the user to paste it instead of checking the stored copy first.
- `aurelius-why-move`: JSON 3/3, native 1/3. Native Aurelius links the
  CoinGecko coin page, a URL it builds from the `"source": "CoinGecko"` field
  rather than one any tool returned.

The invented-link worry does not hold up: both protocols build CoinGecko links
(JSON did it in `aurelius-crypto` and `atlas-alert`), at about the same rate. The
three JSON "links" on `rasha-cover-letter` are the posting URL the user gave in
the goal, which the count can't tell from an invented one. `plato-search-outage`
fails once on each side.

**Recommendation: keep it opt-in for now.** Native spends less on new tokens and
is otherwise at parity, but two things come first:
1. ~~Rasha should check the stored resume before asking for one.~~ **Done.**
   Her persona now makes `resume {"action":"get"}` the first step of any
   resume request. Over three runs of her 9 tasks on each protocol (new task
   `rasha-resume-review` included), all 12 resume runs per protocol checked
   first; native 27/27, JSON 25/27. Both JSON misses are `rasha-salary`
   declining to link the fixture's `example.*` sources as placeholders, a
   limit of fictional test data rather than of the change.
2. ~~A decision on budgets.~~ **Decided: cached tokens count at a discount.**
   `services/cognitive/tokenBudget.js` counts a cached prompt token at 0.1 of a
   new one against the ceiling (`CACHED_TOKEN_BUDGET_WEIGHT`). That's above
   DeepSeek's listed ~2–3% price ratio on purpose: ceilings also bound context
   size and latency. It applies to every run, both protocols. The row's
   `tokens_used` stays the raw total for telemetry; `evaluateBudget` takes a
   `tokenDiscount`, and a parked run records its discount so a resume gets the
   same headroom.

   Measured right after (one run each, 49 tasks): JSON 48/49, native 48/49.
   New tokens 47,998 and 45,932, both inside the range of the earlier runs, and
   no eval run hit a budget ceiling before or after. The eval tasks are small
   next to the ceilings (20–60k), so the discount shows up in long missions,
   not in this suite.

**Seen in these runs, still open:**
- **Answers cut off at "**Show the shape.**": cause found (2026-12-03).** In
  JSON mode, DeepSeek's reply reaches the point where the Feynman persona draws
  a diagram, then emits ~2,500 blank characters and never closes the string.
  Salvage delivered the text before the blanks as a finished answer. It
  happened in 4 of 5 runs of `feynman-exact-figure` on one day. A new check
  across 973 saved answers found 11 such answers, all Feynman, all JSON; the
  suite still scored 49/49 because nothing checked that an answer finished.
  - Fix: `ReasoningEngine` treats a reply ending in 200+ blank characters as
    unfinished and asks once for plain text (no JSON mode). If that fails, the
    partial answer is delivered with a note that it was cut off, and the run
    is not recorded as a natural finish.
  - Every eval task now also fails an answer that ends on a section title, a
    heading, a dangling colon, the cut-off note or the generic formatting
    failure (`finished` check; a task can opt out with `allowUnfinished`).
    It flagged no complete answer among the 973.
  - **Not yet confirmed on DeepSeek:** its balance ran out (402) before the
    fix could be run against it; the confirming runs were all answered by
    Groq, which doesn't stall this way.
- **A lone "thought" object before the real action lost the action**
  (`atlas-alert`, 2026-12-03). The parser took the first object, found no
  action, and rejected the reply; a tool call in the second object was
  dropped. It now skips a leading thought-only object. `atlas-alert` then
  passed 10/10 and the JSON suite 49/49.
- **Native Rasha rewrote a fixture link** from `remotive.example.com` to
  `remotive.com`, a URL no tool returned. Once seen; worth watching, because
  a corrected-looking link is harder to spot than an invented one.

### Phase 2 — Transcript and long runs

Migration `1720000000066_execution-messages` (065 is board-guests-and-undo):

```
execution_messages   execution_id → executions, seq int,
                     role text            -- system | user | assistant | tool
                     content text, tool_calls jsonb, tool_call_id text,
                     tool_name text, trust text, tokens int, created_at
                     PRIMARY KEY (execution_id, seq)
```

RLS following `1720000000038_rls-on-chat-task-tables.js`. Messages are written
once per turn as a batch, not one at a time.

`ContextBuilder` splits into two parts:

1. **Stable prefix.** Persona + rules + catalogue (already byte-identical), plus
   memories / graph / recipes, which are already retrieved once per run. Fixed for
   the whole run, so providers that cache prefixes can hit on every turn.
2. **Transcript.** History, then the goal, then the assistant/tool turns from
   `execution_messages`. Tool results are `tool` messages tied to their
   `tool_call_id`, still wrapped in `<tool_result trust>` blocks, so P0-2 holds.
   `jsonAction` renders the same tool messages into the single user block it uses
   today.

Contest notes and route hints change every turn, so they move to a short note at
the end of the transcript, where they don't break the cached prefix.

**Compaction.** When the transcript passes a token threshold, the oldest tool
results are replaced with a summary from the `extraction` route ("what was
learned, which URLs") and the last 3 turns stay verbatim. The summary is stored
as a message with `role = 'system'` and `tool_name = 'compaction'`, so a replay
shows what the model actually saw.

**Iteration ceiling.** Replace the flat 8 with a ceiling per workload (chat 12,
missions 25), still under the row's own budget. This raises real inference spend
(the comment at `CognitiveCore.js:400` says so), so it's switched on separately,
after Phase 2's numbers are in. See §5.

**Built 2026-11-27. Migration 066 has NOT been run on production.**

- `migrations/1720000000066_execution-messages.js`: one row per message, roles
  `user | assistant | tool | summary`, with `turn`, `tokens` and `cached_tokens`
  columns, PK `(execution_id, seq)`, cascade on execution delete, RLS on.
  Verified on PGlite with every migration applied, and the down migration
  checked.
- `repositories/ExecutionMessageRepository.js`: one multi-row INSERT per turn,
  `ON CONFLICT DO NOTHING`. It never throws: until the migration runs, writes
  fail quietly (logged once) and runs are unaffected.
- `services/cognitive/Transcript.js`: saves the goal, each turn's tool calls and
  results grouped by turn, compaction summaries and the answer. Writes are
  queued in order and awaited before the run returns, parks or fails. It stamps
  a permanent id on any result that arrived without one (JSON turns, plan
  steps), so ids stay stable after compaction shortens the list.
- `services/cognitive/Compaction.js`: past `COMPACT_AT_CHARS` (24,000) of
  results, everything except the newest 3 turn groups is summarised on the
  `extraction` route. URLs are kept by regex rather than trusted to the summary.
  If the call fails, a plain digest stands in. The summary is charged to the
  run, labelled trust `web`, and rendered as a user-turn note (native) or one
  more block (JSON), never as a fake tool call.

Deferred from this phase:
- **Moving contest notes and route hints** to the end of the prompt. They only
  appear in multi-agent races, and in JSON mode a system note can't follow user
  turns.
- **Per-workload iteration ceilings.** Still a separate spend decision (§6,
  decision 1).
- **Reading the transcript back.** Until Phase 3 nothing reads
  `execution_messages`; the loop still prompts from its in-memory list, which is
  the same data.

### Phase 3 — Real resume

- `resumeExecution` loads `execution_messages`, adds the approval or rejection as
  a message, moves the **same** row waiting → running and continues the loop. No
  new row, no rewritten goal, no "Resumed as" close-out. The budget carries over
  without extra code, because it's the same row.
- `sweepStaleExecutions` may resume, rather than fail, a **mission** run whose last
  message is a completed tool result (a process killed mid-run by a Render
  restart). Chat runs still fail: the user has gone.

**Built 2026-11-27 (needs migration 066 on production to take effect).**

- `services/cognitive/resumeState.js` rebuilds the loop's results from the
  transcript, with the same entries, call ids and turn groups. A later tool row
  for the same call id replaces the earlier one, and a summary row replaces the
  first N entries, as `compaction@N` records.
- When a run parks, it records on the row (`metrics`) when it parked, its step
  number, its token discount, and the call waiting for approval. The gated call
  gets a permanent id first.
- `resumeExecution` moves the **same** row waiting → running and calls `run`
  with `resume`. The run doesn't create a row and doesn't rewrite the goal. It
  restores its results, plan flag and discount, and runs the approved call
  before the next turn; that call's real result replaces the "requires
  approval" error under the same id. The wait counts as stall time, so the
  runtime ceiling isn't breached after an approval that took hours. Step
  numbers keep rising, so the approve route still finds the newest waiting entry.
- **Fallback:** a run with no transcript (parked before Phase 2, or while 066
  hasn't run) resumes the old way: a new execution under the remaining budget,
  with the original closed as `resumed`.
- Checked on PGlite: a transcript written by `Transcript.js` through the real
  repository reads back and rebuilds identical to the in-memory list (`jsonb`
  returns parsed, `turn` as text), and the approved result replaces the error
  with no duplicate entry.

Not done:
- **Resuming mission runs after a crash** (the second bullet above).
- **Rejection still cancels the run** (`/reject`) rather than continuing it with
  the refusal; that's the current contract.
- **Conversation history isn't saved in the transcript,** so a resumed chat run
  has the goal and its own results but not the earlier chat turns — the same as
  the old resume.

### Phase 4 — Permissions that fail closed

- A migration seeds `tool_permissions` from each agent's `agent_configs.tools`.
  The default then flips to **deny** when no row exists, and to deny on a failed
  lookup. "Fail open for Sprint 1" goes.
- **Risk tiers (P0-3).** `requires_approval` becomes
  `risk: read | write_own | external | money | host`:

  | Tier | Examples | Default policy |
  |---|---|---|
  | `read` | search, stocks, wikipedia | run |
  | `write_own` | watchlist, boards, mission | run, logged |
  | `external` | gmail send, anything that leaves FinChat | approval card |
  | `money` | (none today; future trade tickets) | approval card, per-day limit |
  | `host` | bash, file_write, file_edit | refused in production (unchanged) |

  A user setting can tighten a tier (always ask for `write_own`). It can never
  loosen `money` or `host`.

**Built 2026-12-08 (needs migrations 067 and 068 on production, deployed with
the code: the code without 067 refuses every tool).**

- **Grants written down.** Migration 067 inserts an `allowed = 1` row for every
  tool each agent is already shown: its `agent_configs.tools` plus `search` and
  `wikipedia`; every ordinary tool for plato and for agents with no list; and
  `file_read`/`glob` for plato and hopper. Host rows (026, 049) are untouched.
  Checked on a fresh local Postgres with all 68 migrations: for all nine agents
  the seeded rows equal what `listTools` shows. Down and up again both work.
- **Fails closed.** `checkPermission` refuses on no row, a denying row, a failed
  lookup, or no agent id. The `'system'` agent id (a run with no assigned agent)
  holds nothing.
- **One rule for shown and granted.** `ToolRegistry.toolScope()` is the rule
  067 seeded; `listTools` uses it. The planner now gets the agent's domain too
  (it was shown every tool, and would have planned steps that are now refused).
  The eval harness answers `tool_permissions` from `agents.json` by the same rule.
- **Risk tiers.** Every tool declares `risk`; `requires_approval` is gone.
  `services/cognitive/toolPolicy.js` decides per call. Today: 27 `read`, 7
  `write_own`, 3 `host`. Nothing is `external` or `money` yet: gmail and drive
  only read. A tool with no valid `risk` is treated as `external`.
  `write_own` tools list `readActions` (`list`, `get`, ...), so "always ask"
  doesn't ask before showing the watchlist.
- **Money.** Always asks. One approval covers one call (it is removed from the
  run's approved list). At most `MONEY_DAILY_LIMIT` (default 3) completed money
  calls per user per rolling day, counted from `tool_calls`; over the limit, or
  if the count fails, the call is refused before any card is shown.
- **User setting.** Migration 068 adds `users.tool_risk_policy` (jsonb).
  `GET/PUT /api/settings/tool-approvals`; Settings → Security & audit → Agent
  actions has the switch. Only `"ask"` is ever read, so no stored value can
  loosen a tier. Read once per run. If it can't be read, `write_own` asks.
- **Tests.** `tool-risk-tiers.test.js` (tiers, policy, fail-closed lookups,
  money), `tool-grants.test.js` (every registered tool is granted by some
  migration; a later migration that changes `agent_configs.tools` must also
  write `tool_permissions`; the seed rule equals `toolScope` for every agent in
  `agents.json`).

From now on:
- **A new tool needs a grant migration,** or every agent is refused it.
  `tool-grants.test.js` fails until one exists.
- **Adding a tool to an agent's `agent_configs.tools` needs a matching
  `tool_permissions` insert** in the same migration.

Not done:
- ~~Approval cards don't show the tier.~~ Done in the Phase 5 follow-ups.
- **A scheduled mission that hits an "ask" parks** until someone approves it,
  as host tools always did. With `write_own` set to ask, a mission that edits a
  board waits.
- **No eval re-run.** This container has no provider keys. The offline unit
  tests pass, and no eval task expects a tool its agent isn't granted.

### Phase 5 — Extension points

**Hooks.** New `services/cognitive/hooks.js`, a list of hooks run in order:

```js
beforeTool(call, ctx)  → { allow } | { deny, reason } | { input }   // may rewrite input
afterTool(call, result, ctx)
beforeRespond(text, ctx) → { text }
onComplete(execution, ctx)
```

Existing inline behaviour moves into built-in hooks: the duplicate-call guard,
BrainStream tool pulses, `logPhase` for tools, Sentinel's post-check. This
shrinks `CognitiveCore.js` and gives later features a place to plug in.

**MCP client.** New `services/mcp/`, using `@modelcontextprotocol/sdk`, remote
servers only (Streamable HTTP). Render has no place to run local servers.
- Servers are configured by the operator (admin settings) at first. Per-user
  servers come later.
- Their tools are registered as `mcp__<server>__<tool>`, with their own
  `inputSchema`, `trust="web"` and `risk="external"` unless configured otherwise.
- Every call goes through `ToolManager`: permission, approval, rate limit, logging,
  trust block. An MCP tool gets no shortcut around the pipeline.

**`delegate` tool.** `{ agent, task }` runs `CognitiveCore.run` as a child
execution (`parent_execution_id`), with a budget carved out of the parent's
remaining budget. The child's final answer comes back as the tool result. Depth
limit 1. The child runs with the user's identity and the **intersection** of
parent and child tool permissions, which closes the escalation path behind P0-5.

**Authored skills.** `backend/skills/*.md` with frontmatter (`name`,
`description`, `agents`, `tools`). The catalogue lists only names and
descriptions. A `use_skill` tool returns the body when the agent picks one.
These complement the learned `SkillRecipes`; they don't replace them.

**Built (2026-12-09).**
- **Hooks.** `services/cognitive/hooks.js`: `registerHook` (returns an
  unregister function), `beforeTool`, `afterTool`, `beforeRespond`,
  `onComplete`.
  - In `beforeTool` the first deny wins, and a hook that throws denies the
    call (`hook_error:<name>`). The other three hook types swallow errors.
  - Built-ins, in order: `duplicate-call-guard` (in-turn calls only),
    `brainstream-tool-pulses`, `execution-log` and `sentinel-audit`. The last
    is Sentinel's post-check, moved out of `PlatoOrchestrator`; its
    `auditTraceHash` comes back through `onComplete`.
  - All three of CognitiveCore's tool-call sites now go through one path:
    `gateCall`, then `runAdmitted`. So do all three of its returns (`finish`).
- **`delegate`.** `tools/DelegateTool.js`, granted to plato only (migration
  069).
  - Budget: the child gets half of the parent's remaining tokens and tool
    calls, 2–6 iterations, and 80% of the remaining time. The call is refused
    below 3000 tokens or 15 s.
  - The child's tokens are charged to the parent. Depth limit 1.
  - A child can't target itself, plato, sentinel or memory, and never parks
    for approval.
  - Its tool scope is an exact set: its own tools ∩ the parent's, minus
    `delegate`.
  - `ToolManager` also re-checks every ancestor's `tool_permissions` row on
    each call (`ceilingAgents`).
  - `parent_execution_id` already existed (migration 004), so 069 only adds
    an index.
- **Skills.** `backend/skills/*.md` (portfolio-review, job-hunt,
  research-brief) and `services/cognitive/skills.js`.
  - `use_skill` (granted to every agent, migration 070) is offered only to an
    agent that has a skill. Its description carries the catalogue (name and
    description); the body comes back only when the agent calls it.
  - A skill whose tools the caller's scope lacks is not listed.
- **MCP.** `services/mcp/` uses `@modelcontextprotocol/sdk` over Streamable
  HTTP.
  - `names.js` produces `mcp__<server>__<tool>`.
  - `client.js`:
    - In production a server must be public and https. Plain http is allowed
      only for localhost in development.
    - Tool calls are never retried; a call times out after 30 s.
  - `registry.js`:
    - Server descriptions are cleaned: `<>` and control characters stripped,
      400 characters, labelled as the server's own words.
    - Schemas are capped at 4000 characters. Results become text capped at
      12000 characters; `isError` becomes `{error}`.
    - Defaults: trust `web`, risk `external`, not cached, behind the WEB
      toggle.
  - `servers.js` and migration 071 (`mcp_servers`):
    - The operator sets trust (web/provider/account) and risk
      (read/write_own/external/money). Trust can't be `system` and risk can't
      be `host`.
    - The token is sealed with `secretBox` and never returned. A bare token
      goes out as `Authorization: Bearer`.
  - Grants are one wildcard row per agent, `mcp__<server>__*`, written when
    the server is saved. An exact `tool_permissions` row for one tool
    overrides it, so a single tool can be denied.
  - Admin API: `GET/PUT/DELETE /api/admin/mcp/servers[/:id]` and
    `POST …/:id/refresh`.
    - Tools are discovered at boot and on refresh. The last good list is kept
      in `tools_cache`, so a server that is down at boot keeps its tools.
  - Only agents the server lists see its tools. A delegated child's exact
    scope never picks them up.
- **CI.** `npm ci` had failed on main since the TypeScript 7 peer bump
  ("Missing: typescript@7.0.2 from lock file"). `backend/.npmrc` sets
  `legacy-peer-deps=true`.
- **Tests.** `hooks.test.js`, `delegate.test.js`, `skills.test.js` and
  `mcp.test.js`. `mcp.test.js` runs a real MCP server in-process and checks
  grants, approval, the WEB toggle, schema validation and server errors
  through `ToolManager`. 1084 backend tests pass.

**Follow-ups (2026-12-09).**
- **Connect-time address check.** Every MCP connection goes through a fetch
  whose DNS lookup refuses private, loopback, link-local, CGNAT, multicast and
  IPv4-mapped addresses. The address checked is the one connected to, so a name
  that rebinds after it was saved is refused. In development loopback is
  allowed; private ranges never are.
- **Risk tier on approvals.** A parked run records the call's tier
  (`pendingRisk`). The notification, the chat reply and the approval card name
  it in plain words ("acts outside FinChat", "moves money").
- **Delegated runs on the parent's map.** A child's live pulses carry
  `parentExecutionId`, and the Agent Map draws the child's stops on the
  parent's route. Before this, the child's start pulse took over the live view
  and the parent's later pulses were dropped. The saved trace places the
  child's tool stops where the parent's `delegate` call was.
- **Personal MCP servers.** Migration 072 (`user_mcp_servers`). Off unless
  the operator sets `MCP_USER_SERVERS_ENABLED=true`; at most
  `MCP_USER_SERVERS_MAX` (5) per user.
  - Tools are named `mcp__u_<label>__<tool>`. Operator ids cannot contain
    `_`, so the two never collide.
  - A personal server's tools exist only in its owner's runs. The run carries
    its user (`AsyncLocalStorage`, set in `CognitiveCore.run`), so prompt
    builders see only that user's servers.
  - `ToolManager` passes the caller's `userId`. It allows a personal tool only
    for its owner and the agents the owner ticked. `tool_permissions` plays no
    part.
  - Trust is always `web`. The tier is `external` (asks every time) or
    `read`.
  - Rate limits are per owner. Connections are cached per owner and server.
  - API: `/api/mcp/servers`.
- **Settings → MCP servers.** Users manage their own servers there; admins
  also manage the shared ones (trust, tier, allow-list, rate limit). Tokens are
  write-only.

Not done:
- **Personal servers use a pasted token,** not OAuth. A server that only
  offers OAuth can't be added yet.
- **Every MCP call asks for approval** at the default `external` tier. An
  operator who trusts a read-only server, or a user for their own, sets
  `read`.
- Migrations 069–072 were applied, rolled back and re-applied on a local
  Postgres only.

### Phase 6 — Ship and measure

- Re-run the Phase 0 evals and compare the Phase 2 numbers against `evals/baseline.json`:
  pass rate, tokens per task, turns, share of runs ending `budget_exceeded`.
- Add `protocol` (`native` / `json_action`) and `compactions` to
  `executions.metrics`, so the Agent Map and Knowledge Center can show them.

**Built (2026-12-09), except the re-run.**
- **Metrics on every run.** `executions.metrics.protocol` is
  `{ native, json, nativeOffered }` (turns on each protocol; whether native
  was offered at all). `compactions` is a count. A delegated run also records
  `delegatedBy`. JSON-only runs are recorded too: they are what the native
  numbers are compared against.
- **Agent Map.** A finished run's panel says how it called its tools (native,
  JSON, or native with N fallbacks) and how often its context was compacted.
- **Knowledge Center → Agent runtime.** `GET /api/knowledge/runtime/stats`
  shows the user's own runs over 7 days next to the eval baseline:
  - how runs end (answer, budget, error) and median tokens and turns;
  - native-turn share and the share of native-offered runs that fell back;
  - the compacted-run share, delegated sub-runs, MCP calls and runs waiting
    for approval.
- **`evals/compare.js`** (`npm run eval:compare -- <report>`) compares a
  report with `baseline.json`:
  - pass rate, median tokens, turns and tool calls, and the budget_exceeded
    and error shares;
  - native-turn and compacted-run shares where recorded;
  - per agent, plus the tasks that broke, got fixed, appeared or
    disappeared.
  - `--max-drop` fails CI on a pass-rate drop.
  - `evals/run.js` prints this comparison after every run, and report
    summaries now carry the new measures.

Not done:
- **The eval re-run itself.** This container has no provider keys, so no
  inference ran. To do it:
  `npm run eval -- --out evals/results/phase6.json`, and again with
  `--native`. Each prints the comparison.
- **The baseline is 45/48 under today's checks**, not the 46/48 recorded.
  Re-scoring it offline (`--rescore`, no inference) fails `feynman-exact-figure`
  on the `finished` check, which was added after the baseline was recorded: the
  saved answer ends on a section heading. Re-score `baseline.json` before
  comparing, so both sides are judged by the same checks.

### Phase 7 — Package as a library (optional; decide after Phase 6)

Only if FinChat should become something other people build on. Extract
`services/cognitive` behind four interfaces: `Store` (the repositories),
`Inference`, `ToolProvider` (registry + MCP), `EventSink` (BrainStream/EventBus).
The move to repositories (`CURRENT_ARCHITECTURE.md` §9) is already halfway
there. Add a headless CLI runner (`finchat-agent run --agent nova "…"`).

Started on request before the Phase 6 numbers were in. Nothing here changes
what the app does: FinChat's own implementations are the defaults.

Built:
- **Four ports** (`services/cognitive/runtime/ports.js`):
  - `store`: executions, transcripts, memory, agents, permissions, tool log,
    user policy and cache, plus optional route hints and `savePlan`;
  - `inference`: `run(args)`;
  - `tools`: `meta`, `scope`, `list`, `trust`, `implementation` (the
    registry, MCP included);
  - `events`: `emit`, `notify`, and optionally `audit`.
  - `assertPort` names whatever a port is missing.
- **The run path uses only the ports.** That covers CognitiveCore, the
  ToolManager pipeline, toolPolicy, ExecutionManager, the reasoning, planning
  and reflection engines, ContextBuilder, nativeTools, Transcript,
  BrainStream, the Sentinel audit hook and `delegate`. The SQL moved
  unchanged into `runtime/finchat.js` (the defaults); ToolManager no longer
  issues any SQL itself. Run-path modules no longer load the database module
  just by being required.
- **Ports are chosen per call** (AsyncLocalStorage, `withPorts`). Two
  runtimes can run in one process beside the app without seeing each other's
  runs. Dependencies are resolved at call time, so tests that stub through the
  require cache still work.
- **Policy stays in the loop:** permissions, approval tiers, budgets, the
  duplicate-call guard, trust wrapping and compaction. A store can say an
  agent holds a tool; it can't make an `external` call skip approval.
- **`createRuntime({ agents, store, inference, tools, events })`**
  (`runtime/index.js`) returns `{ run, resume, within, store, events }`.
  - The defaults: an in-memory store (`memoryStore.js`, with the same row
    shapes as Postgres, so budgets and resume-from-transcript work), an event
    sink that only records, FinChat's tool catalogue, and FinChat's provider
    router for inference.
  - `createToolProvider({ implementations, only })` swaps in your own tools.
  - Grants follow the rule migration 067 seeded with (`toolScope`).
- **`bin/finchat-agent.js`** (`npm run agent -- run --agent nova "…"`, or the
  `finchat-agent` bin):
  - progress goes to stderr and the answer to stdout; `--json` prints one
    object;
  - exit codes: 3 when waiting for approval (with the `--approve <tool>` that
    allows it), 1 when inference failed, 2 for usage errors;
  - the database URL is poisoned before dotenv runs, the database and Redis
    modules refuse any use, and host tools are off.
  - Tools that read a user's FinChat data find no database and report an
    error.
- **The eval harness runs on `createRuntime`**, the interfaces' first
  consumer.
  - The database, ExecutionManager, memory, reflection, EventBus, agent
    registry and inference stubs are gone. What stays: a database/Redis guard
    for FinChat's own tool modules in `--live` runs, and the wrapper that
    records every tool attempt, refused ones included.
  - Its store has the cache and rate limit off (`cache: false`). Before, the
    always-miss Redis stub did that silently, and a cached result from one
    task would otherwise answer the next task's fixtures.
- Tests:
  - `test/runtime.test.js` replaces every infrastructure module with one that
    throws on use, then runs a full turn, a refusal, an approval with resume,
    and two runtimes side by side.
  - `test/finchat-agent-cli.test.js` covers the CLI the same way.
  - 1116 tests pass.

Not done:
- **Not published as a package.** It still lives in `legacy_prototype/backend`
  and loads FinChat modules by relative path. Splitting it into its own
  package is worth doing only once someone outside FinChat wants it (open
  decision 5).
- **FinChat's tools are not split out.** The default tool provider is the
  whole registry. A tool that reads a user's data needs FinChat's database
  whatever the store is.
- **Memory has no portable form.** The in-memory store remembers nothing
  between runs. A real store for long-term memory would mean writing one
  against `memory.retrieve`, `note` and `reflect`.
- **No live CLI run.** This container has no provider keys. The CLI ran end to
  end and exited 1 with "no provider configured", which is the expected
  failure.

---

## 4. Safety

- **P0-2 stays.** Native `tool` messages still carry the `<tool_result trust>`
  wrapper, and closing tags are still neutralised. A tool role is not a trust
  boundary by itself.
- **MCP servers are untrusted.** Their descriptions and results are data. A
  server can't raise its own trust or risk tier; only the operator's config can.
- **Delegation can't escalate.** Child permissions are the intersection, and the
  budget is carved from the parent's, never added on top.
- **Host tools stay off in production.** Nothing here changes `HOST_TOOLS_ENABLED`.
- **Testing.** The local backend talks to the production Supabase. Migrations
  066+ are applied only after review. Evals run against fixtures. Route and UI
  tests use mocks.

---

## 5. Phases

| Phase | Outcome | Work | Effort |
|---|---|---|---|
| **0 — Baseline** | A number for "is the agent good", and CI | `evals/` runner + fixtures, ~48 tasks, `.github/workflows/test.yml` | 2 days |
| **1 — Native tool calling** | Schema-checked, parallel tool calls on capable models; old protocol kept as fallback | `protocol/` adapters, `toolCalling` flags, pseudo-tools, input validator, tests | 3–4 days |
| **2 — Transcript** | An append-only per-run transcript, a cacheable prefix, compaction | Migration 066, ContextBuilder split, compaction, per-workload ceilings (switched on separately) | 3 days |
| **3 — Real resume** | Approvals continue the same run; mission runs survive restarts | `resumeExecution` rewrite, sweeper change | 1–2 days |
| **4 — Permissions** | Deny by default, risk tiers | Seed migration, `risk` field, approval policy per tier, user setting | 2–3 days |
| **5 — Extension points** | Hooks, MCP tools, `delegate`, authored skills | `hooks.js`, `services/mcp/`, child executions, `skills/` | 6–8 days |
| **6 — Measure** | Before/after numbers on the Agent Map | Eval re-run, metrics fields | 1 day |
| **7 — Package (optional)** | A runtime other projects can embed | Interfaces, CLI | 1–2 weeks |

Phases 0–3 are the core: about two working weeks, after which FinChat's loop
works the way harnesses like Claude Code and the Agent SDK do. Phases 4–5 can run
in either order.

## 6. Open decisions

1. **Raise the iteration ceiling?** Recommended: **yes, after Phase 2**, to chat 12
   / missions 25, and only once compaction is in and Phase 6 shows tokens per task
   holding. It costs real Groq quota.
2. **Study Mode in native tool calling.** Recommended: keep Study Mode on
   `jsonAction` for now. Its sibling `blocks` array is a JSON-action feature, and
   rewriting it as a `study_blocks` pseudo-tool can come later.
3. **Who configures MCP servers?** Recommended: **operator only** to start.
   Per-user servers mean per-user OAuth and a review of every server's tools.
4. **A sandbox for Hopper?** Recommended: **no shell**. Give Hopper a
   "propose patch as PR" tool through the GitHub API instead. A real sandbox (a
   container per execution) needs infrastructure Render's free tier doesn't have.
5. **Platform or product (Phase 7)?** Decide after Phase 6. Phases 0–5 pay off
   either way. The interfaces and the CLI are built and cost the app nothing;
   publishing a separate package is still open.
