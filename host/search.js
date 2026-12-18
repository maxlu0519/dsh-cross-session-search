/** Search execution over the first-party sessionQuery service. */

import { LIMITS, SNIPPET_CODE_POINTS } from './constants.js';
import { SearchError, abortedError, isAbortError, toSearchError } from './errors.js';
import { buildQueryFilters } from './filters.js';
import { makeSnippet } from './snippet.js';
import { countCodePoints } from './validation.js';
import { resolveWorkspacePaths } from './workspaces.js';

const FATAL_PROVIDER_CODES = new Set([
  'SESSION_QUERY_SEARCH_DISABLED',
  'SESSION_QUERY_INVALID_QUERY',
  'SESSION_QUERY_INVALID_FILTER',
  'SESSION_QUERY_INVALID_LIMIT',
]);

function providerCode(error) {
  return typeof error?.code === 'string' ? error.code : null;
}

function checkAbort(signal) {
  if (signal?.aborted) throw abortedError();
}

function providerDetails(error) {
  if (!error || typeof error !== 'object') return {};
  const details = {};
  const code = providerCode(error);
  if (code !== null) details.providerCode = code;
  if (typeof error.message === 'string' && error.message.length > 0) {
    details.providerMessage = error.message.slice(0, 500);
  }
  return details;
}

function mapProviderError(error) {
  if (error instanceof SearchError) return error;
  if (isAbortError(error)) return abortedError();
  const details = providerDetails(error);
  switch (providerCode(error)) {
    case 'SESSION_QUERY_SEARCH_DISABLED':
      return new SearchError('index-disabled', undefined, undefined, details);
    case 'SESSION_QUERY_INVALID_QUERY':
      return new SearchError('invalid-query', undefined, undefined, details);
    case 'SESSION_QUERY_INVALID_FILTER':
      return new SearchError('invalid-request', 'The search filters are not valid.', undefined, details);
    case 'SESSION_QUERY_STALE_CURSOR':
      return new SearchError('search-failed', 'The search index changed while the query was running; retry.', undefined, details);
    case 'SESSION_QUERY_SESSION_NOT_FOUND':
      return new SearchError('search-failed', 'A matching session is no longer available.', undefined, details);
    case 'SESSION_QUERY_CORRUPT_SESSION':
      return new SearchError('search-failed', 'A matching session could not be read.', undefined, details);
    case 'SESSION_QUERY_PERSISTENCE_FAILED':
      return new SearchError('search-failed', 'Session history could not be read.', undefined, details);
    case 'SESSION_QUERY_INVALID_SURFACE':
      return new SearchError('search-failed', 'A matching session could not be read.', undefined, details);
    default:
      return new SearchError('search-failed', undefined, undefined, details);
  }
}

function appliedFrom(request) {
  return {
    time: request.time,
    workspaceIds: request.workspaceIds,
    content: request.content,
    includeHistorical: request.includeHistorical,
    includeSubagents: request.includeSubagents,
    limits: { ...request.limits },
    match: request.match,
  };
}

function sessionMetadata(record) {
  const header = record.header;
  return {
    sessionId: header.id,
    cwd: header.cwd ?? null,
    createdAt: header.createdAt,
    origin: header.origin ?? null,
    parentSessionId: header.parentSession ?? null,
    formatStatus: record.formatStatus ?? null,
  };
}

function eventSummary(event) {
  return {
    seq: event.seq,
    type: event.type,
    time: event.time,
    surface: event.surface,
  };
}

/**
 * Collect up to the requested number of matching sessions, filling pages when
 * subagent sessions are filtered out. Restarts once on a stale cursor and
 * reduces the page limit if the provider rejects the configured maximum.
 */
async function collectIndexedSessions(sessionQuery, request, filters, signal) {
  const wanted = request.limits.sessions;
  let pageSize = LIMITS.indexPageSize;
  let cursor;
  let pagesUsed = 0;
  let staleRestarts = 0;
  let pageBudgetExhausted = false;
  let hasMoreSessions = false;
  const rows = [];
  const seen = new Set();

  for (;;) {
    checkAbort(signal);
    if (rows.length >= wanted) break;
    if (pagesUsed >= LIMITS.indexPageBudget) {
      pageBudgetExhausted = true;
      hasMoreSessions = true;
      break;
    }
    pagesUsed += 1;
    let page;
    try {
      page = await sessionQuery.searchSessions({
        query: request.query,
        sessionFilters: filters.sessionFilters,
        eventFilters: filters.eventFilters,
        limit: pageSize,
        ...(cursor === undefined ? {} : { cursor }),
      }, { signal });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw abortedError();
      const code = providerCode(error);
      if (code === 'SESSION_QUERY_INVALID_LIMIT' && cursor === undefined && rows.length === 0 && pageSize > 1) {
        pageSize = Math.max(1, Math.floor(pageSize / 2));
        continue;
      }
      if (code === 'SESSION_QUERY_STALE_CURSOR' && cursor !== undefined && staleRestarts < 1) {
        staleRestarts += 1;
        cursor = undefined;
        rows.length = 0;
        seen.clear();
        continue;
      }
      throw mapProviderError(error);
    }
    checkAbort(signal);
    if (!page || !Array.isArray(page.items)) throw new SearchError('search-failed');
    if (page.items.length > pageSize) throw new SearchError('search-failed');

    let stoppedEarly = false;
    for (const hit of page.items) {
      if (rows.length >= wanted) {
        stoppedEarly = true;
        break;
      }
      const header = hit?.header;
      const id = header?.id;
      if (typeof id !== 'string' || id.length === 0) continue;
      if (!request.includeSubagents && header.origin === 'subagent') continue;
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push(hit);
    }

    const nextCursor = page.nextCursor;
    if (rows.length >= wanted) {
      hasMoreSessions = stoppedEarly || (nextCursor !== undefined && nextCursor !== null);
      break;
    }
    if (nextCursor === undefined || nextCursor === null) break;
    cursor = nextCursor;
  }

  return { rows, hasMoreSessions, pageBudgetExhausted };
}

