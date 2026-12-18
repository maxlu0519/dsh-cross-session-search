/** Meta payload: capabilities, limits, defaults and workspace choices. */

import { LIMITS } from './constants.js';
import { limitMetadata } from './validation.js';
import { readWorkspaces } from './workspaces.js';

export function describeMeta(deps) {
  const sessionQuery = deps.getSessionQuery();
  const registry = deps.getWorkspaceRegistry();
  let workspaces = [];
  let workspacesAvailable = true;
  try {
    workspaces = readWorkspaces(registry);
  } catch {
    workspacesAvailable = false;
  }
  return {
    apiVersion: 1,
    capabilities: {
      sessionQuery: Boolean(sessionQuery),
      workspaces: workspacesAvailable,
    },
    limits: limitMetadata(),
    defaults: {
      content: 'messages',
      includeHistorical: false,
      includeSubagents: false,
      match: 'auto',
      limits: {
        sessions: LIMITS.defaultSessions,
        hitsPerSession: LIMITS.defaultHitsPerSession,
      },
    },
    workspaces,
  };
}
