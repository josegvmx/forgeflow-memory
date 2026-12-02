import 'dotenv/config';
import { spawn } from 'child_process';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import ingestRoute from './routes/ingest.js';
import queryRoute from './routes/query.js';
import auditRoute from './routes/audit.js';
import runsRoute from './routes/runs.js';
import { ValidationError, UpstreamError } from './errors.js';
import { rateLimit, createBudget } from './rateLimit.js';
import { requireAdminToken, requireMcpToken, concurrencyLimit, guardAllButRunsRead } from './security.js';
import { mcpHandler } from '../mcp/server.js';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { hasCachedRecommendation } from '../store/recommendationCache.js';
import { recommendationFormat } from '../audit/recommend.js';
import type { Context } from 'hono';

const app = new Hono();

// Request logging
app.use('*', logger());

// Baseline security headers (CSP allows only the CDNs the demo page uses)
app.use('*', secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc:  ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https://cdnjs.cloudflare.com'],
    styleSrc:   ["'self'", "'unsafe-inline'"],
    imgSrc:     ["'self'", 'data:'],
    connectSrc: ["'self'"],
    frameAncestors: ["'none'"],
  },
}));

// Health check — useful for Docker / Railway / Render probes
app.get('/health', (c) => c.json({ status: 'ok' }));

// Serve React demo UI from public/
app.use('/*', serveStatic({ root: './public' }));
app.get('/', serveStatic({ path: './public/index.html' }));

// ── Abuse protection ─────────────────────────────────────────
// Public read endpoints get small bodies, per-IP + global rate limits and a
// cap on concurrent LLM calls. Write / pipeline endpoints require ADMIN_TOKEN
// (disabled entirely when it isn't set). See README → Security.

const tooLarge = (c: Context) => c.json({ error: 'Request body too large' }, 413);
const smallBody = bodyLimit({ maxSize: 16 * 1024, onError: tooLarge });
const adminBody = bodyLimit({ maxSize: 5 * 1024 * 1024, onError: tooLarge });

// /recommend answers from cache when it can; those requests never reach the
// LLM, so they don't count against the LLM budget.
async function isCachedRecommendation(c: Context): Promise<boolean> {
  if (!c.req.path.startsWith('/recommend')) return false;
  const body = await c.req.json().catch(() => null);
  const f = body?.failure;
  if (!f?.metadata || body.skipCache) return false;
  try {
    return await hasCachedRecommendation({
      scenarioId:  String(f.scenarioId),
      machineId:   String(f.metadata.machineId),
      failureType: String(f.metadata.failureType),
      mode:        f.mode,
      format:      recommendationFormat(),
    });
  } catch {
    return false;
  }
}

// One shared LLM budget for /query, /recommend and the scenario summary:
// 10 requests/IP/hour · 200 requests/day across everyone.
const llmRateLimit = rateLimit({ perIpLimit: 10, globalDailyLimit: 200, skip: isCachedRecommendation });
const llmConcurrency = concurrencyLimit(Number(process.env.MAX_CONCURRENT_LLM ?? 4));
const admin = requireAdminToken();

app.use('/query',     smallBody, llmRateLimit, llmConcurrency);
app.use('/recommend', smallBody, llmRateLimit, llmConcurrency);
// The summary runs 3 retrievals + a mode comparison (4 embeddings + 4 LLM
// calls), so it shares the LLM budget rather than a cheap-read limit.
app.get('/scenarios/:scenarioId/summary', llmRateLimit, llmConcurrency);

app.use('/ingest',  admin, adminBody);
app.use('/ingest/*', admin, adminBody);
// /runs: GET /runs is a public, read-only, cheap DB read with its own budget (no LLM); everything
// else under /runs (POST: benchmark rows from the sim) is admin. Note Hono's '/runs/*' also matches
// '/runs', so the exemption is by exact path + method, not by pattern.
const runsReadLimit = rateLimit({ perIpLimit: 120, globalDailyLimit: 20_000 });
app.get('/runs', runsReadLimit);
app.get('/scenarios/:scenarioId/machines', runsReadLimit); // same cheap-read budget
app.use('/runs/*', guardAllButRunsRead(admin, adminBody));
app.on('POST', ['/events', '/audit'], admin, adminBody); // POST /scenarios: 410 Gone (R14), no guard needed

// /mcp: the MCP server (Claude Desktop through mcp-remote). Every request needs MCP_TOKEN (a token of
// its own; disabled when unset). Cheap traffic (initialize, tools/list, search_events, query_runs) has a
// request budget; tools that reach the LLM also spend from MCP_LLM_DAILY_LIMIT (default 100/day).
const mcpRequestLimit = rateLimit({ perIpLimit: 300, globalDailyLimit: 5_000 });
const mcpConcurrency = concurrencyLimit(Number(process.env.MAX_CONCURRENT_MCP ?? 2));
const mcpLlmBudget = createBudget(Number(process.env.MCP_LLM_DAILY_LIMIT ?? 100));
app.all('/mcp', requireMcpToken(), smallBody, mcpRequestLimit, mcpConcurrency, mcpHandler({ llmBudget: mcpLlmBudget }));

// Routes
app.route('/ingest', ingestRoute);
app.route('/query', queryRoute);
app.route('/runs', runsRoute);

// Audit routes (includes /events, /audit, /recommend, /scenarios)
app.route('/', auditRoute);

// 404 fallback
app.notFound((c) => c.json({ error: 'Not found' }, 404));

app.onError((err, c) => {
  if (err instanceof ValidationError) return c.json({ error: err.message }, 400);
  if (err instanceof UpstreamError)   return c.json({ error: err.message }, 503);
  console.error(err);
  return c.json({ error: 'internal server error' }, 500);
});

const PORT = Number(process.env.PORT ?? 3001);

serve({ fetch: app.fetch, port: PORT }, () => {
  console.log(`forgeflow-memory listening on http://localhost:${PORT}`);

  // Run migration + seed in the background after the server is up.
  // Spawned as a child process so the healthcheck is never blocked.
  if (process.env.NODE_ENV !== 'test') {
    const child = spawn(
      'tsx',
      ['scripts/migrate.ts', '&&', 'tsx', 'scripts/deploy-seed.ts'],
      { shell: true, stdio: 'inherit' }
    );
    child.on('error', (err) =>
      console.error('[startup] Background seed error (non-fatal):', err.message)
    );
  }
});

export default app;
