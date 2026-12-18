import test from 'node:test';
import assert from 'node:assert/strict';

import { buildQueryFilters } from '../host/filters.js';
import { createRoutes } from '../host/routes.js';
import { executeSearch } from '../host/search.js';
import { makeSnippet } from '../host/snippet.js';
import { normalizeSearchRequest, readJsonBody } from '../host/validation.js';
import { resolveWorkspacePaths, readWorkspaces } from '../host/workspaces.js';

function record(id, options = {}) {
  return {
    header: {
      version: 4,
      id,
      createdAt: options.createdAt ?? 1000,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.parent === undefined ? {} : { parentSession: options.parent }),
    },
    live: false,
    persisted: true,
  };
}

function grouped(rec) {
  return {
    ...rec,
    bestMatch: {
      sessionId: rec.header.id,
      seq: 1,
      time: rec.header.createdAt,
      type: 'user/message',
      surface: 'current',
      snippet: 'best match',
    },
  };
}

function eventHit(sessionId, seq, time, snippet = 'snippet', type = 'user/message', surface = 'current') {
  return { sessionId, seq, type, time, surface, snippet };
}

function eventDoc(sessionId, seq, time, text) {
  return { sessionId, seq, type: 'user/message', time, surface: 'current', text };
}

function makeProvider(overrides = {}) {
  const calls = { searchSessions: [], searchEvents: [], filterSessions: [], filterEvents: [] };
  const provider = {
    async searchSessions(req, exec) {
      calls.searchSessions.push({ req, exec });
      return { items: [] };
    },
    async searchEvents(req, exec) {
      calls.searchEvents.push({ req, exec });
      return { items: [] };
    },
    async filterSessions(filters, signal) {
      calls.filterSessions.push({ filters, signal });
      return [];
    },
    async filterEvents(sessionId, filters) {
      calls.filterEvents.push({ sessionId, filters });
      return [];
    },
    ...overrides,
  };
  return { provider, calls };
}

async function run(provider, body, registry, signal = new AbortController().signal) {
  const request = normalizeSearchRequest(body);
  return executeSearch(request, {
    getSessionQuery: () => provider,
    getWorkspaceRegistry: () => registry,
    signal,
  });
}

function fakeRegistry() {
  return {
    list: () => [
      { id: 'w1', title: 'One', path: '/w1', sessionIds: ['s1', 's2'] },
      { id: 'w2', title: 'Two', path: '/w2', sessionIds: [] },
      { id: 'w3', path: '/w3', sessionIds: ['s3'] },
      { id: 'broken' },
    ],
  };
}

test('request validation applies defaults and rejects unsafe values', () => {
  const request = normalizeSearchRequest({ query: '  alpha   beta  ' });
  assert.equal(request.query, 'alpha beta');
  assert.deepEqual(request.limits, { sessions: 8, hitsPerSession: 3 });
  assert.equal(request.workspaceIds, null);
  assert.equal(request.time, null);
  assert.equal(request.content, 'messages');
  assert.equal(request.includeHistorical, false);
  assert.equal(request.includeSubagents, false);
  assert.equal(request.match, 'auto');

  const bad = [
    [{ query: '   ' }, 'query-empty'],
    [{ query: 'x'.repeat(201) }, 'query-too-long'],
    [{ query: 'ok', workspaceIds: [] }, 'workspace-empty'],
    [{ query: 'ok', time: { from: 2, to: 1 } }, 'invalid-time-range'],
    [{ query: 'ok', limits: { sessions: 0 } }, 'invalid-limits'],
    [{ query: 'ok', limits: { hitsPerSession: 11 } }, 'invalid-limits'],
    [{ query: 'ok', match: 'fuzzy' }, 'invalid-request'],
    [{ query: 'ok', content: 'files' }, 'invalid-request'],
    [{ query: 'ok', includeHistorical: 'yes' }, 'invalid-request'],
  ];
  for (const [payload, code] of bad) {
    assert.throws(() => normalizeSearchRequest(payload), (error) => error.code === code, code);
  }
  assert.equal(normalizeSearchRequest({ query: 'ok', workspaceIds: ['a', 'a', 'b'] }).workspaceIds.length, 2);
});

