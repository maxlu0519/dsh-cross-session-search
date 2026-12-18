/** Pure snippet construction for the literal-text fallback path. */

import { SNIPPET_CODE_POINTS } from './constants.js';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function queryPattern(query) {
  const parts = query.split(' ').filter((part) => part.length > 0).map(escapeRegExp);
  if (parts.length === 0) return null;
  try {
    return new RegExp(parts.join('\\s+'), 'iu');
  } catch {
    return null;
  }
}

/**
 * Build a bounded plain-text excerpt around the first literal hit. Whitespace
 * is collapsed for display; surrogate pairs are never split.
 * @param {string} value full semantic text of one event
 * @param {string} query normalized search query
 * @param {number} [maxCodePoints] total excerpt budget including ellipses
 * @returns {string} plain text, never HTML
 */
export function makeSnippet(value, query, maxCodePoints = SNIPPET_CODE_POINTS) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  const text = source.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(text);
  if (chars.length === 0) return '';
  if (chars.length <= maxCodePoints) return text;

  let matchStart = -1;
  let matchLength = 0;
  const pattern = queryPattern(query);
  if (pattern !== null) {
    const match = pattern.exec(text);
    if (match !== null) {
      matchStart = Array.from(text.slice(0, match.index)).length;
      matchLength = Array.from(match[0]).length;
    }
  }

  const budget = Math.max(1, maxCodePoints - 2);
  if (matchStart < 0 || matchLength === 0) {
    return `${chars.slice(0, budget).join('')}…`;
  }

  // Reserve room for the match (or as much of it as fits) so a tight budget
  // does not push the whole match past the window. Then add up to 80 code
  // points of context before the hit.
  const reserved = Math.min(matchLength, budget);
  const contextBefore = Math.min(80, Math.max(0, budget - reserved));
  const start = Math.max(0, matchStart - contextBefore);
  let end = Math.min(chars.length, start + budget);
  if (end < chars.length && chars[end - 1] === ' ') end -= 1;
  const prefix = start > 0 ? '…' : '';
  const suffix = end < chars.length ? '…' : '';
  return `${prefix}${chars.slice(start, end).join('')}${suffix}`;
}
