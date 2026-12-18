/** Typed errors shared by the Host handlers and their tests. */

const MESSAGES = {
  'aborted': 'The search was cancelled.',
  'auth-required': 'The search service requires an authenticated owner session.',
  'index-disabled': 'Full-text session search is disabled in this deployment.',
  'invalid-content-type': 'Requests must use application/json.',
  'invalid-json': 'The request body is not valid JSON.',
  'invalid-query': 'The search query is not valid.',
  'invalid-request': 'The search request is not valid.',
  'invalid-time-range': 'The time range is not valid.',
  'invalid-workspace': 'The workspace selection is not valid.',
  'invalid-limits': 'The result limits are not valid.',
  'payload-too-large': 'The request body is too large.',
  'query-empty': 'Enter a search term.',
  'query-too-long': 'The search query is too long.',
  'search-failed': 'The search could not be completed.',
  'search-unavailable': 'Session search is unavailable in this deployment.',
  'workspace-empty': 'Select at least one workspace, or switch to all workspaces.',
  'workspace-unknown': 'One or more selected workspaces no longer exist.',
  'workspaces-unavailable': 'Workspace selection is unavailable in this deployment.',
};

const STATUS = {
  'aborted': 499,
  'auth-required': 403,
  'index-disabled': 409,
  'invalid-content-type': 415,
  'invalid-json': 400,
  'invalid-query': 400,
  'invalid-request': 400,
  'invalid-time-range': 400,
  'invalid-workspace': 400,
  'invalid-limits': 400,
  'payload-too-large': 413,
  'query-empty': 400,
  'query-too-long': 400,
  'search-failed': 500,
  'search-unavailable': 503,
  'workspace-empty': 400,
  'workspace-unknown': 400,
  'workspaces-unavailable': 503,
};

export class SearchError extends Error {
  /**
   * @param {string} code stable machine-readable error code
   * @param {string} [message] safe English message used when no client translation exists
   * @param {number} [status] HTTP status
   * @param {object} [details] safe structured details
   */
  constructor(code, message, status, details = {}) {
    super(message ?? MESSAGES[code] ?? 'Search failed.');
    this.name = 'SearchError';
    this.code = code;
    this.status = status ?? STATUS[code] ?? 500;
    this.details = details;
  }
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

export function abortedError() {
  return new SearchError('aborted');
}

/** Convert any thrown value into a safe, mapped error. */
export function toSearchError(error) {
  if (error instanceof SearchError) return error;
  if (isAbortError(error)) return new SearchError('aborted');
  const details = {};
  if (error && typeof error === 'object') {
    if (typeof error.name === 'string' && error.name.length > 0) details.errorName = error.name.slice(0, 120);
    if (typeof error.message === 'string' && error.message.length > 0) {
      details.errorMessage = error.message.slice(0, 500);
    }
  }
  return new SearchError('search-failed', undefined, undefined, details);
}

/** Human-readable default message for a code (English fallback for clients). */
export function messageForCode(code) {
  return MESSAGES[code] ?? 'Search failed.';
}