test('JSON body reader enforces content type and a byte bound', async () => {
  const jsonRequest = () => new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ query: 'hello' }),
  });
  assert.deepEqual(await readJsonBody(jsonRequest(), 100), { query: 'hello' });
  await assert.rejects(() => readJsonBody(jsonRequest(), 4), (error) => error.code === 'payload-too-large');
  await assert.rejects(() => readJsonBody(new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}',
  })), (error) => error.code === 'invalid-content-type');
  await assert.rejects(() => readJsonBody(new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops',
  }), 100), (error) => error.code === 'invalid-json');
});

test('filters map message time, session time, workspaces, content and surface', () => {
  const base = normalizeSearchRequest({
    query: 'x',
    time: { from: 10, to: 20, basis: 'message' },
    content: 'tools',
  });
  assert.deepEqual(buildQueryFilters(base, ['/w1']), {
    sessionFilters: [{ kind: 'cwd', values: ['/w1'] }],
    eventFilters: [
      { kind: 'time', from: 10, to: 20 },
      { kind: 'surface', values: ['current'] },
      { kind: 'type', values: ['user/message', 'assistant/message', 'tool/call', 'tool/result'] },
    ],
  });

  const sessionBasis = normalizeSearchRequest({
    query: 'x',
    time: { from: 10, to: 20, basis: 'session' },
    includeHistorical: true,
    content: 'all',
  });
  assert.deepEqual(buildQueryFilters(sessionBasis, null), {
    sessionFilters: [{ kind: 'created-at', from: 10, to: 20 }],
    eventFilters: [],
  });
});

test('workspace resolution fails closed for unknown or unavailable registries', () => {
  assert.deepEqual(readWorkspaces(fakeRegistry()), [
    { id: 'w1', title: 'One', path: '/w1', sessionCount: 2 },
    { id: 'w2', title: 'Two', path: '/w2', sessionCount: 0 },
    { id: 'w3', title: '/w3', path: '/w3', sessionCount: 1 },
  ]);
  assert.equal(resolveWorkspacePaths(fakeRegistry(), null), null);
  assert.deepEqual(resolveWorkspacePaths(fakeRegistry(), ['w2', 'w1']), ['/w2', '/w1']);
  assert.throws(
    () => resolveWorkspacePaths(fakeRegistry(), ['w1', 'gone']),
    (error) => error.code === 'workspace-unknown' && error.details.workspaceIds[0] === 'gone',
  );
  assert.throws(
    () => resolveWorkspacePaths(undefined, ['w1']),
    (error) => error.code === 'workspaces-unavailable',
  );
});

test('indexed search uses both sessionQuery calls with identical filters and respects limits', async () => {
  const requests = [];
  const { provider } = makeProvider({
    async searchSessions(req) {
      requests.push(req);
      return { items: [grouped(record('s1', { cwd: '/w1' })), grouped(record('s2', { cwd: '/w2', origin: 'subagent', parent: 's1' }))] };
    },
    async searchEvents(req) {
      return {
        items: [eventHit(req.sessionId, 1, 100, 'first'), eventHit(req.sessionId, 2, 200, 'second')],
        nextCursor: 'more',
      };
    },
  });

  const result = await run(provider, {
    query: 'alpha',
    limits: { sessions: 2, hitsPerSession: 1 },
  }, fakeRegistry());

  assert.equal(result.mode, 'index');
  assert.equal(result.fallbackReason, null);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].sessionId, 's1');
  assert.equal(result.sessions[0].hits.length, 1);
  assert.equal(result.sessions[0].hits[0].snippet, 'first');
  assert.equal(result.sessions[0].hasMoreHits, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].eventFilters, buildQueryFilters(normalizeSearchRequest({ query: 'alpha' }), null).eventFilters);
  assert.equal(requests[0].limit, 20);
  assert.equal(result.sessions[0].origin, null);
});

test('subagent sessions are skipped while filling pages for the requested session limit', async () => {
  let page = 0;
  const hitCounts = [];
  const { provider } = makeProvider({
    async searchSessions() {
      page += 1;
      if (page === 1) {
        return {
          items: Array.from({ length: 20 }, (_, index) => grouped(record(`sub${index}`, { origin: 'subagent' }))),
          nextCursor: 'page-2',
        };
      }
      return { items: [grouped(record('root1')), grouped(record('root2'))] };
    },
    async searchEvents(req) {
      hitCounts.push(req.sessionId);
      return { items: [eventHit(req.sessionId, 1, 100, 'match')] };
    },
  });

  const result = await run(provider, {
    query: 'alpha',
    limits: { sessions: 2, hitsPerSession: 1 },
  });
  assert.equal(page, 2);
  assert.deepEqual(result.sessions.map((session) => session.sessionId), ['root1', 'root2']);
  assert.deepEqual(hitCounts.sort(), ['root1', 'root2']);
  assert.equal(result.coverage.hasMoreSessions, false);
});

