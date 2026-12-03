# forgeflow-memory

Persistence, retrieval, and audit layer for the ForgeFlow simulation system. Every simulation event — machine failures, routing adjustments, agent decisions, coalition handoffs — is stored here as a vector embedding and queried via semantic search. Claude or Ollama synthesises retrieved events into actionable recommendations.

The `scenario-audit` module (implemented here) builds on this layer; the planned `genetic-inheritance` module will use it as its fitness signal source.

> **Note:** forgeflow-memory currently works on exported ForgeFlow-sim runs (JSON archives). Live integration — agents reading memory during a running simulation — is the next step.

---

## Status

| Module | Status |
|---|---|
| Memory layer (store, ingest, retrieval, API) | ✅ Complete |
| Scenario audit (events, audit, recommend) | ✅ Complete |
| Recommendation cache | ✅ Complete |
| Export from ForgeFlow-sim (archived runs) | ✅ Complete |
| Live integration with running ForgeFlow-sim | 🔜 Next |
| Genetic inheritance | 🗓️ Planned |

---

## Stack

- **Database:** PostgreSQL + pgvector (HNSW index + B-tree indexes on `scenario_id`, `event_type`)
- **Language:** TypeScript (ESM), strict mode
- **Validation:** Zod — all request bodies parsed and typed at the boundary
- **Embeddings:** Voyage AI `voyage-code-2` or OpenAI `text-embedding-3-small` (auto-detected from env)
- **Synthesis / Audit:** Claude Haiku (Anthropic) or Ollama (local, free) — switchable via env var
- **API:** Hono + `@hono/node-server`
- **Rate limiting:** In-memory per-IP (10 req/hour) + global daily cap (200 req/day) on LLM endpoints
- **Demo UI:** React (CDN, no build step) served at `GET /` — query, scenario summary, and recommend tabs

---

## Project Structure

```
forgeflow-memory/
├── src/
│   ├── types.ts                        # Shared domain types (ReasoningEvent, MemoryQuery, MemoryResult)
│   ├── api/
│   │   ├── errors.ts                   # Error hierarchy: ValidationError (400), UpstreamError (503), AppError (500)
│   │   ├── server.ts                   # Hono app, mounts all routes, central onError handler
│   │   └── routes/
│   │       ├── ingest.ts               # POST /ingest  — Zod-validated
│   │       ├── query.ts                # POST /query   — Zod-validated
│   │       ├── runs.ts                 # POST /runs    — benchmark rows (R14 §4.5)
│   │       └── audit.ts                # /events, /audit, /recommend, GET /scenarios/:id/summary
│   ├── prompts/
│   │   ├── synthesize.ts               # SYSTEM_PROMPT + buildUserMessage()
│   │   ├── audit.ts                    # buildAuditPrompt()
│   │   └── judge.ts                    # JUDGE_PROMPT + buildJudgePrompt()
│   ├── lib/
│   │   └── retry.ts                    # withRetry — exponential backoff + per-attempt timeout
│   ├── store/
│   │   ├── schema.sql                  # pgvector table + HNSW + B-tree indexes + recommendations cache
│   │   ├── client.ts                   # postgres.js singleton + wrapDbError (DB errors → 503)
│   │   ├── upsert.ts                   # single + batch insert
│   │   └── recommendationCache.ts      # get/set/invalidate recommendation cache
│   ├── ingest/
│   │   ├── chunker.ts                  # format event → embeddable text
│   │   ├── embedder.ts                 # Voyage AI / OpenAI embedding wrapper (retried)
│   │   └── pipeline.ts                 # chunk → embed → upsert orchestration
│   ├── agent/
│   │   ├── recommendAgent.ts           # agentic /recommend: tool loop, citation check, abstention
│   │   ├── tools.ts                    # search_events, query_runs (validated inputs, pinned scenario)
│   │   └── citations.ts                # [event:<id>] / [run:<id>] parsing and checking
│   ├── mcp/
│   │   ├── server.ts                   # MCP server at /mcp (Streamable HTTP, stateless)
│   │   └── tools.ts                    # search_events, recommend, compare_modes, scenario_summary, query_runs
│   ├── retrieval/
│   │   ├── query.ts                    # structured or vector search (+ synthesis for /query)
│   │   └── synthesize.ts               # Anthropic or Ollama synthesis over retrieved events (retried)
│   └── audit/
│       ├── scenarioId.ts               # deterministic scenario ID from config hash
│       ├── events.ts                   # MachineFailureEvent, RoutingAdjustmentEvent, RecoveryOutcomeEvent
│       ├── audit.ts                    # Claude audit: did agent follow its mode? (0-1 score, retried)
│       └── recommend.ts                # failure recommendations (agentic or synthesis) + mode comparison (cached)
├── public/
│   └── index.html                      # React demo UI (served at GET /)
├── scripts/
│   ├── export.ts                       # dump DB back to archive JSON (npm run export)
│   ├── import-sim-export.ts            # import a forgeflow-sim eval export (npm run import:sim)
│   ├── explore-retrieval.ts            # inspect retrieved chunks + cosine distances (npm run explore)
│   └── deploy-seed.ts                  # idempotent seed for Railway deploys (npm run deploy:seed)
├── docs/
│   └── adr/                            # Architecture Decision Records (MADR format)
│       ├── 001-pgvector-over-dedicated-vector-db.md
│       ├── 002-llm-as-judge-for-faithfulness.md
│       ├── 003-golden-fixtures-over-sampled-data.md
│       └── 004-graceful-skip-vs-hard-fail-in-tests.md
├── data/
│   └── sample-archive.json             # 14 sample events across 3 scenarios for seeding
├── tests/
│   ├── seed.ts                         # ingest sample data + run 3 validation queries
│   └── evals/
│       ├── fixtures/golden-set.json    # golden query set for RAG recall + faithfulness eval
│       ├── judge.ts                    # LLM-as-judge faithfulness evaluator
│       └── memory.eval.ts              # end-to-end eval suite (requires DB + API keys)
├── Dockerfile
├── railway.toml
├── DEPLOY.md                           # Step-by-step Railway deployment guide
├── ARCHITECTURE.md                     # System overview + data flow diagram
├── .env.example
├── package.json
└── tsconfig.json
```

