/** Translate one normalized search request into sessionQuery filter clauses. */

import { EVENT_TYPES_BY_CONTENT } from './constants.js';

/**
 * @param {object} request normalized search request
 * @param {string[]|null} workspacePaths resolved cwd values, or null for all
 * @returns {{sessionFilters: object[], eventFilters: object[]}}
 */
export function buildQueryFilters(request, workspacePaths) {
  const sessionFilters = [];
  const eventFilters = [];

  if (request.time !== null) {
    if (request.time.basis === 'session') {
      sessionFilters.push({ kind: 'created-at', from: request.time.from, to: request.time.to });
    } else {
      eventFilters.push({ kind: 'time', from: request.time.from, to: request.time.to });
    }
  }

  if (workspacePaths !== null) {
    sessionFilters.push({ kind: 'cwd', values: [...workspacePaths] });
  }

  if (!request.includeHistorical) {
    eventFilters.push({ kind: 'surface', values: ['current'] });
  }

  const types = EVENT_TYPES_BY_CONTENT[request.content];
  if (types !== null) {
    eventFilters.push({ kind: 'type', values: [...types] });
  }

  return { sessionFilters, eventFilters };
}