test('per-session failures are isolated while the other hits are shown', async () => {
  const { provider } = makeProvider({
    async searchSessions() {
      return { items: [grouped(record('good')), grouped(record('broken'))] };
    },
    async searchEvents(req) {
      if (req.sessionId === 'broken') {
        throw Object.assign(new Error('gone'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
      }
      return {
        items: [eventHit('good', 1, 100, 'one'), eventHit('good', 2, 200, 'two'), eventHit('good', 3, 300, 'three')],
      };
    },
  });

  const result = await run(provider, { query: 'alpha', limits: { sessions: 2, hitsPerSession: 2 } });
  assert.equal(result.sessions.length, 2);
  const good = result.sessions.find((session) => session.sessionId === 'good');
  const broken = result.sessions.find((session) => session.sessionId === 'broken');
  assert.equal(good.hits.length, 2);
  assert.equal(good.hasMoreHits, true);
  assert.equal(broken.warning, 'hit-read-failed');
  assert.deepEqual(broken.hits, []);
});

test('the per-session limit adapts when the provider rejects it', async () => {
  const limits = [];
  const { provider } = makeProvider({
    async searchSessions() {
      return { items: [grouped(record('s1'))] };
    },
    async searchEvents(req) {
      limits.push(req.limit);
      if (req.limit > 1) {
        throw Object.assign(new Error('too large'), { code: 'SESSION_QUERY_INVALID_LIMIT' });
      }
      return { items: [eventHit('s1', 1, 100, 'one')] };
    },
  });
  const result = await run(provider, { query: 'alpha', limits: { sessions: 1, hitsPerSession: 3 } });
  assert.deepEqual(limits, [3, 1]);
  assert.equal(result.sessions[0].hits.length, 1);
});

test('auto mode falls back to the bounded literal scan after an empty index result', async () => {
  let filterFilters = null;
  let indexSearches = 0;
  const { provider } = makeProvider({
    async searchSessions() {
      indexSearches += 1;
      return { items: [] };
    },
    async filterSessions() {
      return [record('s1', { cwd: '/w1' }), record('s2', { cwd: '/w1' })];
    },
    async filterEvents(sessionId, filters) {
      filterFilters = filters;
      return [
        eventDoc(sessionId, 1, 100, 'a needle appears here'),
        eventDoc(sessionId, 2, 300, 'another needle appears'),
      ];
    },
  });

  const result = await run(provider, {
    query: 'needle',
    limits: { sessions: 5, hitsPerSession: 2 },
  }, fakeRegistry());
  assert.equal(indexSearches, 1);
  assert.equal(result.mode, 'substring');
  assert.equal(result.fallbackReason, 'index-empty');
  assert.equal(result.sessions.length, 2);
  assert.ok(result.sessions[0].hits[0].snippet.includes('needle'));
  assert.equal(result.sessions[0].hits[0].time, 300);
  assert.deepEqual(result.coverage, {
    hasMoreSessions: false,
    scannedSessions: 2,
    candidateSessions: 2,
    truncated: false,
    failedSessions: 0,
  });
  assert.deepEqual(filterFilters.at(-1), { kind: 'text', text: 'needle' });
});

test('a single-character auto query does not trigger the slow fallback', async () => {
  let scanned = 0;
  const { provider } = makeProvider({
    async filterSessions() {
      scanned += 1;
      return [record('s1')];
    },
  });
  const result = await run(provider, { query: 'n' });
  assert.equal(result.mode, 'index');
  assert.equal(result.sessions.length, 0);
  assert.equal(scanned, 0);
});

test('auto mode rescues a disabled index but forced index mode reports it', async () => {
  const disabled = Object.assign(new Error('disabled'), { code: 'SESSION_QUERY_SEARCH_DISABLED' });
  const fallback = {
    async searchSessions() { throw disabled; },
    async searchEvents() { throw disabled; },
    async filterSessions() { return [record('s1')]; },
    async filterEvents(sessionId) { return [eventDoc(sessionId, 1, 100, 'needle here')]; },
  };
  const rescued = await run(fallback, { query: 'needle' });
  assert.equal(rescued.mode, 'substring');
  assert.equal(rescued.fallbackReason, 'index-disabled');

  await assert.rejects(
    () => run(fallback, { query: 'needle', match: 'index' }),
    (error) => error.code === 'index-disabled',
  );
});

test('forced substring mode never calls the full-text search', async () => {
  let indexCalls = 0;
  const { provider } = makeProvider({
    async searchSessions() {
      indexCalls += 1;
      return { items: [] };
    },
    async filterSessions() {
      return [record('s1')];
    },
    async filterEvents(sessionId) {
      return [eventDoc(sessionId, 1, 100, 'needle here')];
    },
  });
  const result = await run(provider, { query: 'needle', match: 'substring' });
  assert.equal(indexCalls, 0);
  assert.equal(result.mode, 'substring');
  assert.equal(result.fallbackReason, null);
  assert.equal(result.sessions.length, 1);
});

test('the literal scan caps candidates, scans live sessions first, and reports coverage', async () => {
  const sessions = Array.from({ length: 105 }, (_, index) => record(`s${index}`, { createdAt: 1000 + index }));
  sessions[104].live = true;
  const scannedIds = [];
  const { provider } = makeProvider({
    async filterSessions() {
      return sessions;
    },
    async filterEvents(sessionId) {
      scannedIds.push(sessionId);
      const number = Number(sessionId.slice(1));
      return [eventDoc(sessionId, 1, 1000 + number, 'needle text')];
    },
  });
  const result = await run(provider, {
    query: 'needle',
    match: 'substring',
    limits: { sessions: 50, hitsPerSession: 1 },
  });
  assert.equal(result.mode, 'substring');
  assert.equal(result.sessions.length, 12);
  assert.equal(result.coverage.scannedSessions, 12);
  assert.equal(result.coverage.candidateSessions, 105);
  assert.equal(result.coverage.truncated, true);
  assert.ok(scannedIds.includes('s104'));
  assert.ok(result.sessions.some((session) => session.sessionId === 's104'));
});

test('snippets are bounded, whitespace-collapsed and keep a Unicode hit intact', () => {
  const longCjk = `${'前'.repeat(500)}跨会话搜索${'后'.repeat(500)}`;
  const snippet = makeSnippet(longCjk, '跨会话搜索', 100);
  assert.ok(snippet.includes('跨会话搜索'));
  assert.ok([...snippet].length <= 100);
  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));

  const emoji = `${'😀'.repeat(300)}needle${'😀'.repeat(300)}`;
  const emojiSnippet = makeSnippet(emoji, 'needle', 80);
  assert.ok(emojiSnippet.includes('needle'));
  assert.ok(!emojiSnippet.includes('\uFFFD'));
  assert.ok([...emojiSnippet].length <= 80);

  assert.equal(makeSnippet('alpha   beta gamma', 'alpha beta'), 'alpha beta gamma');
  assert.ok(!makeSnippet('<b>needle</b>', 'needle').includes('<script'));
});