---

## Setup

### 1. Start pgvector

```bash
docker run -d \
  --name forgeflow-memory \
  -e POSTGRES_PASSWORD=password \
  -e POSTGRES_DB=forgeflow \
  -p 5432:5432 \
  pgvector/pgvector:pg16
```

### 2. Configure environment

```bash
cp .env.example .env
# Fill in DATABASE_URL, VOYAGE_API_KEY or OPENAI_API_KEY, and ANTHROPIC_API_KEY
```

### 3. Apply schema

```bash
npm run db:migrate
```

### 4. Install and run

```bash
npm install
npm run dev       # starts on http://localhost:3001
```

### 5. Validate

```bash
npm run seed      # ingests 14 events, runs 3 test queries
```

---

## Environment Variables

```bash
# Database
DATABASE_URL=postgres://postgres:password@localhost:5432/forgeflow

# Embedding provider — pick one (Voyage preferred)
VOYAGE_API_KEY=
OPENAI_API_KEY=

# Synthesis provider: 'anthropic' (default) or 'ollama' (free, local)
SYNTHESIS_PROVIDER=anthropic
ANTHROPIC_API_KEY=
# Model for the agentic /recommend (tool use); default claude-haiku-5-5
RECOMMEND_MODEL=

# MCP server at /mcp: its own token (min 16 chars, not ADMIN_TOKEN); unset = /mcp disabled
MCP_TOKEN=
# LLM calls MCP tools may make per day (default 100)
MCP_LLM_DAILY_LIMIT=

# Ollama settings (only needed if SYNTHESIS_PROVIDER=ollama)
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2
```

### Using Ollama (free, local synthesis)

```bash
brew install ollama
ollama pull llama3.2
ollama serve
```

Then set `SYNTHESIS_PROVIDER=ollama` in `.env` and restart. No API key needed. The audit endpoint (`POST /audit`) still uses Anthropic for reliable JSON output.