async function fetchSessionHits(sessionQuery, hit, request, filters, signal) {
  let limit = request.limits.hitsPerSession;
  for (;;) {
    try {
      const page = await sessionQuery.searchEvents({
        sessionId: hit.header.id,
        query: request.query,
        filters: filters.eventFilters,
        limit,
      }, { signal });
      return page;
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw abortedError();
      const code = providerCode(error);
      if (code === 'SESSION_QUERY_INVALID_LIMIT' && limit > 1) {
        limit = Math.max(1, Math.floor(limit / 2));
        continue;
      }
      throw error;
    }
  }
}

async function indexedSearch(sessionQuery, request, filters, signal) {
  const collected = await collectIndexedSessions(sessionQuery, request, filters, signal);
  const perSession = [];

  for (let offset = 0; offset < collected.rows.length; offset += LIMITS.perSessionConcurrency) {
    checkAbort(signal);
    const batch = collected.rows.slice(offset, offset + LIMITS.perSessionConcurrency);
    const settled = await Promise.all(batch.map(async (hit) => {
      try {
        const page = await fetchSessionHits(sessionQuery, hit, request, filters, signal);
        if (!page || !Array.isArray(page.items)) throw new SearchError('search-failed');
        return { hit, page };
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw abortedError();
        const code = providerCode(error);
        if (FATAL_PROVIDER_CODES.has(code) || error instanceof SearchError) {
          throw mapProviderError(error);
        }
        return { hit, page: null, warning: 'hit-read-failed' };
      }
    }));
    perSession.push(...settled);
  }

  const sessions = [];
  for (const item of perSession) {
    const meta = sessionMetadata(item.hit);
    if (item.warning) {
      sessions.push({ ...meta, hits: [], hasMoreHits: false, warning: item.warning });
      continue;
    }
    const items = item.page.items;
    if (items.length === 0) continue;
    const wantedHits = request.limits.hitsPerSession;
    const hits = items.slice(0, wantedHits).map((event) => {
      const summary = eventSummary(event);
      return {
        ...summary,
        snippet: typeof event.snippet === 'string' ? event.snippet : '',
      };
    });
    sessions.push({
      ...meta,
      hits,
      hasMoreHits: items.length > wantedHits || (item.page.nextCursor !== undefined && item.page.nextCursor !== null),
    });
  }

  return {
    mode: 'index',
    fallbackReason: null,
    query: request.query,
    sessions,
    coverage: {
      hasMoreSessions: collected.hasMoreSessions,
      pageBudgetExhausted: collected.pageBudgetExhausted,
    },
    applied: appliedFrom(request),
  };
}

function compareEventsDesc(a, b) {
  return (b.time - a.time) || (Number(b.seq) - Number(a.seq));
}

/**
 * Bounded literal-substring fallback. This path uses the provider-independent
 * exact-read APIs, so it can work when the full-text index is unavailable, but
 * it only inspects a capped number of candidate sessions and says so.
 */
