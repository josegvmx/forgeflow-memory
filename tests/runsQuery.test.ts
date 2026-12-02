import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { RunsQuerySchema, flagsParam } from '../src/audit/runsQuery.js';
import { requireAdminToken, guardAllButRunsRead } from '../src/api/security.js';

// GET /runs (R14 phase 4, step 2): fixed filters, fixed aggregates, public read; POST stays admin.
// The SQL is checked against Postgres separately (queryRuns needs a store); here: the filter
// contract, the route, and the guard split.

const mockQueryRuns = vi.fn();
const mockUpsertRuns = vi.fn();
vi.mock('../src/store/runs.js', () => ({ queryRuns: mockQueryRuns, upsertRuns: mockUpsertRuns }));
const { default: runsRoute } = await import('../src/api/routes/runs.js');

describe('RunsQuerySchema', () => {
  it('defaults: fault runs left out, 50 runs listed', () => {
    expect(RunsQuerySchema.parse({})).toEqual({ faults: 'none', limit: 50 });
  });

  it('reads a query string (strings coerced to numbers)', () => {
    expect(RunsQuerySchema.parse({ scenario: '6514fc6232151a5c', seedMin: '0', seedMax: '4', breakdownRate: '0.03', limit: '0' }))
      .toMatchObject({ scenario: '6514fc6232151a5c', seedMin: 0, seedMax: 4, breakdownRate: 0.03, limit: 0 });
  });

  it('reads JSON tool arguments (numbers as numbers)', () => {
    expect(RunsQuerySchema.parse({ provider: 'claude', model: 'claude-haiku-5-5', source: 'eval', seedMin: 1 }))
      .toMatchObject({ provider: 'claude', model: 'claude-haiku-5-5', source: 'eval', seedMin: 1 });
  });

  it('accepts model names with / : @ and "none"', () => {
    for (const model of ['meta-llama/llama-3.1-8b', 'gpt-4o-mini', 'org/model:tag@v1', 'none']) {
      expect(RunsQuerySchema.safeParse({ model }).success).toBe(true);
    }
  });

  it('reads a flag arm: "default" = no flags set, else exact KEY=value pairs', () => {
    expect(RunsQuerySchema.parse({ flags: 'default' }).flags).toEqual({});
    expect(RunsQuerySchema.parse({ flags: 'FORGEFLOW_CONSTRAINT_ROPE=false, FORGEFLOW_DBR_ROPE_WIP=false' }).flags)
      .toEqual({ FORGEFLOW_CONSTRAINT_ROPE: 'false', FORGEFLOW_DBR_ROPE_WIP: 'false' });
  });

  it('flagsParam is the inverse the page sends back (sorted keys)', () => {
    expect(flagsParam({})).toBe('default');
    const flags = { FORGEFLOW_Z: 'true', FORGEFLOW_A: '0.5' };
    expect(flagsParam(flags)).toBe('FORGEFLOW_A=0.5,FORGEFLOW_Z=true');
    expect(RunsQuerySchema.parse({ flags: flagsParam(flags) }).flags).toEqual(flags);
  });

  it('breakdownRate "none" selects runs without a recorded rate', () => {
    expect(RunsQuerySchema.parse({ breakdownRate: 'none' }).breakdownRate).toBe('none');
  });

  it.each([
    ['an unknown parameter (no free SQL)', { sql: 'select 1' }],
    ['flags with SQL in them', { flags: "A=1' OR '1'='1" }],
    ['flags without a value', { flags: 'FORGEFLOW_X' }],
    ['a repeated flag', { flags: 'A=1,A=2' }],
    ['an empty flag pair', { flags: 'A=1,' }],
    ['a bad scenario id', { scenario: "x' OR 1=1" }],
    ['a provider with spaces', { provider: 'a b' }],
    ['a model with quotes', { model: "x'y" }],
    ['an unknown source', { source: 'cli' }],
    ['a negative seed', { seedMin: '-1' }],
    ['a fractional seed', { seedMax: '1.5' }],
    ['seedMin above seedMax', { seedMin: '5', seedMax: '1' }],
    ['a breakdown rate above 1', { breakdownRate: '2' }],
    ['an unknown faults value', { faults: 'some' }],
    ['limit above 200', { limit: '201' }],
    ['a non-numeric limit', { limit: 'all' }],
  ])('rejects %s', (_label, q) => {
    expect(RunsQuerySchema.safeParse(q).success).toBe(false);
  });
});

