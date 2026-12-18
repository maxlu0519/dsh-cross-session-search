/** Request validation and bounded JSON reading for the Host routes. */

import { CONTENT_KINDS, LIMITS, MATCH_MODES, TIME_BASES } from './constants.js';
import { SearchError } from './errors.js';

const CONTENT_TYPE_JSON = /^application\/json(?:\s*;|$)/i;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Count Unicode code points without allocating an array for the whole input. */
export function countCodePoints(value) {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

export function normalizeQuery(value) {
  if (typeof value !== 'string') {
    throw new SearchError('invalid-query', 'The search query must be text.');
  }
  const query = value.trim().replace(/\s+/gu, ' ');
  if (query.length === 0) throw new SearchError('query-empty');
  if (query.includes('\0')) throw new SearchError('invalid-query');
  if (countCodePoints(query) > LIMITS.maxQueryChars) {
    throw new SearchError('query-too-long');
  }
  return query;
}

function normalizeTime(value) {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new SearchError('invalid-time-range', 'The time range must be an object.');
  }
  const { from, to } = value;
  const basis = value.basis === undefined ? 'message' : value.basis;
  if (typeof from !== 'number' || !Number.isSafeInteger(from)) {
    throw new SearchError('invalid-time-range', 'The start time must be an integer timestamp.');
  }
  if (typeof to !== 'number' || !Number.isSafeInteger(to)) {
    throw new SearchError('invalid-time-range', 'The end time must be an integer timestamp.');
  }
  if (from > to) {
    throw new SearchError('invalid-time-range', 'The start time must not be after the end time.');
  }
  if (!TIME_BASES.includes(basis)) {
    throw new SearchError('invalid-time-range', 'The time basis must be "message" or "session".');
  }
  return { from, to, basis };
}

function normalizeWorkspaceIds(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new SearchError('invalid-workspace', 'The workspace selection must be an array or null.');
  }
  if (value.length === 0) throw new SearchError('workspace-empty');
  if (value.length > LIMITS.maxWorkspaceIds) {
    throw new SearchError('invalid-workspace', 'Too many workspaces were selected.');
  }
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || id.length === 0 || id.length > LIMITS.maxWorkspaceIdLength) {
      throw new SearchError('invalid-workspace', 'Each workspace id must be a non-empty string.');
    }
    seen.add(id);
  }
  return [...seen];
}

function normalizeLimits(value) {
  if (value !== undefined && !isRecord(value)) {
    throw new SearchError('invalid-limits', 'The result limits must be an object.');
  }
  const sessions = value?.sessions === undefined ? LIMITS.defaultSessions : value.sessions;
  const hitsPerSession = value?.hitsPerSession === undefined ? LIMITS.defaultHitsPerSession : value.hitsPerSession;
  if (
    typeof sessions !== 'number' || !Number.isSafeInteger(sessions)
    || sessions < LIMITS.minSessions || sessions > LIMITS.maxSessions
  ) {
    throw new SearchError('invalid-limits', 'The session limit must be an integer from 1 to 50.');
  }
  if (
    typeof hitsPerSession !== 'number' || !Number.isSafeInteger(hitsPerSession)
    || hitsPerSession < LIMITS.minHitsPerSession || hitsPerSession > LIMITS.maxHitsPerSession
  ) {
    throw new SearchError('invalid-limits', 'The per-session result limit must be an integer from 1 to 10.');
  }
  return { sessions, hitsPerSession };
}

function normalizeBoolean(value, field) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new SearchError('invalid-request', `The ${field} field must be a boolean.`);
  }
  return value;
}

function normalizeEnum(value, allowed, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new SearchError('invalid-request', `The ${field} field is not valid.`);
  }
  return value;
}

/** Validate and normalize the body of the search endpoint. */
export function normalizeSearchRequest(payload) {
  if (!isRecord(payload)) {
    throw new SearchError('invalid-request', 'The request body must be a JSON object.');
  }
  const query = normalizeQuery(payload.query);
  const time = normalizeTime(payload.time);
  const workspaceIds = normalizeWorkspaceIds(payload.workspaceIds);
  const content = normalizeEnum(payload.content, CONTENT_KINDS, 'messages', 'content');
  const includeHistorical = normalizeBoolean(payload.includeHistorical, 'includeHistorical');
  const includeSubagents = normalizeBoolean(payload.includeSubagents, 'includeSubagents');
  const limits = normalizeLimits(payload.limits);
  const match = normalizeEnum(payload.match, MATCH_MODES, 'auto', 'match');
  return { query, time, workspaceIds, content, includeHistorical, includeSubagents, limits, match };
}

/** Read a small JSON request body without buffering unbounded data. */
export async function readJsonBody(request, maxBytes = LIMITS.maxBodyBytes) {
  const contentType = request.headers.get('content-type') ?? '';
  if (!CONTENT_TYPE_JSON.test(contentType)) {
    throw new SearchError('invalid-content-type');
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && declared !== undefined) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      throw new SearchError('payload-too-large');
    }
  }
  if (request.body === null || request.body === undefined) {
    throw new SearchError('invalid-request', 'A request body is required.');
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new SearchError('payload-too-large');
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // releasing after cancellation can fail in some Fetch implementations
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    throw new SearchError('invalid-request');
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new SearchError('invalid-json');
  }
  return payload;
}

/** Meta values the client needs to render bounded controls. */
export function limitMetadata() {
  return {
    queryMaxChars: LIMITS.maxQueryChars,
    sessions: {
      min: LIMITS.minSessions,
      max: LIMITS.maxSessions,
      default: LIMITS.defaultSessions,
    },
    hitsPerSession: {
      min: LIMITS.minHitsPerSession,
      max: LIMITS.maxHitsPerSession,
      default: LIMITS.defaultHitsPerSession,
    },
    substringCandidates: LIMITS.substringCandidates,
  };
}
