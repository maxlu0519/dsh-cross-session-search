/** Workspace registry lookup and Host-side scope resolution. */

import { SearchError } from './errors.js';

/**
 * Read the registry once and return only the fields the UI needs.
 * @param {{list?: Function}|undefined} registry workspace registry service
 */
export function readWorkspaces(registry) {
  if (!registry || typeof registry.list !== 'function') {
    throw new SearchError('workspaces-unavailable');
  }
  let source;
  try {
    source = registry.list();
  } catch {
    throw new SearchError('workspaces-unavailable');
  }
  if (!Array.isArray(source)) throw new SearchError('workspaces-unavailable');
  const workspaces = [];
  for (const workspace of source) {
    if (!workspace || typeof workspace.id !== 'string' || typeof workspace.path !== 'string') continue;
    let sessionCount = 0;
    try {
      if (Array.isArray(workspace.sessionIds)) sessionCount = workspace.sessionIds.length;
    } catch {
      sessionCount = 0;
    }
    workspaces.push({
      id: workspace.id,
      title: typeof workspace.title === 'string' && workspace.title.length > 0 ? workspace.title : workspace.path,
      path: workspace.path,
      sessionCount,
    });
  }
  return workspaces;
}

/**
 * Resolve selected workspace ids to canonical working directories. Unknown ids
 * fail closed: the caller must never widen a searched scope on its own.
 * @param {{list?: Function}|undefined} registry workspace registry service
 * @param {string[]|null} workspaceIds selected ids, or null for all
 * @returns {string[]|null} cwd values, or null when unrestricted
 */
export function resolveWorkspacePaths(registry, workspaceIds) {
  if (workspaceIds === null) return null;
  if (!registry || typeof registry.list !== 'function') {
    throw new SearchError('workspaces-unavailable');
  }
  let workspaces;
  try {
    workspaces = readWorkspaces(registry);
  } catch (error) {
    if (error instanceof SearchError) throw error;
    throw new SearchError('workspaces-unavailable');
  }
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const unknown = workspaceIds.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    throw new SearchError('workspace-unknown', undefined, undefined, { workspaceIds: unknown });
  }
  return [...new Set(workspaceIds.map((id) => byId.get(id).path))];
}