async function substringSearch(sessionQuery, request, filters, signal) {
  let allRecords;
  try {
    allRecords = await sessionQuery.filterSessions(filters.sessionFilters, signal);
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortedError();
    throw mapProviderError(error);
  }
  checkAbort(signal);
  if (!Array.isArray(allRecords)) throw new SearchError('search-failed');

  const eligible = request.includeSubagents
    ? allRecords
    : allRecords.filter((record) => record?.header?.origin !== 'subagent');
  // A live session's log is already in memory and is the most likely place a
  // user is looking for recent content. Put those first, then preserve the
  // provider's newest-first order for persisted sessions.
  const liveFirst = [
    ...eligible.filter((record) => record?.live === true),
    ...eligible.filter((record) => record?.live !== true),
  ];
  // Never read more whole logs than the caller asked to display, and keep a
  // hard ceiling so a large display limit cannot turn a fallback into a
  // minutes-long full-history scan.
  const scanLimit = Math.min(
    LIMITS.substringCandidates,
    Math.max(1, request.limits.sessions),
  );
  const candidates = liveFirst.slice(0, scanLimit);
  const truncated = eligible.length > candidates.length;
  const matches = [];
  let failedSessions = 0;

  for (let offset = 0; offset < candidates.length; offset += LIMITS.perSessionConcurrency) {
    checkAbort(signal);
    const batch = candidates.slice(offset, offset + LIMITS.perSessionConcurrency);
    const settled = await Promise.all(batch.map(async (record) => {
      try {
        const docs = await sessionQuery.filterEvents(record.header.id, [
          ...filters.eventFilters,
          { kind: 'text', text: request.query },
        ]);
        return { record, docs: Array.isArray(docs) ? docs : [], aborted: false, failed: false };
      } catch (error) {
        if (isAbortError(error)) return { record, docs: [], aborted: true, failed: false };
        const code = providerCode(error);
        if (FATAL_PROVIDER_CODES.has(code)) throw mapProviderError(error);
        return { record, docs: [], aborted: false, failed: true };
      }
    }));
    for (const item of settled) {
      if (item.aborted) throw abortedError();
      if (item.failed) {
        failedSessions += 1;
        continue;
      }
      if (item.docs.length > 0) matches.push(item);
    }
  }
  checkAbort(signal);

  if (candidates.length > 0 && failedSessions === candidates.length) {
    throw new SearchError('search-failed');
  }

  const built = matches.map(({ record, docs }) => {
    const ordered = [...docs].sort(compareEventsDesc);
    const wanted = Math.min(request.limits.hitsPerSession, ordered.length);
    const hits = ordered.slice(0, wanted).map((event) => ({
      ...eventSummary(event),
      snippet: makeSnippet(event.text, request.query, SNIPPET_CODE_POINTS),
    }));
    return {
      ...sessionMetadata(record),
      hits,
      hasMoreHits: ordered.length > wanted,
      latest: ordered.length > 0 ? ordered[0].time : 0,
    };
  });
  built.sort((a, b) => (b.latest - a.latest) || String(a.sessionId).localeCompare(String(b.sessionId)));

  const selected = built.slice(0, request.limits.sessions).map(({ latest, ...rest }) => rest);
  return {
    mode: 'substring',
    fallbackReason: null,
    query: request.query,
    sessions: selected,
    coverage: {
      hasMoreSessions: built.length > selected.length,
      scannedSessions: candidates.length,
      candidateSessions: eligible.length,
      truncated,
      failedSessions,
    },
    applied: appliedFrom(request),
  };
}

function supportsIndex(sessionQuery) {
  return typeof sessionQuery?.searchSessions === 'function' && typeof sessionQuery?.searchEvents === 'function';
}

function supportsSubstring(sessionQuery) {
  return typeof sessionQuery?.filterSessions === 'function' && typeof sessionQuery?.filterEvents === 'function';
}

/**
 * Execute one validated search request.
 * @param {object} request output of normalizeSearchRequest
 * @param {{getSessionQuery: Function, getWorkspaceRegistry: Function, signal?: AbortSignal}} deps
 */
export async function executeSearch(request, deps) {
  const signal = deps.signal;
  checkAbort(signal);
  const sessionQuery = deps.getSessionQuery();
  if (!sessionQuery || (!supportsIndex(sessionQuery) && !supportsSubstring(sessionQuery))) {
    throw new SearchError('search-unavailable');
  }
  const canIndex = supportsIndex(sessionQuery);
  const canSubstring = supportsSubstring(sessionQuery);

  try {
    const workspacePaths = resolveWorkspacePaths(deps.getWorkspaceRegistry(), request.workspaceIds);
    const filters = buildQueryFilters(request, workspacePaths);

    if (request.match === 'substring') {
      if (!canSubstring) throw new SearchError('search-unavailable');
      return await substringSearch(sessionQuery, request, filters, signal);
    }
    if (!canIndex) {
      if (request.match === 'auto' && canSubstring) {
        const fallback = await substringSearch(sessionQuery, request, filters, signal);
        return { ...fallback, fallbackReason: 'index-unavailable' };
      }
      throw new SearchError('search-unavailable');
    }

    let indexed;
    try {
      indexed = await indexedSearch(sessionQuery, request, filters, signal);
    } catch (error) {
      const mapped = toSearchError(error);
      if (request.match === 'auto' && mapped.code === 'index-disabled') {
        if (!canSubstring) throw mapped;
        const fallback = await substringSearch(sessionQuery, request, filters, signal);
        return { ...fallback, fallbackReason: 'index-disabled' };
      }
      throw mapped;
    }

    if (
      request.match === 'auto'
      && indexed.sessions.length === 0
      && countCodePoints(request.query) >= 2
      && canSubstring
    ) {
      const fallback = await substringSearch(sessionQuery, request, filters, signal);
      return { ...fallback, fallbackReason: 'index-empty' };
    }
    return indexed;
  } catch (error) {
    throw toSearchError(error);
  }
}