---

## API Reference

All request bodies are validated by Zod at the route boundary. Validation failures return a structured 400 with field-level errors. Infrastructure failures (DB unavailable, upstream API unreachable) return 503.

### Memory Layer

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/ingest` | Ingest an array of `ReasoningEvent[]` — clears recommendation cache |
| `POST` | `/query` | Retrieval (structured or vector) + synthesis |
| `POST` | `/runs` | Benchmark rows, one per run (admin) |
| `GET` | `/runs` | Benchmark aggregates + runs, fixed filters (public, read-only) |
| `GET` | `/health` | Health check |

**POST /ingest**
```json
{ "archive": [ReasoningEvent, ...] }
→ { "ingested": 14, "skipped": 0, "embedded": 9, "cached": 3 }
```
Events already stored are skipped before embedding. Each distinct embedding text is embedded once per
model (`embedding_cache`) and requests carry 64 texts each, so `embedded` / `cached` count distinct texts.

**POST /query**
```json
{
  "context": "string",
  "topK": 5,
  "scenarioId?": "...",
  "nodeId?": "...",
  "eventTypeFilter?": ["machine_failure"],
  "strategy?": "structured | vector",
  "debug?": false
}
→ { "events": [...], "summary": "synthesis", "strategy": "structured", "_debugContext?": "..." }
```
`strategy` defaults to `structured` when a `scenarioId` is given and to `vector` otherwise; `structured`
without a `scenarioId` is a 400. `structured` filters by the scenario and by what the question names
(machines, operations, the kind of event), orders by the asked cycle / duration, then by vector distance
(`src/retrieval/strategies.ts`; recall@5 0.86 vs 0.33 for plain vector, `docs/retrieval-findings.md`).
`nodeId` and `eventTypeFilter`, when given, replace the hints read from the question. `vector` is plain
pgvector cosine distance with the same optional filters. `GET /scenarios/:id/summary` takes `?strategy=` too.

**POST /runs** (admin) — one benchmark row per run, as forgeflow-sim's `replayToRows` / eval export
writes it (roadmap R14 §4.5; contract fixture `tests/fixtures/sim-run-row.json`). Stored in the `runs`
table with one plain column per field, so a comparison is a `GROUP BY provider, model`. The whole batch is
validated before anything is stored; a `run_id` already stored is replaced (eval ids are deterministic).
Honesty columns are required: `llm_decision_share`, `llm_priced_bid_share`, `fallbacks`, `rate_limited`
(`truncated` is optional; null = not recorded separately). A `heuristic` row with LLM calls or a model is rejected.
```json
{ "runs": [RunRow, ...] }          // 1–1000 rows
→ { "inserted": 539, "updated": 1 }
```

**GET /runs** (public, read-only) — what the benchmark page and the MCP tool `query_runs` read. Fixed
filters, fixed aggregates, no free SQL (`src/audit/runsQuery.ts`); an unknown parameter is a 400.
```
GET /runs?scenario=<id>&provider=claude&model=claude-haiku-5-5&source=eval&seedMin=0&seedMax=4
         &breakdownRate=0.03|none&flags=default|KEY=value,KEY=value&faults=none|only|any&limit=0..200
→ { "filters": {...}, "total": 24,
    "groups": [ { "scenario_id", "scenario_name", "provider", "model", "n", "seeds", "units_mean",
                  "plan_done_cycle_mean", "plan_done_share", "plan_delivered_mean", "plan_units",
                  "plan_recorded", "units_by_product_mean", "cost_usd", "cost_per_unit", "llm_calls",
                  "llm_decision_share_mean", "llm_priced_bid_share_mean", "fallback_rate",
                  "truncated_rate", "truncated_recorded" }, ... ],
    "conditions": [ { "breakdown_rate", "flags", "n", "seeds", "providers" }, ... ],
    "runs": [ { "run_id", "provider", "model", "seed", "flags", "units", "plan_done_cycle", "units_by_product",
                "plan_units", "plan_delivered", "plan_beyond", "cost_usd", "replay_url", ... }, ... ] }
