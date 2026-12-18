/** Fetch-shaped route handlers registered inside DSH's authenticated API. */

import { LIMITS } from './constants.js';
import { SearchError, toSearchError } from './errors.js';
import { describeMeta } from './meta.js';
import { executeSearch } from './search.js';
import { normalizeSearchRequest, readJsonBody } from './validation.js';

function jsonResponse(body, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

function errorResponse(error, log) {
  const mapped = error instanceof SearchError ? error : toSearchError(error);
  log({
    kind: 'error',
    code: mapped.code,
    status: mapped.status,
    message: mapped.message,
    details: mapped.details ?? {},
  });
  return jsonResponse({
    ok: false,
    error: {
      code: mapped.code,
      message: mapped.message,
      details: mapped.details ?? {},
    },
  }, mapped.status);
}

/**
 * @param {{getSessionQuery: Function, getWorkspaceRegistry: Function, log?: (code: string) => void}} deps
 * @returns {{meta: (request: Request) => Promise<Response>, search: (request: Request) => Promise<Response>}}
 */
export function createRoutes(deps) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  const meta = async () => {
    try {
      return jsonResponse({ ok: true, value: describeMeta(deps) });
    } catch (error) {
      return errorResponse(error, log);
    }
  };

  const search = async (request) => {
    const startedAt = Date.now();
    try {
      const payload = await readJsonBody(request, LIMITS.maxBodyBytes);
      const normalized = normalizeSearchRequest(payload);
      const value = await executeSearch(normalized, {
        getSessionQuery: deps.getSessionQuery,
        getWorkspaceRegistry: deps.getWorkspaceRegistry,
        signal: request.signal,
      });
      log({
        kind: 'search',
        mode: value.mode,
        fallbackReason: value.fallbackReason ?? null,
        sessions: value.sessions.length,
        coverage: value.coverage ?? {},
        durationMs: Date.now() - startedAt,
      });
      return jsonResponse({ ok: true, value });
    } catch (error) {
      return errorResponse(error, log);
    }
  };

  return { meta, search };
}