describe('GET /runs (route)', () => {
  const app = new Hono();
  app.route('/runs', runsRoute);

  beforeEach(() => {
    mockQueryRuns.mockReset();
    mockQueryRuns.mockResolvedValue({ filters: {}, total: 0, groups: [], runs: [] });
  });

  it('passes the parsed filters to queryRuns and returns its result', async () => {
    const res = await app.request('/runs?scenario=6514fc6232151a5c&provider=heuristic&seedMin=0&seedMax=4');
    expect(res.status).toBe(200);
    expect(mockQueryRuns).toHaveBeenCalledWith({
      scenario: '6514fc6232151a5c', provider: 'heuristic', seedMin: 0, seedMax: 4, faults: 'none', limit: 50,
    });
    expect(await res.json()).toEqual({ filters: {}, total: 0, groups: [], runs: [] });
  });

  it('answers 400 with the offending parameter and never queries', async () => {
    const res = await app.request('/runs?orderBy=cost_usd');
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; issues: { message: string }[] };
    expect(body.error).toBe('Invalid filters');
    expect(body.issues[0]!.message).toMatch(/orderBy/);
    expect(mockQueryRuns).not.toHaveBeenCalled();
  });
});

describe('guardAllButRunsRead (GET /runs public, the rest admin)', () => {
  const saved = process.env.ADMIN_TOKEN;
  const TOKEN = 'test-admin-token-0123456789';
  beforeEach(() => { process.env.ADMIN_TOKEN = TOKEN; mockUpsertRuns.mockResolvedValue({ inserted: 0, updated: 0 }); });
  afterEach(() => { process.env.ADMIN_TOKEN = saved; });

  const bodyGuardCalls: string[] = [];
  const app = new Hono();
  app.use('/runs/*', guardAllButRunsRead(requireAdminToken(), async (c, next) => { bodyGuardCalls.push(c.req.method); await next(); }));
  app.route('/runs', runsRoute);
  app.get('/runs/other', (c) => c.json({ ok: true }));

  it('lets GET /runs through without a token, skipping every guard', async () => {
    bodyGuardCalls.length = 0;
    expect((await app.request('/runs')).status).toBe(200);
    expect(bodyGuardCalls).toEqual([]);
  });

  it('requires the token for POST /runs and runs the guards in order', async () => {
    bodyGuardCalls.length = 0;
    const post = (headers: Record<string, string>) => app.request('/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ runs: [] }),
    });
    expect((await post({})).status).toBe(401);
    expect(bodyGuardCalls).toEqual([]); // the admin guard answered; the chain stopped
    expect((await post({ Authorization: `Bearer ${TOKEN}` })).status).toBe(400); // past the guard: empty batch
    expect(bodyGuardCalls).toEqual(['POST']);
  });

  it('keeps every other path under /runs admin, GET included', async () => {
    expect((await app.request('/runs/other')).status).toBe(401);
    expect((await app.request('/runs/other', { headers: { 'X-Admin-Token': TOKEN } })).status).toBe(200);
  });

  it("works with Hono's bodyLimit as a guard (it passes next()'s Context up, not a Response)", async () => {
    const real = new Hono();
    real.use('*', secureHeaders()); // as in server.ts: it reads the response's headers afterwards
    real.use('/runs/*', guardAllButRunsRead(requireAdminToken(), bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: 'too large' }, 413) })));
    real.route('/runs', runsRoute);
    const post = (body: string) => real.request('/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body,
    });
    const ok = await post(JSON.stringify({ runs: [] }));
    expect(ok.status).toBe(400); // the route's own answer, not a broken response
    expect(((await ok.json()) as { error: string }).error).toBe('Invalid runs');
    expect((await post('x'.repeat(2048))).status).toBe(413);
  });

  it("ignores a guard's non-Response return value (Hono's next() resolves to the Context)", async () => {
    const passesContextUp = async (_c: unknown, next: () => Promise<unknown>) => next(); // what bodyLimit does
    const direct = new Hono();
    direct.use('/runs/*', guardAllButRunsRead(passesContextUp as never));
    direct.post('/runs', (c) => c.json({ ok: true }, 202));
    const res = await direct.request('/runs', { method: 'POST' });
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(202);
  });

  it('keeps other methods on /runs admin', async () => {
    expect((await app.request('/runs', { method: 'DELETE' })).status).toBe(401);
  });
});