```
One group per (scenario, provider, model), heuristic first. `faults` defaults to `none`: fault-injected
runs answer a different question than benchmark runs. `model=none` selects rows without a model.
`plan_done_cycle_mean` covers runs that finished the plan (`plan_done_share` of them); `cost_per_unit`
is total cost ÷ total units; `fallback_rate` and `truncated_rate` are per LLM call (null without calls;
truncation only over rows that recorded it). Plan fulfilment: `plan_units` is the plan size,
`plan_delivered` the units that counted toward it (capped per product), `plan_beyond` the units past it, and
`units_by_product` the per-product count; the group means (`plan_delivered_mean`, `units_by_product_mean`)
cover only the `plan_recorded` rows that carry them (rows imported before these columns are null / `{}` —
re-export and import with `--replace` to fill them). `runs` lists the newest `limit` rows (default 50, 0 = none).

Groups mix conditions: an eval export holds several breakdown rates and flag arms (defaults plus ablations
such as `FORGEFLOW_RESCUE_STALLED=false`) per seed. `conditions` lists the distinct (breakdown rate, flag
arm) pairs among the matching runs, with their providers; filter on one (`breakdownRate`, `flags`) to compare
like with like. `flags=default` means no `FORGEFLOW_*` flag was set; `flags=K=V,K=V` matches exactly that set
(values compared as text). `breakdownRate=none` selects runs without a recorded rate.

`debug: true` includes `_debugContext` — the raw formatted string passed to the LLM. Used by the eval pipeline for faithfulness checks.

### Scenario Audit

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/scenarios` | **Removed (410 Gone).** The `scenarioId` is computed by forgeflow-sim (`src/lib/scenario/scenarioId.ts`, 16 hex characters) and sent as given; legacy `scenario_…` ids are still accepted |
| `POST` | `/events` | Ingest a typed audit event (failure, adjustment, recovery) |
| `POST` | `/audit` | Evaluate mode consistency, returns 0–1 score |
| `POST` | `/recommend` | Agentic recommendation with checked citations — cached by (scenarioId, machineId, failureType, mode) |
| `GET` | `/scenarios/:id/machines` | Machines with recorded breakdowns, most first (public, read-only; the Recommend tab's list) |
| `GET` | `/scenarios/:id/summary` | All events + mode comparison for a scenario (`?strategy=structured\|vector`, default structured) |

**POST /events** — `eventType` is required and drives the discriminated union validation:
```json
{
  "scenarioId": "scenario_abc",
  "nodeId": "machine-M1",
  "cycle": 10,
  "eventType": "machine_failure",
  "mode": "ai",
  "content": "M1 failed at cycle 10.",
  "metadata": { "machineId": "M1", "failureType": "breakdown", "affectedCapacity": 60, "affectedProducts": ["P1"] }
}
→ { "ok": true }
```

**POST /audit**
```json
{ "failure": MachineFailureEvent, "adjustments": [...], "outcome": RecoveryOutcomeEvent }
→ { "scenarioId": "...", "failureId": "M1_cycle10", "mode": "ai", "consistent": true, "score": 0.85, "deviations": [] }
```

**POST /recommend**
```json
{ "failure": MachineFailureEvent, "scopeToScenario?": false, "skipCache?": false }
→ { "recommendation": "... [event:3f1c…] ... [run:7f51…]", "fromCache": false,
    "abstained": false, "citations": [{ "kind": "event", "id": "3f1c…" }, { "kind": "run", "id": "7f51…" }] }
```

With `SYNTHESIS_PROVIDER=anthropic` (default) the answer is agentic (`src/agent/`): the model (`RECOMMEND_MODEL`,
default `claude-haiku-5-5`) calls two tools — `search_events` (structured retrieval, the failure's scenario
unless another is named) and `query_runs` (the `GET /runs` aggregates) — for at most 4 rounds, then answers in
under 150 words, citing each claim as `[event:<id>]` or `[run:<id>]`. The server then:
- accepts the answer only if it cites at least one item, **every** citation is an id a tool returned in this
  request, none is left unclosed, and the answer wasn't cut off at the output limit; otherwise the model gets
  one repair turn, then the request abstains;
- abstains when no tool returned anything citable, when no returned event is about the failed machine itself
  (stored under it, or naming it in metadata or as a whole token in the text, as the older demo archives do;
  other machines' history isn't evidence for this one), or when the model says it lacks evidence.
  When `search_events` filters by a node that has no events (demo archives store agent roles as nodes),
  it searches again for events that name the machine and tells the model so. An abstention is a
  fixed sentence (`"abstained": true`, no citations), never the model's text, and is not cached;
- validates every tool input (strict schemas, capped sizes) and, with `scopeToScenario: true`, refuses tool
  calls that name another scenario.

Cache hit returns instantly with zero embedding or LLM calls. Use `"skipCache": true` to force a fresh
recommendation. Cached answers are stored with their format (`recommendations.format`): answers made before
the agentic version (`synthesis`) are misses, so they're neither served nor exempt from the rate limit, and
the next answer replaces them. With `SYNTHESIS_PROVIDER=ollama`, `/recommend` keeps the earlier one-retrieval
synthesis (no citations).

### MCP server

`/mcp` serves the memory to MCP clients (Claude Desktop, other agents) over Streamable HTTP. It is stateless
(POST only; `GET`/`DELETE` answer `405`) and every request needs `Authorization: Bearer $MCP_TOKEN`, a token
of its own. Without `MCP_TOKEN` (or with one shorter than 16 characters, or equal to `ADMIN_TOKEN`) `/mcp`
answers `403`. All tools are read-only:

| Tool | What it returns | LLM |
|---|---|---|
| `search_events` | events for a question, optionally within a scenario / node / event types; ids to cite as `[event:<id>]` | no |
| `query_runs` | `GET /runs` over MCP: benchmark groups per (scenario, provider, model), recent runs with replay links and the `conditions` among them. Given one condition (`scenario` + `breakdownRate` + `flags`), also `paired`: each AI run against the heuristic run of the same seed (the Benchmark tab's numbers, plus `mean_delta_plan_delivered` over the `plan_pairs` seeds where both rows record plan fulfilment); cite `[run:<id>]` | no |
| `recommend` | the agentic `/recommend` answer for a machine failure, with the citations the server checked (or an abstention) | on a cache miss |
| `compare_modes` | a heuristic-vs-AI comparison for one scenario, synthesized from its events | yes |
| `scenario_summary` | a scenario's machines, recent failures / adjustments / recoveries and the mode comparison | yes |

Stored event text is sanitized before it reaches the client and `fault.*` labels are never shown. The
server's instructions ask the client to cite ids from tool results.

Run groups mix conditions (breakdown rates and flag arms), so a provider's group mean against the heuristic's isn't
like for like. `query_runs` (and the `/recommend` agent's tool of the same name) says so and returns `paired` only
when the query names one condition; the pairing logic is `src/audit/pairedRuns.ts`.

**Claude Desktop** (through [`mcp-remote`](https://www.npmjs.com/package/mcp-remote)), in
`claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "forgeflow-memory": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://forgeflow-memory-production.up.railway.app/mcp",
               "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer <MCP_TOKEN>" }
    }
  }
}
```
The header value goes through `env` because some clients split arguments on spaces.

---

## Error Handling

The API distinguishes three error classes:

| Status | Class | Meaning |
|---|---|---|
| `400` | `ValidationError` | Bad request — missing or malformed fields (Zod error detail in body) |
| `503` | `UpstreamError` | Upstream unavailable — DB connection failure, Voyage/Anthropic/Ollama unreachable |
| `500` | `AppError` | Bug — unexpected internal error |

Callers can use the status code to decide whether to retry (`503`) or fix the request (`400`).

---

## Reliability

All external API calls are wrapped with `withRetry` (exponential backoff, 3 attempts, 10s per-attempt timeout):

- Voyage AI / OpenAI embedding calls (`src/ingest/embedder.ts`)
- Anthropic `messages.create` in synthesis and audit (`src/retrieval/synthesize.ts`, `src/audit/audit.ts`)
- Ollama `/api/chat` fetch (`src/retrieval/synthesize.ts`)

A single transient 429 or 502 from an upstream will retry automatically rather than failing the request.

Ingest is **idempotent**. Each event is identified by a SHA-256 of `(scenario, node, cycle, event type, mode, content)` (`src/store/eventHash.ts`), stored in a unique `content_hash` column. Events already stored, or repeated within a batch, are skipped *before* embedding, so re-ingesting an archive costs nothing and never creates copies. The startup migration backfills hashes for existing rows and removes any duplicates.

---

## Utility Scripts

```bash
# Export all rows back to archive JSON
npm run export

# Export one scenario
npm run export -- --scenario 6514fc6232151a5c

# Custom output path
npm run export -- --output ./backups/run-001.json

# Explore retrieval — inspect which chunks a question retrieves and their cosine distances.
# Run this before writing golden-set fixtures to understand the actual retrieval boundary.
npm run explore -- --question "what caused the M2 failure?" --topK 10
npm run explore -- --question "..." --topK 5 --scenario scenario_eval_001
```

`npm run export` output goes to `data/` by default and is ready to feed straight into `POST /ingest` on a fresh DB.

---

## Running Tests

```bash
npm test              # unit tests (no DB or API keys required)
npm run test:watch    # watch mode
npm run test:eval     # RAG eval suite (requires DB + VOYAGE_API_KEY + ANTHROPIC_API_KEY)
npm run eval:recommend  # citation eval for the agentic /recommend (store with the sim export + both keys);
                        # gates: tests/evals/fixtures/recommend-gates.json; RECOMMEND_EVAL_OUT=<file> saves the report;
                        # judge claude-sonnet-5-5 (JUDGE_MODEL overrides); results and history: docs/recommend-eval.md
npm run deploy:seed   # apply schema + seed demo data (idempotent; the server also runs both at startup)
```

Unit tests always pass regardless of environment. Integration tests (`recommendationCache`) and evals skip gracefully (shown as yellow in the reporter) when prerequisites are unavailable — they never report as false green.

---

## Exporting from ForgeFlow-sim

After running simulation cycles, click the **Memory (N)** button in the Configuration Manifest panel. This downloads a `forgeflow-memory-archive-{scenarioId}-{timestamp}.json` file ready for ingest:

```bash
curl -X POST http://localhost:3001/ingest \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d @forgeflow-memory-archive-scenario_xxxx.json
```

`/ingest` requires `ADMIN_TOKEN` (see [Security](#security)).

### Eval exports (R14 phase 3)

forgeflow-sim's `npm run eval:export` writes seeded AI-off eval runs as benchmark rows and episodes
(`eval/export/part-<i>-of-<n>/`). Import them with:

```bash
npm run import:sim -- --url https://forgeflow-memory-production.up.railway.app --dry-run   # counts only
npm run import:sim -- --url https://forgeflow-memory-production.up.railway.app             # rows → /runs, episodes → /ingest
```

The export folder defaults to `../forgeflow-sim/eval/export`; `ADMIN_TOKEN` comes from `.env`. Everything is
validated locally first (`src/import/simExport.ts`), so a bad file stops the import before anything is sent.
Re-running is safe: rows are replaced by `run_id`, stored episodes are skipped, embedded texts are reused.

**Re-importing a rerun** (same run ids, e.g. AI runs exported again): add `--replace`. Rows are replaced either way,
but episodes are de-duplicated by content, so a rerun whose episodes differ would leave the first execution's episodes
beside the new ones under the same run ids. `--replace` first deletes the stored episodes of the export's runs
(`POST /ingest/replace-runs`, admin) and clears the affected scenarios' cached recommendations, then imports as usual:
```bash
npm run import:sim -- ../forgeflow-sim/eval/export-ai --url https://forgeflow-memory-production.up.railway.app --replace --dry-run
npm run import:sim -- ../forgeflow-sim/eval/export-ai --url https://forgeflow-memory-production.up.railway.app --replace
```
Sample export used by the tests: `tests/fixtures/sim-export/`.

### Retrieval eval on real data (R14 phase 3)

```bash
npm run golden:build        # golden set from the sim export → tests/evals/fixtures/golden-sim.json (committed)
npm run eval:retrieval      # needs DATABASE_URL (store with the import) + the embedding key the events used
```

The golden set's 100 queries come from injected faults (ground truth from labels, never from an LLM) and from
machine histories; relevance is a predicate on scenario, event type and metadata. `eval:retrieval` compares
`vector`, `vector+scenario`, `fulltext` (any word, `content_tsv`), `hybrid` (vector + full text, reciprocal
rank fusion) and `hybrid+scenario`, with recall@1/5/10 (÷ min(k, relevant)) and MRR@10, by query style
and aspect, plus `structured` (machine / part ids, cycles and the kind of event read from the question).
Results: [docs/retrieval-eval.md](docs/retrieval-eval.md); embedding models and text variants:
`npm run embed:variant` + `eval:retrieval -- --spaces …` → [docs/retrieval-eval-spaces.md](docs/retrieval-eval-spaces.md).
Findings and the gate: [docs/retrieval-findings.md](docs/retrieval-findings.md); `npm run eval:gate` checks
`tests/evals/fixtures/retrieval-gates.json` against a store holding the import.

---

## Event Types

| Type | Used by |
|---|---|
| `machine_failure` | Memory layer, scenario-audit |
| `routing_adjustment` | Memory layer, scenario-audit |
| `decision` | Memory layer |
| `coalition` | Memory layer, genetic-inheritance (planned) |
| `recovery` | Scenario-audit |

---

## Demo UI

A React demo UI is served at `GET /` on the same host as the API (no separate deployment needed). It has four tabs:

- **Query** — natural language search with topK slider, scenario and event type filters, synthesis result, and suggested query chips
- **Scenario Summary** — all recorded events grouped by node with stats breakdown
- **Recommend** — agentic failure recommendation for a sim scenario (picked from `GET /runs`) and one of its machines (from `GET /scenarios/:id/machines`, shown as id + station, e.g. M6-SURF, with its breakdown count), by failure type + mode: citations shown as E1 / R1 marks with a sources line, an abstention note when the evidence isn't there, and a ⚡ cache hit indicator
- **Benchmark** (`/#benchmark`) — per scenario and condition (breakdown rate + flag arm, from `GET /runs` `conditions`), each provider/model against the heuristic: runs and seeds, mean units, a units delta **paired by seed** (mean, range, seeds better/worse), plan fulfilment (mean units delivered toward the plan / plan size, with plan-done share and cycle; the runs list adds each run's product mix), cost per unit, LLM decision / priced-bid share and fallbacks. Thin evidence is labelled (unseeded app runs, fewer than 3 paired seeds, no baseline in the condition). Click a row for its runs, with replay links to ForgeFlow. The page logic is `public/benchmark.js` (unit-tested in `tests/benchmark.test.ts`)

No build step — React is loaded from CDN. The UI is `public/index.html` plus `public/benchmark.js`.

Live demo: [forgeflow-memory-production.up.railway.app](https://forgeflow-memory-production.up.railway.app)

---

## Security

The live demo is public, so the API treats every visitor as untrusted.

**Write and pipeline endpoints are admin-only.** `POST /ingest`, `POST /events`, `POST /audit` and `POST /runs` (everything under `/runs` except the read-only `GET /runs`) require `Authorization: Bearer $ADMIN_TOKEN` (or `X-Admin-Token`). If `ADMIN_TOKEN` is not set (or is shorter than 16 characters) these endpoints return `403`, which is the default for the demo. The startup seed runs in-process and is unaffected.

**Abuse and cost limits** on the public endpoints:

| Protection | Applies to | Limit |
|---|---|---|
| Per-IP rate limit | `/query`, `/recommend`, `GET /scenarios/:id/summary` (shared budget) | 10 requests / hour |
| Global rate limit | same | 200 requests / day |
| Concurrent LLM calls | same | 4 in flight (`MAX_CONCURRENT_LLM`), then `503` |
| Request body size | public endpoints / admin endpoints | 16 KB / 5 MB |
| Per-IP / global rate limit | `GET /runs` (DB read, no LLM; own budget) | 120 / hour, 20,000 / day |
| Token | `/mcp` (every request) | `MCP_TOKEN`; disabled when unset |
| Per-IP / global rate limit | `/mcp` requests (own budget) | 300 / hour, 5,000 / day |
| LLM budget | MCP tools that reach the LLM (`recommend` on a cache miss, `compare_modes`, `scenario_summary`) | 100 calls / day (`MCP_LLM_DAILY_LIMIT`) |
| Concurrent MCP requests | `/mcp` | 2 in flight (`MAX_CONCURRENT_MCP`), then `503` |
| Input validation | `/query`, `/recommend` | question ≤ 500 chars, `topK` ≤ 15, IDs `[A-Za-z0-9_.:-]{1,64}` |

Cached `/recommend` answers don't count against the LLM budget. Requests blocked by the per-IP limit don't consume the global budget, so one client can't lock everyone out. Client IPs come from the proxy-appended (right-most) `X-Forwarded-For` entry, so rotating that header doesn't bypass the limit (`TRUST_PROXY_HOPS` if more proxies sit in front). Limiter memory is bounded. Error responses don't expose internal details.

These limits protect the API budget and the single instance. They are not volumetric DDoS protection. For that, put the service behind a CDN/WAF such as Cloudflare.

**Prompt injection** (`src/prompts/synthesize.ts`):

- Visitor questions and retrieved events go to the model inside `<question>` / `<events>` delimiters. The system prompt marks them as untrusted data and tells the model never to follow instructions found in them, never to reveal its instructions, and to answer only questions about the simulation.
- Input is normalised before prompting: control and zero-width characters are removed, attempts to forge the delimiter tags are neutralised, and length is capped.
- Common jailbreak phrasings ("ignore previous instructions", "reveal your system prompt", persona switches) get a fixed refusal before any embedding or LLM spend.
- Replies that leak the system prompt are replaced with the refusal, and the UI renders model output through DOMPurify under a strict Content-Security-Policy.
- Only ID-shaped values (validated by regex) are interpolated into the `/recommend` prompt (never the failure's free-text `content`). The agentic `/recommend` has two read-only tools; their inputs are validated like any request, stored event text in their results is sanitised and treated as untrusted data, and an answer is shown only if every citation names an id the tools returned. A successful injection can at worst produce an abstention or an off-topic answer.

---

## Deployment

See [DEPLOY.md](DEPLOY.md) for the full step-by-step Railway guide. In short:

```bash
# 1. Push repo to GitHub
# 2. Create Railway project → Deploy from GitHub
# 3. Add PostgreSQL plugin → enable vector extension
# 4. Set env vars (DATABASE_URL, VOYAGE_API_KEY, ANTHROPIC_API_KEY)
# 5. Start command (already in railway.toml — leave the dashboard field empty):
node dist/api/server.js
```

Once listening, the server applies the schema and the idempotent seed in the background (it skips ingestion if data already exists). See DEPLOY.md — and keep the start command a single command: Railway runs it without a shell, so `a && b` runs only `a`.

---

## Architecture Decisions

Key design choices are documented in [`docs/adr/`](docs/adr/):

- [001 — pgvector over dedicated vector DB](docs/adr/001-pgvector-over-dedicated-vector-db.md)
- [002 — LLM-as-judge for faithfulness evaluation](docs/adr/002-llm-as-judge-for-faithfulness.md)
- [003 — Golden fixtures over sampled data](docs/adr/003-golden-fixtures-over-sampled-data.md)
- [004 — Graceful skip vs hard fail in tests](docs/adr/004-graceful-skip-vs-hard-fail-in-tests.md)

---

## Dependencies for Other Modules

| Module | Needs from here |
|---|---|
| `scenario-audit` | `ingestAuditEvent`, `ReasoningEvent`, `/events`, `/audit`, `/recommend` |
| `genetic-inheritance` *(planned)* | `queryMemory`, `synthesize`, `/query` |

---

## License

[MIT](LICENSE) © 2026 José Juan Guerra Vásquez
