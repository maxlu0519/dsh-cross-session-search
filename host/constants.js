/** Shared, non-secret limits for the cross-session search plugin. */

export const ROUTES = Object.freeze({
  meta: '/api/cross-session-search/meta',
  search: '/api/cross-session-search/search',
});

export const SNIPPET_CODE_POINTS = 240;

export const LIMITS = Object.freeze({
  maxBodyBytes: 32 * 1024,
  maxQueryChars: 200,
  minSessions: 1,
  maxSessions: 50,
  defaultSessions: 8,
  minHitsPerSession: 1,
  maxHitsPerSession: 10,
  defaultHitsPerSession: 3,
  maxWorkspaceIds: 1000,
  maxWorkspaceIdLength: 512,
  indexPageSize: 20,
  indexPageBudget: 8,
  // Literal scans read whole logs; keep this small enough that a fallback
  // remains interruptible and useful without a prebuilt full-text index.
  substringCandidates: 12,
  perSessionConcurrency: 4,
});

export const CONTENT_KINDS = Object.freeze(['messages', 'tools', 'all']);
export const MATCH_MODES = Object.freeze(['auto', 'index', 'substring']);
export const TIME_BASES = Object.freeze(['message', 'session']);

export const CONVERSATION_EVENT_TYPES = Object.freeze(['user/message', 'assistant/message']);
export const TOOL_EVENT_TYPES = Object.freeze(['tool/call', 'tool/result']);
export const EVENT_TYPES_BY_CONTENT = Object.freeze({
  messages: CONVERSATION_EVENT_TYPES,
  tools: Object.freeze([...CONVERSATION_EVENT_TYPES, ...TOOL_EVENT_TYPES]),
  // "all" means no event-type restriction.
  all: null,
});