test('meta route works without optional services and search rejects bad requests', async () => {
  const routes = createRoutes({
    getSessionQuery: () => undefined,
    getWorkspaceRegistry: () => undefined,
    log: () => {},
  });
  const meta = await routes.meta(new Request('http://localhost/api/cross-session-search/meta', { method: 'POST' }));
  assert.equal(meta.status, 200);
  const metaBody = await meta.json();
  assert.equal(metaBody.ok, true);
  assert.deepEqual(metaBody.value.capabilities, { sessionQuery: false, workspaces: false });
  assert.deepEqual(metaBody.value.workspaces, []);

  const wrongType = await routes.search(new Request('http://localhost/api/cross-session-search/search', {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}',
  }));
  assert.equal(wrongType.status, 415);
  assert.equal((await wrongType.json()).error.code, 'invalid-content-type');

  const unavailable = await routes.search(new Request('http://localhost/api/cross-session-search/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'hello' }),
  }));
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, 'search-unavailable');
});

test('search route returns data and maps validation failures', async () => {
  const { provider } = makeProvider({
    async searchSessions() { return { items: [] }; },
  });
  const routes = createRoutes({
    getSessionQuery: () => provider,
    getWorkspaceRegistry: () => undefined,
  });
  const response = await routes.search(new Request('http://localhost/api/cross-session-search/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'a' }),
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.value.mode, 'index');

  const invalid = await routes.search(new Request('http://localhost/api/cross-session-search/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'a', limits: { sessions: 99 } }),
  }));
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, 'invalid-limits');
});
