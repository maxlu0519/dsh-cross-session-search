/* Browser half of @local/cross-session-search. Loaded through the DSH client module loader. */
(function () {
  'use strict';

  const PLUGIN_ID = '@local/cross-session-search';
  const PANEL_ID = 'cross-session-search';
  const NS = 'cross-session-search';
  const API_BASE = 'api/cross-session-search';
  const STORAGE_KEY = 'dsh.cross-session-search.prefs.v1';
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MAX_RECENT = 5;

  const PRESETS = ['any', 'today', '7d', '30d', '90d', 'custom'];
  const TIME_BASES = ['message', 'session'];
  const CONTENT_KINDS = ['messages', 'tools', 'all'];
  const MATCH_MODES = ['auto', 'index', 'substring'];

  const BASE_LIMITS = {
    queryMaxChars: 200,
    sessions: { min: 1, max: 50, default: 8 },
    hitsPerSession: { min: 1, max: 10, default: 3 },
  };

  const STATUS_ERROR_CODES = {
    401: 'auth-required',
    403: 'auth-required',
    404: 'search-unavailable',
    413: 'payload-too-large',
    415: 'invalid-request',
  };

  class UiError extends Error {
    constructor(code, message, details) {
      super(message || code);
      this.name = 'UiError';
      this.code = code;
      this.details = details || {};
    }
  }

  function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  function uniqueStrings(values) {
    const ids = [];
    if (!Array.isArray(values)) return ids;
    for (const value of values) {
      if (typeof value === 'string' && value.length > 0 && !ids.includes(value)) ids.push(value);
    }
    return ids;
  }

  function normalizeQueryText(value) {
    return String(value == null ? '' : value).replace(/\s+/gu, ' ').trim();
  }

  function codePointLength(value) {
    let count = 0;
    for (const _ of value) count += 1;
    return count;
  }

  function defaultPreferences() {
    return {
      version: 1,
      time: { preset: 'any', from: null, to: null, basis: 'message' },
      workspaces: { mode: 'all', ids: [] },
      limits: { sessions: BASE_LIMITS.sessions.default, hitsPerSession: BASE_LIMITS.hitsPerSession.default },
      content: { kind: 'messages', includeHistorical: false, includeSubagents: false },
      match: 'auto',
    };
  }

  function preferencesToDraft(preferences) {
    return {
      time: {
        preset: preferences.time.preset,
        from: preferences.time.from,
        to: preferences.time.to,
        basis: preferences.time.basis,
      },
      workspaces: {
        mode: preferences.workspaces.mode,
        ids: [...preferences.workspaces.ids],
      },
      limits: {
        sessions: String(preferences.limits.sessions),
        hitsPerSession: String(preferences.limits.hitsPerSession),
      },
      content: { ...preferences.content },
      match: preferences.match,
    };
  }

  function pad2(value) {
    return value < 10 ? `0${value}` : String(value);
  }

  function parseYmd(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (match === null) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year < 1970 || year > 9999) return null;
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return { year, month, day, start: date.getTime() };
  }

  function localDateString(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function startOfLocalDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  }

  function addLocalDays(dateString, amount) {
    const parsed = parseYmd(dateString);
    if (parsed === null) return dateString;
    return localDateString(new Date(parsed.year, parsed.month - 1, parsed.day + amount));
  }

  function parseCount(value) {
    const text = typeof value === 'number' ? String(value) : String(value == null ? '' : value).trim();
    if (!/^\d+$/.test(text)) return null;
    const number = Number(text);
    return Number.isSafeInteger(number) ? number : null;
  }

  function normalizeHostLimits(raw) {
    const base = BASE_LIMITS;
    if (!isRecord(raw)) return base;
    const pick = (source, fallback) => {
      if (!isRecord(source)) return fallback;
      const { min, max, default: fallbackDefault } = source;
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || !Number.isSafeInteger(fallbackDefault)) return fallback;
      if (min < 1 || min > max || fallbackDefault < min || fallbackDefault > max) return fallback;
      return { min, max, default: fallbackDefault };
    };
    const queryMaxChars = Number.isSafeInteger(raw.queryMaxChars) && raw.queryMaxChars > 0 ? raw.queryMaxChars : base.queryMaxChars;
    return {
      queryMaxChars,
      sessions: pick(raw.sessions, base.sessions),
      hitsPerSession: pick(raw.hitsPerSession, base.hitsPerSession),
    };
  }

  /**
   * Validate a draft or stored preference object. Returns translation keys in
   * errors so the form can render them in the active locale.
   */
  function coercePreferencesDraft(draftSource, limits) {
    const activeLimits = limits || BASE_LIMITS;
    const source = isRecord(draftSource) ? draftSource : {};
    const time = isRecord(source.time) ? source.time : {};
    const workspace = isRecord(source.workspaces) ? source.workspaces : {};
    const rawLimits = isRecord(source.limits) ? source.limits : {};
    const content = isRecord(source.content) ? source.content : {};
    const errors = {};

    const preset = PRESETS.includes(time.preset) ? time.preset : null;
    const basis = TIME_BASES.includes(time.basis) ? time.basis : null;
    if (preset === null || basis === null) errors.time = 'settings.errorTime';
    const from = typeof time.from === 'string' ? time.from : null;
    const to = typeof time.to === 'string' ? time.to : null;
    if (preset === 'custom') {
      const start = parseYmd(from);
      const end = parseYmd(to);
      if (start === null || end === null || start.start > end.start) errors.time = 'settings.errorTime';
    }

    const mode = workspace.mode === 'all' || workspace.mode === 'selected' ? workspace.mode : null;
    if (mode === null) errors.workspaces = 'settings.errorWorkspaces';
    const ids = uniqueStrings(workspace.ids);
    if (mode === 'selected' && ids.length === 0) errors.workspaces = 'settings.errorWorkspaces';

    const sessions = parseCount(rawLimits.sessions);
    const hitsPerSession = parseCount(rawLimits.hitsPerSession);
    if (
      sessions === null
      || sessions < activeLimits.sessions.min
      || sessions > activeLimits.sessions.max
    ) errors.sessions = 'settings.errorSessions';
    if (
      hitsPerSession === null
      || hitsPerSession < activeLimits.hitsPerSession.min
      || hitsPerSession > activeLimits.hitsPerSession.max
    ) errors.hitsPerSession = 'settings.errorHits';

    const kind = CONTENT_KINDS.includes(content.kind) ? content.kind : null;
    if (kind === null) errors.content = 'settings.errorGeneral';
    const match = MATCH_MODES.includes(source.match) ? source.match : null;
    if (match === null) errors.match = 'settings.errorGeneral';

    if (Object.keys(errors).length > 0) return { ok: false, errors, prefs: null };
    return {
      ok: true,
      errors: {},
      prefs: {
        version: 1,
        time: {
          preset,
          from: typeof from === 'string' ? from : null,
          to: typeof to === 'string' ? to : null,
          basis,
        },
        workspaces: { mode, ids },
        limits: { sessions, hitsPerSession },
        content: {
          kind,
          includeHistorical: content.includeHistorical === true,
          includeSubagents: content.includeSubagents === true,
        },
        match,
      },
    };
  }

  function readStoredPreferences(storage) {
    const fallback = defaultPreferences();
    if (storage === null) return { prefs: fallback, persistence: 'memory' };
    let text;
    try {
      text = storage.getItem(STORAGE_KEY);
    } catch {
      return { prefs: fallback, persistence: 'memory' };
    }
    if (text === null) return { prefs: fallback, persistence: 'ok' };
    try {
      const raw = JSON.parse(text);
      if (!isRecord(raw) || raw.version !== 1) return { prefs: fallback, persistence: 'repaired' };
      const result = coercePreferencesDraft(raw, BASE_LIMITS);
      if (!result.ok) return { prefs: fallback, persistence: 'repaired' };
      return { prefs: result.prefs, persistence: 'ok' };
    } catch {
      return { prefs: fallback, persistence: 'repaired' };
    }
  }

  function writeStoredPreferences(storage, preferences) {
    if (storage === null) return false;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(preferences));
      return true;
    } catch {
      return false;
    }
  }

  function getLocalStorage() {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  }

  function buildTimeRange(preferences, now) {
    const { preset, basis } = preferences.time;
    if (preset === 'any') return null;
    if (preset === 'today') {
      return { from: startOfLocalDay(new Date(now)), to: now, basis };
    }
    if (preset === '7d' || preset === '30d' || preset === '90d') {
      const days = preset === '7d' ? 7 : preset === '30d' ? 30 : 90;
      return { from: now - days * DAY_MS, to: now, basis };
    }
    if (preset === 'custom') {
      const start = parseYmd(preferences.time.from);
      const end = parseYmd(preferences.time.to);
      if (start === null || end === null || start.start > end.start) {
        throw new UiError('invalid-time-range');
      }
      const endOfDay = new Date(end.year, end.month - 1, end.day + 1).getTime() - 1;
      return { from: start.start, to: endOfDay, basis };
    }
    throw new UiError('invalid-time-range');
  }

  function buildSearchRequest(preferences, query, now) {
    const time = buildTimeRange(preferences, now);
    const request = {
      query,
      workspaceIds: preferences.workspaces.mode === 'all' ? null : [...preferences.workspaces.ids],
      content: preferences.content.kind,
      includeHistorical: preferences.content.includeHistorical === true,
      includeSubagents: preferences.content.includeSubagents === true,
      limits: {
        sessions: preferences.limits.sessions,
        hitsPerSession: preferences.limits.hitsPerSession,
      },
      match: preferences.match,
    };
    if (time !== null) request.time = time;
    return request;
  }

  async function apiRequest(endpoint, payload, signal) {
    let response;
    try {
      response = await fetch(`${API_BASE}/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload == null ? {} : payload),
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      throw new UiError('network');
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok || body === null || body.ok !== true) {
      const code = (body && body.error && body.error.code) || STATUS_ERROR_CODES[response.status] || 'search-failed';
      const message = (body && body.error && body.error.message) || 'Search failed.';
      const details = (body && body.error && body.error.details) || {};
      throw new UiError(code, message, details);
    }
    return body.value;
  }

  function createStore(initial) {
    let state = initial;
    const listeners = new Set();
    return {
      getState: () => state,
      setState: (patch) => {
        const next = typeof patch === 'function' ? patch(state) : { ...state, ...patch };
        if (next === state) return;
        state = next;
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // A subscriber must not break other subscribers.
          }
        }
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }

  function recentWith(recent, query) {
    const next = [query, ...recent.filter((item) => item !== query)];
    return next.slice(0, MAX_RECENT);
  }

  class SearchController {
    constructor() {
      this.storage = getLocalStorage();
      const stored = readStoredPreferences(this.storage);
      this.prefsStore = createStore({ prefs: stored.prefs, persistence: stored.persistence });
      this.metaStore = createStore({
        status: 'idle',
        capabilities: null,
        workspaces: [],
        limits: BASE_LIMITS,
        defaults: null,
        error: null,
      });
      this.searchStore = createStore({
        input: '',
        status: 'idle',
        pendingQuery: '',
        result: null,
        error: null,
        lastQuery: '',
        recent: [],
        lastRunAt: 0,
      });
      this.runId = 0;
      this.runAbort = null;
      this.metaRun = 0;
      this.metaAbort = null;
      this.metaPromise = null;
      this.disposed = false;
    }

    start() {
      void this.loadMeta();
    }

    dispose() {
      this.disposed = true;
      this.runId += 1;
      this.metaRun += 1;
      if (this.runAbort) this.runAbort.abort();
      if (this.metaAbort) this.metaAbort.abort();
      this.runAbort = null;
      this.metaAbort = null;
    }

    loadMeta(force) {
      if (this.disposed) return Promise.resolve();
      if (this.metaPromise !== null && !force) return this.metaPromise;
      if (force && this.metaAbort !== null) this.metaAbort.abort();
      const run = ++this.metaRun;
      const abort = new AbortController();
      this.metaAbort = abort;
      this.metaStore.setState({ status: 'loading', error: null });
      const promise = (async () => {
        try {
          const value = await apiRequest('meta', {}, abort.signal);
          if (this.disposed || run !== this.metaRun) return;
          const workspaces = Array.isArray(value && value.workspaces)
            ? value.workspaces
              .filter((workspace) => isRecord(workspace) && typeof workspace.id === 'string' && typeof workspace.path === 'string')
              .map((workspace) => ({
                id: workspace.id,
                title: typeof workspace.title === 'string' && workspace.title.length > 0 ? workspace.title : workspace.path,
                path: workspace.path,
                sessionCount: Number.isSafeInteger(workspace.sessionCount) ? workspace.sessionCount : 0,
              }))
            : [];
          this.metaStore.setState({
            status: 'ready',
            capabilities: isRecord(value && value.capabilities)
              ? value.capabilities
              : { sessionQuery: false, workspaces: false },
            workspaces,
            limits: normalizeHostLimits(value && value.limits),
            defaults: value && value.defaults ? value.defaults : null,
            error: null,
          });
        } catch (error) {
          if (abort.signal.aborted || this.disposed || run !== this.metaRun) return;
          const mapped = error instanceof UiError ? error : new UiError('network');
          this.metaStore.setState({
            status: 'error',
            error: { code: mapped.code, message: mapped.message },
          });
        } finally {
          if (this.metaAbort === abort) this.metaAbort = null;
          if (this.metaPromise === promise) this.metaPromise = null;
        }
      })();
      this.metaPromise = promise;
      return promise;
    }

    setInput(value) {
      const next = String(value == null ? '' : value);
      const normalized = normalizeQueryText(next);
      if (normalized.length === 0) {
        if (this.runAbort !== null) this.runAbort.abort();
        this.runAbort = null;
        this.runId += 1;
        this.searchStore.setState((state) => ({
          ...state,
          input: next,
          status: 'idle',
          pendingQuery: '',
          result: null,
          error: null,
          lastQuery: '',
        }));
        return;
      }
      this.searchStore.setState({ input: next });
    }

    useQuery(query) {
      this.setInput(query);
      this.search();
    }

    cancel() {
      if (this.runAbort !== null) this.runAbort.abort();
      this.runAbort = null;
      this.runId += 1;
      this.searchStore.setState((state) => ({
        ...state,
        status: state.lastQuery.length > 0 ? 'cancelled' : 'idle',
        pendingQuery: '',
        result: null,
        error: null,
      }));
    }

    retry() {
      this.search();
    }

    savePreferencesDraft(draft) {
      const limits = this.metaStore.getState().limits || BASE_LIMITS;
      const result = coercePreferencesDraft(draft, limits);
      if (!result.ok) return { ok: false, errors: result.errors };
      const persisted = writeStoredPreferences(this.storage, result.prefs);
      this.prefsStore.setState({ prefs: result.prefs, persistence: persisted ? 'ok' : 'memory' });
      if (normalizeQueryText(this.searchStore.getState().input).length > 0) this.search();
      return { ok: true, persisted };
    }

    search() {
      if (this.disposed) return;
      const input = this.searchStore.getState().input;
      const query = normalizeQueryText(input);
      if (query.length === 0) return;
      this.runId += 1;
      const runId = this.runId;
      if (this.runAbort !== null) this.runAbort.abort();
      const abort = new AbortController();
      this.runAbort = abort;

      let request;
      try {
        request = buildSearchRequest(this.prefsStore.getState().prefs, query, Date.now());
      } catch (error) {
        const mapped = error instanceof UiError ? error : new UiError('search-failed');
        this.searchStore.setState((state) => ({
          ...state,
          status: 'error',
          lastQuery: query,
          pendingQuery: '',
          result: null,
          error: { code: mapped.code, message: mapped.message, details: mapped.details },
        }));
        this.runAbort = null;
        return;
      }

      this.searchStore.setState({ status: 'loading', pendingQuery: query, result: null, error: null, lastQuery: query });
      (async () => {
        try {
          const value = await apiRequest('search', request, abort.signal);
          if (this.disposed || runId !== this.runId) return;
          this.runAbort = null;
          this.searchStore.setState((state) => ({
            ...state,
            status: 'success',
            pendingQuery: '',
            result: value,
            error: null,
            lastRunAt: Date.now(),
            recent: recentWith(state.recent, query),
          }));
        } catch (error) {
          if (abort.signal.aborted) return;
          if (this.disposed || runId !== this.runId) return;
          this.runAbort = null;
          const mapped = error instanceof UiError ? error : new UiError('network');
          this.searchStore.setState((state) => ({
            ...state,
            status: 'error',
            pendingQuery: '',
            result: null,
            error: { code: mapped.code, message: mapped.message, details: mapped.details },
            recent: recentWith(state.recent, query),
          }));
        }
      })();
    }
  }

  const INTL_LOCALE = Object.freeze({
    zh: 'zh-CN', en: 'en-US', ja: 'ja-JP', es: 'es-ES', fr: 'fr-FR',
    de: 'de-DE', ru: 'ru-RU', pt: 'pt-BR',
  });
  const dateFormatters = new Map();

  function localeTag(localeId) {
    return INTL_LOCALE[localeId] || localeId || 'en';
  }

  function formatEventTime(timeMs, localeId) {
    const date = new Date(timeMs);
    if (Number.isNaN(date.getTime())) return '';
    const tag = localeTag(localeId);
    let formatter = dateFormatters.get(tag);
    if (!formatter) {
      try {
        formatter = new Intl.DateTimeFormat(tag, {
          year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        });
      } catch {
        formatter = new Intl.DateTimeFormat('en-US', {
          year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        });
      }
      dateFormatters.set(tag, formatter);
    }
    return formatter.format(date);
  }

  function isoTime(timeMs) {
    const date = new Date(timeMs);
    if (Number.isNaN(date.getTime())) return undefined;
    return date.toISOString();
  }

  function basename(path) {
    if (typeof path !== 'string' || path.length === 0) return '';
    const parts = path.split(/[\\/]+/u).filter((part) => part.length > 0);
    return parts.length > 0 ? parts[parts.length - 1] : path;
  }

  function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function highlightSegments(text, query, mode) {
    const source = typeof text === 'string' ? text : '';
    if (source.length === 0 || typeof query !== 'string' || query.length === 0) {
      return [{ text: source, hit: false }];
    }
    const terms = mode === 'substring' ? [query] : query.split(/\s+/u).filter(Boolean);
    const ranges = [];
    for (const term of terms) {
      let pattern;
      try {
        pattern = new RegExp(escapeRegExp(term), 'giu');
      } catch {
        continue;
      }
      let guard = 0;
      let match;
      while ((match = pattern.exec(source)) !== null) {
        if (match[0].length === 0) {
          pattern.lastIndex += 1;
          continue;
        }
        ranges.push([match.index, match.index + match[0].length]);
        guard += 1;
        if (guard > 500) break;
      }
    }
    if (ranges.length === 0) return [{ text: source, hit: false }];
    ranges.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    const merged = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push([range[0], range[1]]);
    }
    const segments = [];
    let cursor = 0;
    for (const [start, end] of merged) {
      if (start > cursor) segments.push({ text: source.slice(cursor, start), hit: false });
      segments.push({ text: source.slice(start, end), hit: true });
      cursor = end;
    }
    if (cursor < source.length) segments.push({ text: source.slice(cursor), hit: false });
    return segments;
  }

  const DICTIONARIES = {
    en: {
      'panel.label': 'Cross-session search',
      'panel.heading': 'Cross-session search',
      'panel.subtitle': 'Search message content across all sessions.',
      'search.label': 'Search all sessions',
      'search.placeholder': 'Search all sessions…',
      'search.submit': 'Search',
      'search.clear': 'Clear search',
      'search.initialTitle': 'Find something from an earlier session',
      'search.initialBody': 'Search message content across sessions. Use the filters to narrow results by time, workspace, and how many matches you see.',
      'search.recentTitle': 'Recent searches',
      'hint.typeMore': 'Keep typing to search as you go, or press Enter to search now.',
      'hint.pressEnter': 'Press Enter to search.',
      'status.loading': 'Searching…',
      'status.loadingFor': 'Searching for “{query}”…',
      'status.slowHint': 'If full-text search is off, this can take a while and only checks a limited number of candidate sessions.',
      'status.cancel': 'Cancel',
      'status.cancelledTitle': 'Search cancelled',
      'status.cancelledBody': 'Your query is still here. Search again when you are ready.',
      'status.retry': 'Search again',
      'status.refresh': 'Refresh',
      'status.resultSummary': 'Showing {sessions} sessions and {hits} matches.',
      'status.moreSessions': 'There may be more matching sessions than shown.',
      'status.moreHits': 'More matches exist in this session.',
      'status.cardWarning': 'Some matches in this session could not be loaded.',
      'status.liveLoading': 'Searching for {query}.',
      'status.liveResults': 'Showing {sessions} sessions and {hits} matches.',
      'status.liveError': 'The search failed.',
      'status.liveCancelled': 'Search cancelled.',
      'empty.title': 'No matches found',
      'empty.body': 'Try a different phrase, widen the time range, or include more workspaces.',
      'empty.openSettings': 'Adjust search settings',
      'error.title': 'Search failed',
      'error.retry': 'Try again',
      'error.openSettings': 'Open search settings',
      'error.auth-required': 'Your DSH session is no longer authenticated. Reload the page and sign in again.',
      'error.index-disabled': 'Full-text search is disabled here. Open search settings and choose Automatic or Text contains.',
      'error.invalid-content-type': 'The search request was rejected. Reload the page and try again.',
      'error.invalid-json': 'The search request could not be read. Reload the page and try again.',
      'error.invalid-query': 'The search term could not be used. Try a different phrase.',
      'error.invalid-request': 'Some search options were not valid. Check your search settings and try again.',
      'error.invalid-time-range': 'The time range is not valid. Check your search settings.',
      'error.invalid-workspace': 'The workspace selection is not valid. Check your search settings.',
      'error.invalid-limits': 'The display limits are not valid. Check your search settings.',
      'error.network': 'The search service could not be reached. Check that DSH is running and try again.',
      'error.payload-too-large': 'The search request was too large. Try a shorter search.',
      'error.query-empty': 'Enter a search term.',
      'error.query-too-long': 'The search term is too long.',
      'error.search-failed': 'The search could not be completed. Try again.',
      'error.search-unavailable': 'Session search is not available in this deployment.',
      'error.workspace-empty': 'Select at least one workspace, or choose all workspaces.',
      'error.workspace-unknown': 'One or more selected workspaces no longer exist. Check your search settings.',
      'error.workspaces-unavailable': 'Workspaces are not available in this deployment. Choose all workspaces.',
      'error.aborted': 'The search was cancelled.',
      'notice.fallbackIndexEmpty': 'The indexed search found nothing, so the search was retried as a literal text scan.',
      'notice.fallbackIndexDisabled': 'Full-text search is off, so a literal text scan was used.',
      'notice.fallbackIndexUnavailable': 'The indexed search is unavailable, so a literal text scan was used.',
      'notice.substringMode': 'Text-contains matching is slower and checks a limited number of sessions.',
      'notice.substringCoverage': 'Checked {scanned} of {candidates} candidate sessions.',
      'notice.substringTruncated': 'Some candidate sessions were not checked. Narrow the time or workspace range for better coverage.',
      'notice.substringFailed': '{n} sessions could not be read.',
      'notice.openFailed': 'The session could not be opened.',
      'notice.openedParent': 'The subagent session could not be opened directly. Its parent session was opened instead.',
      'notice.unarchiveFailed': 'The session could not be unarchived.',
      'notice.dismiss': 'Dismiss',
      'meta.searchUnavailable': 'Session search is not available in this deployment.',
      'role.user': 'You',
      'role.assistant': 'Assistant',
      'role.tool': 'Tool',
      'role.other': 'Message',
      'badge.history': 'Earlier version',
      'badge.archived': 'Archived',
      'badge.subagent': 'Subagent',
      'session.untitled': 'Untitled session',
      'meta.noWorkspace': 'No workspace',
      'open.session': 'Open session',
      'open.unarchive': 'Unarchive and open',
      'open.parent': 'Open parent session',
      'results.region': 'Search results',
      'result.noPreview': '(No preview)',
      'summary.time.any': 'Any time',
      'summary.time.today': 'Today',
      'summary.time.7d': 'Last 7 days',
      'summary.time.30d': 'Last 30 days',
      'summary.time.90d': 'Last 90 days',
      'summary.time.custom': 'Custom dates',
      'summary.time.customRange': '{from} to {to}',
      'summary.timeBasisSession': 'By session creation time',
      'summary.workspacesAll': 'All workspaces',
      'summary.workspacesSelected': 'Selected workspaces: {n}',
      'summary.limits': '{sessions} sessions · {hits} each',
      'summary.content.tools': 'Includes tool messages',
      'summary.content.all': 'All content types',
      'summary.historical': 'Includes earlier versions',
      'summary.subagents': 'Includes subagents',
      'summary.match.index': 'Index only',
      'summary.match.substring': 'Text contains',
      'summary.edit': 'Edit',
      'settings.title': 'Search settings',
      'settings.open': 'Open search settings',
      'settings.close': 'Close search settings',
      'settings.pageIntro': 'Choose what this plugin searches and how many results it shows. Preferences are stored in this browser.',
      'settings.tablist': 'Settings detail level',
      'settings.tab.simple': 'Simple',
      'settings.tab.detailed': 'Detailed',
      'settings.scopeTitle': 'Search scope',
      'settings.resultsTitle': 'Results',
      'settings.detailTitle': 'Detailed options',
      'settings.timeRange': 'Time range',
      'settings.customFrom': 'Start date',
      'settings.customTo': 'End date',
      'settings.timeBasis': 'Time applies to',
      'settings.basis.message': 'Message time',
      'settings.basis.session': 'Session creation time',
      'settings.timeBasisHint': 'Only used when a time range is set.',
      'settings.workspaces': 'Workspaces',
      'settings.workspacesModeLegend': 'Workspace scope',
      'settings.workspacesAll': 'All workspaces',
      'settings.workspacesSelected': 'Selected workspaces',
      'settings.workspacesAllHint': 'Includes sessions that are not in a workspace.',
      'settings.workspacesSelectedHint': 'Only searches sessions in the workspaces you choose.',
      'settings.workspacesGroupLabel': 'Choose workspaces',
      'settings.workspacesSearch': 'Filter workspaces',
      'settings.workspacesSelectAll': 'Select shown',
      'settings.workspacesClearAll': 'Clear',
      'settings.workspacesRefresh': 'Refresh',
      'settings.workspacesLoading': 'Loading workspaces…',
      'settings.workspacesUnavailable': 'Workspaces could not be loaded.',
      'settings.workspacesEmpty': 'No workspaces are registered.',
      'settings.workspacesNoMatch': 'No workspaces match that filter.',
      'settings.workspacesSessionCount': '{n} sessions',
      'settings.workspacesUnknown': 'Unavailable workspace: {id}',
      'settings.sessions': 'Sessions shown',
      'settings.hits': 'Matches per session',
      'settings.sessionsHint': 'Between {min} and {max}. Additional matching sessions are not shown.',
      'settings.hitsHint': 'Between {min} and {max}. Additional matches in a session are not shown.',
      'settings.content': 'Content included',
      'settings.content.messages': 'Conversation messages',
      'settings.content.tools': 'Conversation and tool messages',
      'settings.content.all': 'All content types',
      'settings.includeHistorical': 'Include compacted or replaced history',
      'settings.includeHistoricalHint': 'Searches earlier versions of messages that are no longer current.',
      'settings.includeSubagents': 'Include subagent sessions',
      'settings.includeSubagentsHint': 'Adds work done by subagents. These results may repeat their parent session.',
      'settings.match': 'Matching',
      'settings.match.auto': 'Automatic',
      'settings.match.index': 'Indexed search only',
      'settings.match.substring': 'Text contains (slower)',
      'settings.matchHint.auto': 'Uses indexed search when available. Otherwise checks a limited number of recent candidate sessions for the literal text.',
      'settings.matchHint.index': 'Only uses full-text search. It does not fall back when the index is disabled or finds nothing.',
      'settings.matchHint.substring': 'Finds the phrase anywhere in the text, including parts of longer words. Checks a limited number of candidate sessions, so it is slower and may be incomplete.',
      'settings.advancedSummaryLabel': 'Also in effect:',
      'settings.advancedDefaults': 'Default advanced options.',
      'settings.save': 'Save',
      'settings.cancel': 'Cancel',
      'settings.reset': 'Restore defaults',
      'settings.saved': 'Saved.',
      'settings.resetNotice': 'Defaults loaded. Select Save to apply them.',
      'settings.appliedNotSaved': 'Applied for now, but this browser is not allowing settings to be saved.',
      'settings.persistenceMemory': 'This browser is not allowing settings to be saved. Changes will be lost when you reload.',
      'settings.repaired': 'Saved settings could not be read and were reset to defaults.',
      'settings.errorTime': 'Choose valid dates. The start date must not be after the end date.',
      'settings.errorWorkspaces': 'Select at least one workspace, or choose all workspaces.',
      'settings.errorSessions': 'Enter a whole number from {min} to {max}.',
      'settings.errorHits': 'Enter a whole number from {min} to {max}.',
      'settings.errorGeneral': 'One of the options is not valid. Check your settings and try again.',
    },
    zh: {
      'panel.label': '跨会话搜索',
      'panel.heading': '跨会话搜索',
      'panel.subtitle': '在所有历史会话的消息内容中查找。',
      'search.label': '搜索所有会话',
      'search.placeholder': '搜索所有会话中的内容…',
      'search.submit': '搜索',
      'search.clear': '清空搜索',
      'search.initialTitle': '找回之前会话里的内容',
      'search.initialBody': '跨会话搜索消息内容。可以用筛选条件按时间、工作区或显示数量缩小范围。',
      'search.recentTitle': '最近搜索',
      'hint.typeMore': '继续输入即可自动搜索，也可以按 Enter 立即搜索。',
      'hint.pressEnter': '按 Enter 搜索。',
      'status.loading': '搜索中…',
      'status.loadingFor': '正在搜索“{query}”…',
      'status.slowHint': '如果全文索引未开启，搜索可能较慢，并且只检查有限数量的候选会话。',
      'status.cancel': '取消',
      'status.cancelledTitle': '已取消搜索',
      'status.cancelledBody': '搜索词还在。准备好后可以重新搜索。',
      'status.retry': '重新搜索',
      'status.refresh': '刷新',
      'status.resultSummary': '已显示 {sessions} 个会话、{hits} 条匹配。',
      'status.moreSessions': '可能还有更多匹配会话未显示。',
      'status.moreHits': '这个会话里还有更多匹配。',
      'status.cardWarning': '这个会话的部分匹配未能加载。',
      'status.liveLoading': '正在搜索 {query}。',
      'status.liveResults': '已显示 {sessions} 个会话、{hits} 条匹配。',
      'status.liveError': '搜索失败。',
      'status.liveCancelled': '已取消搜索。',
      'empty.title': '没有找到匹配',
      'empty.body': '换个说法，放宽时间范围，或选择更多工作区试试。',
      'empty.openSettings': '调整搜索设置',
      'error.title': '搜索失败',
      'error.retry': '重试',
      'error.openSettings': '打开搜索设置',
      'error.auth-required': '当前 DSH 会话已失效，请刷新页面并重新登录。',
      'error.index-disabled': '此部署已关闭全文索引。请打开搜索设置，选择“自动”或“文本包含”。',
      'error.invalid-content-type': '搜索请求被拒绝，请刷新页面后重试。',
      'error.invalid-json': '无法读取搜索请求，请刷新页面后重试。',
      'error.invalid-query': '这个搜索词无法使用，请换一个说法。',
      'error.invalid-request': '部分搜索选项无效，请检查搜索设置后重试。',
      'error.invalid-time-range': '时间范围无效，请检查搜索设置。',
      'error.invalid-workspace': '工作区选择无效，请检查搜索设置。',
      'error.invalid-limits': '显示条数无效，请检查搜索设置。',
      'error.network': '无法连接搜索服务。请确认 DSH 正在运行后重试。',
      'error.payload-too-large': '搜索请求过大，请缩短搜索词后重试。',
      'error.query-empty': '请输入搜索词。',
      'error.query-too-long': '搜索词太长了。',
      'error.search-failed': '搜索未能完成，请重试。',
      'error.search-unavailable': '当前部署没有可用的会话搜索服务。',
      'error.workspace-empty': '请至少选择一个工作区，或选择全部工作区。',
      'error.workspace-unknown': '部分已选工作区不存在了，请检查搜索设置。',
      'error.workspaces-unavailable': '当前部署无法读取工作区列表，请选择全部工作区。',
      'error.aborted': '搜索已取消。',
      'notice.fallbackIndexEmpty': '全文索引没有找到结果，已改用文本包含匹配。',
      'notice.fallbackIndexDisabled': '全文索引未开启，已使用文本包含匹配。',
      'notice.fallbackIndexUnavailable': '全文索引不可用，已使用文本包含匹配。',
      'notice.substringMode': '文本包含匹配较慢，只会检查有限数量的会话。',
      'notice.substringCoverage': '已检查 {candidates} 个候选会话中的 {scanned} 个。',
      'notice.substringTruncated': '还有候选会话没有检查。收窄时间或工作区范围可以提高覆盖率。',
      'notice.substringFailed': '{n} 个会话无法读取。',
      'notice.openFailed': '无法打开这个会话。',
      'notice.openedParent': '无法直接打开这个子代理会话，已改为打开所属主会话。',
      'notice.unarchiveFailed': '无法取消归档这个会话。',
      'notice.dismiss': '关闭提示',
      'meta.searchUnavailable': '当前部署没有可用的会话搜索服务。',
      'role.user': '你',
      'role.assistant': '助手',
      'role.tool': '工具',
      'role.other': '消息',
      'badge.history': '历史版本',
      'badge.archived': '已归档',
      'badge.subagent': '子代理',
      'session.untitled': '未命名会话',
      'meta.noWorkspace': '未归属工作区',
      'open.session': '打开会话',
      'open.unarchive': '取消归档并打开',
      'open.parent': '打开所属主会话',
      'results.region': '搜索结果',
      'result.noPreview': '（无预览）',
      'summary.time.any': '不限时间',
      'summary.time.today': '今天',
      'summary.time.7d': '最近 7 天',
      'summary.time.30d': '最近 30 天',
      'summary.time.90d': '最近 90 天',
      'summary.time.custom': '自定义日期',
      'summary.time.customRange': '{from} 至 {to}',
      'summary.timeBasisSession': '按会话创建时间',
      'summary.workspacesAll': '全部工作区',
      'summary.workspacesSelected': '已选 {n} 个工作区',
      'summary.limits': '最多 {sessions} 个会话 · 每会话 {hits} 条',
      'summary.content.tools': '含工具消息',
      'summary.content.all': '全部内容类型',
      'summary.historical': '含历史版本',
      'summary.subagents': '含子代理会话',
      'summary.match.index': '仅全文索引',
      'summary.match.substring': '文本包含',
      'summary.edit': '编辑',
      'settings.title': '搜索设置',
      'settings.open': '打开搜索设置',
      'settings.close': '关闭搜索设置',
      'settings.pageIntro': '设置这个插件搜索什么内容、显示多少结果。偏好保存在当前浏览器中。',
      'settings.tablist': '设置详细程度',
      'settings.tab.simple': '简洁',
      'settings.tab.detailed': '详细',
      'settings.scopeTitle': '搜索范围',
      'settings.resultsTitle': '显示条数',
      'settings.detailTitle': '详细选项',
      'settings.timeRange': '时间范围',
      'settings.customFrom': '开始日期',
      'settings.customTo': '结束日期',
      'settings.timeBasis': '时间依据',
      'settings.basis.message': '消息时间',
      'settings.basis.session': '会话创建时间',
      'settings.timeBasisHint': '仅在设置了时间范围时生效。',
      'settings.workspaces': '工作区范围',
      'settings.workspacesModeLegend': '工作区范围',
      'settings.workspacesAll': '全部工作区',
      'settings.workspacesSelected': '选择工作区',
      'settings.workspacesAllHint': '包括不属于任何工作区的会话。',
      'settings.workspacesSelectedHint': '只搜索所选工作区里的会话。',
      'settings.workspacesGroupLabel': '选择工作区',
      'settings.workspacesSearch': '筛选工作区',
      'settings.workspacesSelectAll': '全选当前列表',
      'settings.workspacesClearAll': '清空',
      'settings.workspacesRefresh': '刷新',
      'settings.workspacesLoading': '正在加载工作区…',
      'settings.workspacesUnavailable': '无法加载工作区列表。',
      'settings.workspacesEmpty': '还没有注册工作区。',
      'settings.workspacesNoMatch': '没有符合筛选条件的工作区。',
      'settings.workspacesSessionCount': '{n} 个会话',
      'settings.workspacesUnknown': '不可用的工作区：{id}',
      'settings.sessions': '显示会话上限',
      'settings.hits': '每个会话显示上限',
      'settings.sessionsHint': '范围 {min}–{max}。超出上限的匹配会话不会显示。',
      'settings.hitsHint': '范围 {min}–{max}。超出上限的匹配内容不会显示。',
      'settings.content': '搜索内容',
      'settings.content.messages': '仅对话消息',
      'settings.content.tools': '对话和工具消息',
      'settings.content.all': '全部内容类型',
      'settings.includeHistorical': '包含已压缩或替换的历史内容',
      'settings.includeHistoricalHint': '同时搜索已经不在当前消息中的旧版本内容。',
      'settings.includeSubagents': '包含子代理会话',
      'settings.includeSubagentsHint': '会加入子代理的工作内容，可能与主会话中的结果重复。',
      'settings.match': '匹配方式',
      'settings.match.auto': '自动',
      'settings.match.index': '仅全文索引',
      'settings.match.substring': '文本包含（较慢）',
      'settings.matchHint.auto': '有全文索引时用索引；没有索引时，改为在有限数量的最近候选会话中做文本包含匹配。',
      'settings.matchHint.index': '只使用全文索引；索引未开启或没有结果时，不做其他尝试。',
      'settings.matchHint.substring': '按原样在文本中查找，可以命中长词中的一部分。只检查有限数量的候选会话，速度较慢，结果可能不完整。',
      'settings.advancedSummaryLabel': '同时生效的详细设置：',
      'settings.advancedDefaults': '详细设置均为默认值。',
      'settings.save': '保存',
      'settings.cancel': '取消',
      'settings.reset': '恢复默认',
      'settings.saved': '已保存。',
      'settings.resetNotice': '已填入默认值，点击保存后生效。',
      'settings.appliedNotSaved': '已临时应用，但此浏览器无法保存设置。',
      'settings.persistenceMemory': '此浏览器无法保存设置，刷新后更改会丢失。',
      'settings.repaired': '已保存的设置无法读取，已恢复默认值。',
      'settings.errorTime': '请选择有效日期，且开始日期不能晚于结束日期。',
      'settings.errorWorkspaces': '请至少选择一个工作区，或改选全部工作区。',
      'settings.errorSessions': '请输入 {min} 到 {max} 之间的整数。',
      'settings.errorHits': '请输入 {min} 到 {max} 之间的整数。',
      'settings.errorGeneral': '有一个选项无效，请检查设置后重试。',
    },
  };

  const CSS = `
    .dsh-ss-page,
    .dsh-ss-settingsPage {
      box-sizing: border-box;
      color: var(--dsw-alias-label-primary);
      font-family: inherit;
      font-size: 14px;
      line-height: 1.5;
      text-align: start;
    }
    .dsh-ss-page {
      height: 100%;
      min-height: 100%;
      overflow-y: auto;
      padding: 28px 24px 48px;
      background: var(--dsw-alias-bg-base);
    }
    .dsh-ss-settingsPage {
      padding: 4px 0 28px;
      background: transparent;
    }
    .dsh-ss-shell {
      width: 100%;
      max-width: 920px;
      margin: 0 auto;
    }
    .dsh-ss-settingsPage .dsh-ss-shell {
      max-width: 780px;
    }
    .dsh-ss-srOnly {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    .dsh-ss-page :is(button, input, select, [tabindex]):focus-visible,
    .dsh-ss-settingsPage :is(button, input, select, [tabindex]):focus-visible {
      outline: 2px solid var(--dsw-alias-brand-primary);
      outline-offset: 2px;
    }
    .dsh-ss-page .dsh-ss-mainInput:focus-visible { outline: none; }
    .dsh-ss-settingsTitle:focus { outline: none; }

    .dsh-ss-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 18px;
    }
    .dsh-ss-headText { min-width: 0; }
    .dsh-ss-title {
      margin: 0;
      font-size: 22px;
      line-height: 1.3;
      font-weight: 600;
      letter-spacing: -0.01em;
      color: var(--dsw-alias-label-primary);
      overflow-wrap: anywhere;
    }
    .dsh-ss-subtitle {
      margin: 6px 0 0;
      font-size: 13px;
      line-height: 1.55;
      color: var(--dsw-alias-label-secondary);
      overflow-wrap: anywhere;
    }
    .dsh-ss-settingsPageHeader { margin-bottom: 18px; }
    .dsh-ss-settingsPageHeader .dsh-ss-title { font-size: 20px; }

    .dsh-ss-iconButton {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      width: 36px;
      height: 36px;
      padding: 0;
      border: 1px solid transparent;
      border-radius: 10px;
      background: transparent;
      color: var(--dsw-alias-label-secondary);
      cursor: pointer;
      transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }
    .dsh-ss-iconButton:hover {
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
      color: var(--dsw-alias-label-primary);
    }
    .dsh-ss-iconButton[aria-expanded="true"] {
      background: var(--dsw-alias-bg-layer-2);
      border-color: var(--dsw-alias-border-l2);
      color: var(--dsw-alias-label-primary);
    }
    .dsh-ss-iconButtonSmall {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      width: 24px;
      height: 24px;
      padding: 0;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--dsw-alias-label-secondary);
      cursor: pointer;
    }
    .dsh-ss-iconButtonSmall:hover {
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
      color: var(--dsw-alias-label-primary);
    }

    .dsh-ss-searchArea { margin-bottom: 16px; }
    .dsh-ss-search {
      display: flex;
      align-items: center;
      gap: 6px;
      box-sizing: border-box;
      min-height: 48px;
      padding: 5px 8px 5px 8px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 14px;
      background: var(--dsw-alias-bg-layer-2);
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .dsh-ss-search:focus-within {
      border-color: var(--dsw-alias-brand-primary);
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent);
    }
    .dsh-ss-searchSubmit,
    .dsh-ss-clear {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--dsw-alias-label-secondary);
      cursor: pointer;
    }
    .dsh-ss-searchSubmit {
      width: 34px;
      height: 34px;
      border-radius: 9px;
    }
    .dsh-ss-searchSubmit:hover { color: var(--dsw-alias-label-primary); }
    .dsh-ss-clear {
      width: 28px;
      height: 28px;
      border-radius: 8px;
    }
    .dsh-ss-clear:hover {
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);
      color: var(--dsw-alias-label-primary);
    }
    .dsh-ss-input {
      box-sizing: border-box;
      min-width: 0;
      width: 100%;
      padding: 6px 4px;
      border: 0;
      background: transparent;
      color: var(--dsw-alias-label-primary);
      font: inherit;
      font-size: 15px;
      line-height: 22px;
    }
    .dsh-ss-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.8; }
    .dsh-ss-mainInput { height: 36px; }
    .dsh-ss-inputSmall {
      flex: 1 1 170px;
      width: auto;
      height: 32px;
      padding: 5px 9px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 8px;
      background: var(--dsw-alias-bg-base);
      font-size: 12px;
      line-height: 18px;
    }
    .dsh-ss-filterRow {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-top: 10px;
    }
    .dsh-ss-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      min-width: 0;
    }
    .dsh-ss-chip {
      display: inline-flex;
      align-items: center;
      max-width: 100%;
      padding: 3px 9px;
      border: 1px solid transparent;
      border-radius: 999px;
      background: var(--dsw-alias-bg-layer-2);
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      line-height: 18px;
      overflow-wrap: anywhere;
    }
    .dsh-ss-chipButton {
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      line-height: 18px;
      color: var(--dsw-alias-label-secondary);
      border-color: var(--dsw-alias-border-l1);
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dsh-ss-chipButton:hover {
      color: var(--dsw-alias-label-primary);
      border-color: var(--dsw-alias-border-l2);
    }
    .dsh-ss-filterEdit,
    .dsh-ss-linkButton {
      flex: none;
      padding: 2px 4px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--dsw-alias-brand-primary);
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      line-height: 18px;
    }
    .dsh-ss-filterEdit:hover,
    .dsh-ss-linkButton:hover {
      background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
    }
    .dsh-ss-banner {
      margin-top: 12px;
      padding: 10px 12px;
      border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--dsw-alias-border-l2));
      border-radius: 10px;
      background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, transparent);
      color: var(--dsw-alias-label-primary);
      font-size: 13px;
      line-height: 1.55;
    }
    .dsh-ss-noticeBar {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-top: 12px;
      padding: 10px 12px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 10px;
      background: var(--dsw-alias-bg-layer-2);
      color: var(--dsw-alias-label-primary);
      font-size: 13px;
      line-height: 1.55;
    }
    .dsh-ss-noticeBar > span { min-width: 0; overflow-wrap: anywhere; }

    .dsh-ss-body { margin-top: 18px; min-height: 220px; }
    .dsh-ss-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
      box-sizing: border-box;
      padding: 40px 24px;
      border: 1px dashed var(--dsw-alias-border-l2);
      border-radius: 14px;
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 2%, transparent);
      text-align: center;
    }
    .dsh-ss-stateLoading { border-style: solid; border-color: var(--dsw-alias-border-l1); }
    .dsh-ss-stateError { border-style: solid; border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, var(--dsw-alias-border-l2)); }
    .dsh-ss-stateIcon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 48px;
      height: 48px;
      border-radius: 14px;
      background: var(--dsw-alias-bg-layer-2);
      color: var(--dsw-alias-label-secondary);
    }
    .dsh-ss-stateTitle {
      margin: 0;
      font-size: 16px;
      line-height: 1.4;
      font-weight: 600;
      color: var(--dsw-alias-label-primary);
    }
    .dsh-ss-stateBody {
      margin: 0;
      max-width: 480px;
      color: var(--dsw-alias-label-secondary);
      font-size: 13px;
      line-height: 1.6;
      overflow-wrap: anywhere;
    }
    .dsh-ss-stateActions {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 8px;
    }
    .dsh-ss-spinner {
      display: inline-block;
      width: 20px;
      height: 20px;
      border: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent);
      border-top-color: var(--dsw-alias-brand-primary);
      border-radius: 50%;
      animation: dsh-ss-spin 0.8s linear infinite;
    }
    @keyframes dsh-ss-spin { to { transform: rotate(360deg); } }
    .dsh-ss-recent {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 6px;
      margin-top: 4px;
    }
    .dsh-ss-recentTitle { font-size: 12px; color: var(--dsw-alias-label-secondary); }
    .dsh-ss-hintBox {
      padding: 24px 8px;
      text-align: center;
      color: var(--dsw-alias-label-secondary);
      font-size: 13px;
      line-height: 1.6;
    }

    .dsh-ss-results { display: flex; flex-direction: column; gap: 12px; }
    .dsh-ss-resultHead {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px 12px;
    }
    .dsh-ss-resultSummaryWrap { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .dsh-ss-resultSummary { margin: 0; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
    .dsh-ss-resultNote { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
    .dsh-ss-modeNotice {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 10px 12px;
      border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--dsw-alias-border-l2));
      border-radius: 10px;
      background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, transparent);
      color: var(--dsw-alias-label-primary);
      font-size: 12px;
      line-height: 1.55;
    }
    .dsh-ss-modeNotice p { margin: 0; overflow-wrap: anywhere; }
    .dsh-ss-cards { display: flex; flex-direction: column; gap: 12px; }
    .dsh-ss-sessionCard {
      overflow: hidden;
      border: 1px solid var(--dsw-alias-border-l1);
      border-radius: 12px;
      background: var(--dsw-alias-bg-layer-1);
    }
    .dsh-ss-sessionHeader {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 14px 10px;
    }
    .dsh-ss-sessionText { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
    .dsh-ss-sessionTitleRow { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
    .dsh-ss-sessionTitle {
      margin: 0;
      min-width: 0;
      font-size: 14px;
      line-height: 1.4;
      font-weight: 600;
      color: var(--dsw-alias-label-primary);
      overflow-wrap: anywhere;
    }
    .dsh-ss-sessionMeta {
      margin: 0;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      line-height: 1.45;
    }
    .dsh-ss-sessionActions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: flex-end;
      flex: none;
      gap: 6px 8px;
    }
    .dsh-ss-badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--dsw-alias-bg-layer-2);
      color: var(--dsw-alias-label-secondary);
      font-size: 11px;
      line-height: 17px;
      white-space: nowrap;
    }
    .dsh-ss-badgeSubtle {
      padding: 0 6px;
      border: 1px solid var(--dsw-alias-border-l2);
      background: transparent;
    }
    .dsh-ss-badgeWarn {
      background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent);
      color: var(--dsw-alias-state-warn-primary);
    }
    .dsh-ss-hitList {
      list-style: none;
      margin: 0;
      padding: 0;
      border-top: 1px solid var(--dsw-alias-border-l1);
    }
    .dsh-ss-hitItem + .dsh-ss-hitItem { border-top: 1px solid var(--dsw-alias-border-l1); }
    .dsh-ss-hit {
      display: flex;
      flex-direction: column;
      gap: 5px;
      box-sizing: border-box;
      width: 100%;
      margin: 0;
      padding: 10px 14px;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: start;
      cursor: pointer;
    }
    .dsh-ss-hit:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
    .dsh-ss-hitStatic { cursor: default; }
    .dsh-ss-hitStatic:hover { background: transparent; }
    .dsh-ss-hitMeta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      color: var(--dsw-alias-label-secondary);
      font-size: 11px;
      line-height: 16px;
    }
    .dsh-ss-role { color: var(--dsw-alias-label-primary); font-weight: 600; }
    .dsh-ss-hitTime { color: var(--dsw-alias-label-secondary); }
    .dsh-ss-hitSnippet {
      font-size: 13px;
      line-height: 1.6;
      color: var(--dsw-alias-label-primary);
      overflow-wrap: anywhere;
      white-space: pre-wrap;
    }
    .dsh-ss-snippetText { white-space: pre-wrap; }
    .dsh-ss-mark {
      background: transparent;
      color: var(--dsw-alias-brand-primary);
      font-weight: 600;
      text-decoration: underline;
      text-decoration-thickness: 1px;
      text-underline-offset: 2px;
    }
    .dsh-ss-muted { color: var(--dsw-alias-label-secondary); font-style: italic; }
    .dsh-ss-cardWarning {
      margin: 9px 14px 0;
      padding: 8px 10px;
      border-radius: 8px;
      background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
      color: var(--dsw-alias-label-primary);
      font-size: 12px;
      line-height: 1.5;
    }
    .dsh-ss-cardFootnote {
      margin: 0;
      padding: 7px 14px 10px;
      border-top: 1px solid var(--dsw-alias-border-l1);
      color: var(--dsw-alias-label-secondary);
      font-size: 11px;
      line-height: 1.5;
    }

    .dsh-ss-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      box-sizing: border-box;
      min-height: 34px;
      padding: 6px 12px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 9px;
      background: transparent;
      color: var(--dsw-alias-label-primary);
      font: inherit;
      font-size: 13px;
      line-height: 20px;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
    }
    .dsh-ss-button:hover:not(:disabled) {
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
    }
    .dsh-ss-button:disabled { opacity: 0.55; cursor: default; }
    .dsh-ss-buttonSmall {
      min-height: 28px;
      padding: 4px 9px;
      border-radius: 7px;
      font-size: 12px;
      line-height: 18px;
    }
    .dsh-ss-buttonSubtle { border-color: transparent; color: var(--dsw-alias-label-secondary); }
    .dsh-ss-buttonPrimary {
      border-color: var(--dsw-alias-brand-primary);
      background: var(--dsw-alias-brand-primary);
      color: var(--dsw-alias-bg-base);
      font-weight: 600;
    }
    .dsh-ss-buttonPrimary:hover:not(:disabled) {
      background: color-mix(in srgb, var(--dsw-alias-brand-primary) 88%, var(--dsw-alias-bg-base));
    }

    .dsh-ss-settingsCard {
      margin-top: 16px;
      padding: 18px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 14px;
      background: var(--dsw-alias-bg-layer-1);
    }
    .dsh-ss-settingsCardPage {
      margin-top: 0;
      padding: 0;
      border: 0;
      border-radius: 0;
      background: transparent;
    }
    .dsh-ss-settingsForm { display: flex; flex-direction: column; gap: 14px; }
    .dsh-ss-settingsHead { display: flex; align-items: center; }
    .dsh-ss-settingsTitle {
      margin: 0;
      font-size: 16px;
      line-height: 1.4;
      font-weight: 600;
      color: var(--dsw-alias-label-primary);
    }
    .dsh-ss-formWarnings {
      display: flex;
      flex-direction: column;
      gap: 5px;
      padding: 9px 11px;
      border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--dsw-alias-border-l2));
      border-radius: 9px;
      background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, transparent);
      color: var(--dsw-alias-label-primary);
      font-size: 12px;
      line-height: 1.55;
    }
    .dsh-ss-formWarnings p { margin: 0; }
    .dsh-ss-tabs {
      display: inline-flex;
      align-self: flex-start;
      gap: 2px;
      padding: 3px;
      border-radius: 9px;
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
    }
    .dsh-ss-tab {
      padding: 4px 14px;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--dsw-alias-label-secondary);
      font: inherit;
      font-size: 13px;
      line-height: 20px;
      cursor: pointer;
    }
    .dsh-ss-tab:hover { color: var(--dsw-alias-label-primary); }
    .dsh-ss-tabActive {
      background: var(--dsw-alias-bg-overlay);
      color: var(--dsw-alias-label-primary);
      font-weight: 500;
      box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent);
    }
    .dsh-ss-settingsBody { display: flex; flex-direction: column; gap: 16px; }
    .dsh-ss-formSection {
      display: flex;
      flex-direction: column;
      gap: 14px;
      padding-top: 14px;
      border-top: 1px solid var(--dsw-alias-border-l1);
    }
    .dsh-ss-formSectionTitle {
      margin: 0;
      font-size: 12px;
      line-height: 18px;
      font-weight: 600;
      letter-spacing: 0.02em;
      color: var(--dsw-alias-label-secondary);
    }
    .dsh-ss-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
    .dsh-ss-fieldset {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 0;
      margin: 0;
      padding: 0;
      border: 0;
    }
    .dsh-ss-label {
      padding: 0;
      color: var(--dsw-alias-label-primary);
      font-size: 13px;
      line-height: 1.5;
      font-weight: 500;
    }
    .dsh-ss-labelSmall {
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      font-weight: 400;
    }
    .dsh-ss-select {
      box-sizing: border-box;
      width: 100%;
      min-height: 36px;
      padding: 7px 10px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 8px;
      background: var(--dsw-alias-bg-base);
      color: var(--dsw-alias-label-primary);
      font: inherit;
      font-size: 13px;
      line-height: 20px;
    }
    .dsh-ss-select:disabled { opacity: 0.55; cursor: not-allowed; }
    .dsh-ss-select[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); }
    .dsh-ss-select option {
      background: var(--dsw-alias-bg-base);
      color: var(--dsw-alias-label-primary);
    }
    .dsh-ss-number { max-width: 180px; }
    .dsh-ss-fieldRow {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 14px;
    }
    .dsh-ss-datePair {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      margin-top: 4px;
    }
    .dsh-ss-dateField { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .dsh-ss-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
    .dsh-ss-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
    .dsh-ss-radioRow { display: flex; flex-wrap: wrap; gap: 8px 18px; }
    .dsh-ss-radio {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--dsw-alias-label-primary);
      font-size: 13px;
      line-height: 20px;
      cursor: pointer;
    }
    .dsh-ss-page input[type="radio"],
    .dsh-ss-page input[type="checkbox"],
    .dsh-ss-settingsPage input[type="radio"],
    .dsh-ss-settingsPage input[type="checkbox"] {
      width: 14px;
      height: 14px;
      margin: 0;
      flex: none;
      accent-color: var(--dsw-alias-brand-primary);
    }
    .dsh-ss-switchRow {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
    }
    .dsh-ss-switchText { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .dsh-ss-switchLabel { color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; font-weight: 500; }
    .dsh-ss-switch {
      position: relative;
      flex: none;
      width: 36px;
      height: 20px;
      margin-top: 2px;
      padding: 0;
      border: 0;
      border-radius: 999px;
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent);
      cursor: pointer;
      transition: background-color 0.18s ease;
    }
    .dsh-ss-switchOn { background: var(--dsw-alias-brand-primary); }
    .dsh-ss-switchThumb {
      position: absolute;
      top: 2px;
      left: 2px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: var(--dsw-alias-bg-base);
      box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-label-primary) 25%, transparent);
      transition: transform 0.18s ease;
    }
    .dsh-ss-switchOn .dsh-ss-switchThumb { transform: translateX(16px); }
    .dsh-ss-advancedSummary {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 8px;
      padding: 10px 12px;
      border-radius: 8px;
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      line-height: 18px;
    }
    .dsh-ss-advancedSummaryLabel { color: var(--dsw-alias-label-secondary); font-weight: 500; }
    .dsh-ss-workspacePicker { display: flex; flex-direction: column; gap: 8px; margin-top: 2px; }
    .dsh-ss-pickerTools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .dsh-ss-workspaceList {
      list-style: none;
      margin: 0;
      padding: 0;
      max-height: 220px;
      overflow-y: auto;
      border: 1px solid var(--dsw-alias-border-l1);
      border-radius: 8px;
      background: var(--dsw-alias-bg-base);
    }
    .dsh-ss-workspaceList li + li { border-top: 1px solid var(--dsw-alias-border-l1); }
    .dsh-ss-workspaceOption {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 7px 9px;
      cursor: pointer;
    }
    .dsh-ss-workspaceOption:hover {
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
    }
    .dsh-ss-workspaceOption input { margin-top: 3px; }
    .dsh-ss-workspaceOptionText { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .dsh-ss-workspaceTitle {
      color: var(--dsw-alias-label-primary);
      font-size: 13px;
      line-height: 1.45;
      overflow-wrap: anywhere;
    }
    .dsh-ss-workspaceMeta {
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--dsw-alias-label-secondary);
      font-size: 11px;
      line-height: 1.45;
    }
    .dsh-ss-workspaceOptionUnknown .dsh-ss-workspaceTitle { color: var(--dsw-alias-state-warn-primary); }
    .dsh-ss-inlineWarning {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--dsw-alias-border-l2));
      border-radius: 8px;
      background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, transparent);
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      line-height: 18px;
    }
    .dsh-ss-formNotice {
      margin: 0;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--dsw-alias-bg-layer-2);
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      line-height: 1.55;
    }
    .dsh-ss-settingsFooter {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding-top: 12px;
      border-top: 1px solid var(--dsw-alias-border-l1);
    }
    .dsh-ss-settingsFooterActions { display: flex; flex-wrap: wrap; gap: 8px; }

    @media (max-width: 640px) {
      .dsh-ss-page { padding: 18px 14px 36px; }
      .dsh-ss-title { font-size: 20px; }
      .dsh-ss-settingsCard { padding: 14px; }
      .dsh-ss-sessionHeader { flex-direction: column; }
      .dsh-ss-sessionActions { justify-content: flex-start; }
      .dsh-ss-number { max-width: none; }
      .dsh-ss-filterRow { flex-direction: column; }
      .dsh-ss-filterEdit { align-self: flex-end; }
    }
    @media (prefers-reduced-motion: reduce) {
      .dsh-ss-page *,
      .dsh-ss-settingsPage * {
        transition-duration: 0.001ms !important;
      }
      .dsh-ss-spinner { animation: none; }
    }
  `;

  window.__ModuleLoader__.load({
    id: PLUGIN_ID,
    factory(require) {
      const React = require('react');
      const h = React.createElement;
      const {
        useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore, useId,
      } = React;

      const KNOWN_ERROR_CODES = new Set([
        'aborted', 'auth-required', 'index-disabled', 'invalid-content-type', 'invalid-json',
        'invalid-query', 'invalid-request', 'invalid-time-range', 'invalid-workspace', 'invalid-limits',
        'network', 'payload-too-large', 'query-empty', 'query-too-long', 'search-failed',
        'search-unavailable', 'workspace-empty', 'workspace-unknown', 'workspaces-unavailable',
      ]);
      const SETTINGS_ERROR_CODES = new Set([
        'index-disabled', 'invalid-limits', 'invalid-time-range', 'invalid-workspace',
        'workspace-empty', 'workspace-unknown', 'workspaces-unavailable',
      ]);

      function useStore(store) {
        return useSyncExternalStore(store.subscribe, store.getState, store.getState);
      }

      function useLocale(locale) {
        const subscribe = useCallback((callback) => locale.subscribe(callback), [locale]);
        const getSnapshot = useCallback(() => locale.getSnapshot(), [locale]);
        const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
        return { snapshot, t: locale.bind(NS) };
      }

      function actionLabelKey(type) {
        if (type === 'user/message') return 'role.user';
        if (type === 'assistant/message') return 'role.assistant';
        if (type === 'tool/call' || type === 'tool/result') return 'role.tool';
        return 'role.other';
      }

      function describedBy(...ids) {
        const value = ids.filter(Boolean).join(' ');
        return value.length > 0 ? value : undefined;
      }

      function advancedSummaryLabels(preferences, t) {
        const labels = [];
        if (preferences.time.preset !== 'any' && preferences.time.basis === 'session') labels.push(t('summary.timeBasisSession'));
        if (preferences.content.kind === 'tools') labels.push(t('summary.content.tools'));
        else if (preferences.content.kind === 'all') labels.push(t('summary.content.all'));
        if (preferences.content.includeHistorical === true) labels.push(t('summary.historical'));
        if (preferences.content.includeSubagents === true) labels.push(t('summary.subagents'));
        if (preferences.match === 'index') labels.push(t('summary.match.index'));
        else if (preferences.match === 'substring') labels.push(t('summary.match.substring'));
        return labels;
      }

      function filterChipLabels(preferences, t) {
        const labels = [];
        const time = preferences.time;
        if (time.preset === 'custom' && time.from && time.to) {
          labels.push(t('summary.time.customRange', { from: time.from, to: time.to }));
        } else {
          labels.push(t(`summary.time.${time.preset}`));
        }
        if (preferences.workspaces.mode === 'all') labels.push(t('summary.workspacesAll'));
        else labels.push(t('summary.workspacesSelected', { n: preferences.workspaces.ids.length }));
        labels.push(t('summary.limits', {
          sessions: preferences.limits.sessions,
          hits: preferences.limits.hitsPerSession,
        }));
        labels.push(...advancedSummaryLabels(preferences, t));
        return labels;
      }

      function SearchIcon({ size = 16 }) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
        },
        h('circle', { cx: 7, cy: 7, r: 4.25 }),
        h('path', { d: 'm10.2 10.2 3.9 3.9' }));
      }

      function SlidersIcon({ size = 16 }) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.4, strokeLinecap: 'round', 'aria-hidden': 'true',
        },
        h('path', { d: 'M2 4h12M2 8h12M2 12h12' }),
        h('circle', { cx: 5, cy: 4, r: 1.5, fill: 'var(--dsw-alias-bg-base)' }),
        h('circle', { cx: 10.5, cy: 8, r: 1.5, fill: 'var(--dsw-alias-bg-base)' }),
        h('circle', { cx: 6.5, cy: 12, r: 1.5, fill: 'var(--dsw-alias-bg-base)' }));
      }

      function CloseIcon({ size = 14 }) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': 'true',
        },
        h('path', { d: 'm3.5 3.5 9 9M12.5 3.5l-9 9' }));
      }

      function PanelIcon({ size = 16, active = false }) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
          strokeWidth: active ? 1.55 : 1.35, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': 'true', 'data-dsh-panel-entry': PANEL_ID,
        },
        h('path', { d: 'M2.25 3.6h7.1a1 1 0 0 1 1 1v2.8' }),
        h('path', { d: 'M2.25 3.6v5.1a1 1 0 0 0 1 1h1.35v2.05l2.35-2.05h1.2' }),
        h('circle', { cx: 10.75, cy: 10.55, r: 2.3 }),
        h('path', { d: 'm12.4 12.2 1.7 1.7' }),
        h('path', { d: 'M4.3 6.3h3.6' }));
      }

      function SettingsNavIcon({ size = 16, active = false }) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
          strokeWidth: active ? 1.55 : 1.35, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: 7, cy: 7, r: 4.1 }),
        h('path', { d: 'm10.1 10.1 3.6 3.6' }));
      }

      function HighlightedSnippet({ text, query, mode }) {
        const segments = highlightSegments(text, query, mode);
        return h('span', { className: 'dsh-ss-snippetText' }, segments.map((segment, index) => (
          segment.hit
            ? h('mark', { key: index, className: 'dsh-ss-mark' }, segment.text)
            : h(React.Fragment, { key: index }, segment.text)
        )));
      }

      function LoadingState({ query, onCancel, t }) {
        return h('div', { className: 'dsh-ss-state dsh-ss-stateLoading' },
          h('span', { className: 'dsh-ss-spinner', 'aria-hidden': 'true' }),
          h('h2', { className: 'dsh-ss-stateTitle' }, t('status.loading')),
          h('p', { className: 'dsh-ss-stateBody' }, t('status.loadingFor', { query })),
          h('p', { className: 'dsh-ss-hint' }, t('status.slowHint')),
          h('button', { type: 'button', className: 'dsh-ss-button', onClick: onCancel }, t('status.cancel')));
      }

      function InitialState({ recent, onUseRecent, t }) {
        return h('div', { className: 'dsh-ss-state' },
          h('div', { className: 'dsh-ss-stateIcon', 'aria-hidden': 'true' }, h(SearchIcon, { size: 24 })),
          h('h2', { className: 'dsh-ss-stateTitle' }, t('search.initialTitle')),
          h('p', { className: 'dsh-ss-stateBody' }, t('search.initialBody')),
          recent.length > 0
            ? h('div', { className: 'dsh-ss-recent' },
              h('span', { className: 'dsh-ss-recentTitle' }, t('search.recentTitle')),
              recent.map((query) => h('button', {
                key: query, type: 'button', className: 'dsh-ss-chip dsh-ss-chipButton',
                onClick: () => onUseRecent(query), title: query,
              }, query)))
            : null);
      }

      function EmptyState({ t, onOpenSettings }) {
        return h('div', { className: 'dsh-ss-state' },
          h('div', { className: 'dsh-ss-stateIcon', 'aria-hidden': 'true' }, h(SearchIcon, { size: 24 })),
          h('h2', { className: 'dsh-ss-stateTitle' }, t('empty.title')),
          h('p', { className: 'dsh-ss-stateBody' }, t('empty.body')),
          h('button', { type: 'button', className: 'dsh-ss-button', onClick: onOpenSettings }, t('empty.openSettings')));
      }

      function CancelledState({ t, onRetry }) {
        return h('div', { className: 'dsh-ss-state' },
          h('h2', { className: 'dsh-ss-stateTitle' }, t('status.cancelledTitle')),
          h('p', { className: 'dsh-ss-stateBody' }, t('status.cancelledBody')),
          h('button', { type: 'button', className: 'dsh-ss-button', onClick: onRetry }, t('status.retry')));
      }

      function ErrorState({ error, t, onRetry, onOpenSettings }) {
        const code = error && error.code ? error.code : 'search-failed';
        const messageKey = KNOWN_ERROR_CODES.has(code) ? `error.${code}` : 'error.search-failed';
        const settingsRelated = SETTINGS_ERROR_CODES.has(code);
        return h('div', { className: 'dsh-ss-state dsh-ss-stateError', role: 'alert' },
          h('div', { className: 'dsh-ss-stateIcon', 'aria-hidden': 'true' }, h(SlidersIcon, { size: 22 })),
          h('h2', { className: 'dsh-ss-stateTitle' }, t('error.title')),
          h('p', { className: 'dsh-ss-stateBody' }, t(messageKey)),
          h('div', { className: 'dsh-ss-stateActions' },
            h('button', { type: 'button', className: 'dsh-ss-button', onClick: onRetry }, t('error.retry')),
            settingsRelated
              ? h('button', { type: 'button', className: 'dsh-ss-button', onClick: onOpenSettings }, t('error.openSettings'))
              : null));
      }

      function ModeNotice({ result, t }) {
        if (!result || result.mode !== 'substring') return null;
        let key = 'notice.substringMode';
        if (result.fallbackReason === 'index-empty') key = 'notice.fallbackIndexEmpty';
        else if (result.fallbackReason === 'index-disabled') key = 'notice.fallbackIndexDisabled';
        else if (result.fallbackReason === 'index-unavailable') key = 'notice.fallbackIndexUnavailable';
        const coverage = result.coverage || {};
        const notes = [t(key)];
        if (Number.isSafeInteger(coverage.scannedSessions) && Number.isSafeInteger(coverage.candidateSessions)) {
          notes.push(t('notice.substringCoverage', {
            scanned: coverage.scannedSessions,
            candidates: coverage.candidateSessions,
          }));
          if (coverage.truncated === true) notes.push(t('notice.substringTruncated'));
          if (Number.isSafeInteger(coverage.failedSessions) && coverage.failedSessions > 0) {
            notes.push(t('notice.substringFailed', { n: coverage.failedSessions }));
          }
        }
        return h('div', { className: 'dsh-ss-modeNotice' }, notes.map((note, index) => h('p', { key: index }, note)));
      }

      function SessionCard({
        session, sessionList, archivedSet, workspaceByPath, localeId, t, mode, query,
        onOpenSession, onOpenParent, onUnarchive, busyId,
      }) {
        const titleId = useId();
        const row = sessionList && sessionList.byId ? sessionList.byId[session.sessionId] : undefined;
        const title = (row && row.displayTitle) || basename(session.cwd) || t('session.untitled');
        const workspace = session.cwd ? workspaceByPath.get(session.cwd) : undefined;
        const workspaceLabel = workspace ? workspace.title : (session.cwd ? basename(session.cwd) : t('meta.noWorkspace'));
        const archived = archivedSet.has(session.sessionId);
        const isSubagent = session.origin === 'subagent' || (row && row.origin === 'subagent');
        const busy = busyId === session.sessionId;
        const interactive = !archived;
        const hasParent = typeof session.parentSessionId === 'string' && session.parentSessionId.length > 0;

        const hitContent = (hit) => [
          h('span', { key: 'meta', className: 'dsh-ss-hitMeta' },
            h('span', { className: 'dsh-ss-role' }, t(actionLabelKey(hit.type))),
            hit.surface && hit.surface !== 'current'
              ? h('span', { className: 'dsh-ss-badge dsh-ss-badgeSubtle' }, t('badge.history'))
              : null,
            h('time', { className: 'dsh-ss-hitTime', dateTime: isoTime(hit.time) }, formatEventTime(hit.time, localeId))),
          h('span', { className: 'dsh-ss-hitSnippet' },
            typeof hit.snippet === 'string' && hit.snippet.length > 0
              ? h(HighlightedSnippet, { text: hit.snippet, query, mode })
              : h('span', { className: 'dsh-ss-muted' }, t('result.noPreview'))),
        ];

        return h('article', { className: 'dsh-ss-sessionCard', 'aria-labelledby': titleId },
          h('header', { className: 'dsh-ss-sessionHeader' },
            h('div', { className: 'dsh-ss-sessionText' },
              h('div', { className: 'dsh-ss-sessionTitleRow' },
                h('h2', { className: 'dsh-ss-sessionTitle', id: titleId, title }, title),
                archived ? h('span', { className: 'dsh-ss-badge dsh-ss-badgeWarn' }, t('badge.archived')) : null,
                isSubagent ? h('span', { className: 'dsh-ss-badge' }, t('badge.subagent')) : null),
              h('p', { className: 'dsh-ss-sessionMeta', title: session.cwd || '' }, workspaceLabel)),
            h('div', { className: 'dsh-ss-sessionActions' },
              archived
                ? h('button', {
                  type: 'button', className: 'dsh-ss-button dsh-ss-buttonSmall', disabled: busy,
                  onClick: () => onUnarchive(session),
                }, t('open.unarchive'))
                : h('button', {
                  type: 'button', className: 'dsh-ss-button dsh-ss-buttonSmall', disabled: busy,
                  onClick: () => onOpenSession(session),
                }, t('open.session')),
              isSubagent && hasParent
                ? h('button', {
                  type: 'button', className: 'dsh-ss-linkButton',
                  onClick: () => onOpenParent(session.parentSessionId),
                }, t('open.parent'))
                : null)),
          session.warning
            ? h('p', { className: 'dsh-ss-cardWarning' }, t('status.cardWarning'))
            : null,
          session.hits.length > 0
            ? h('ul', { className: 'dsh-ss-hitList' }, session.hits.map((hit) => h('li', {
              key: `${hit.seq}-${hit.time}`, className: 'dsh-ss-hitItem',
            }, interactive
              ? h('button', {
                type: 'button', className: 'dsh-ss-hit', onClick: () => onOpenSession(session),
              }, hitContent(hit))
              : h('div', { className: 'dsh-ss-hit dsh-ss-hitStatic' }, hitContent(hit)))))
            : null,
          session.hasMoreHits
            ? h('p', { className: 'dsh-ss-cardFootnote' }, t('status.moreHits'))
            : null);
      }

      function SwitchSetting({ id, label, hint, checked, onChange }) {
        return h('div', { className: 'dsh-ss-switchRow' },
          h('div', { className: 'dsh-ss-switchText' },
            h('span', { id: `${id}-label`, className: 'dsh-ss-switchLabel' }, label),
            h('p', { className: 'dsh-ss-hint' }, hint)),
          h('button', {
            id, type: 'button', role: 'switch', 'aria-checked': checked === true,
            'aria-labelledby': `${id}-label`,
            className: `dsh-ss-switch${checked === true ? ' dsh-ss-switchOn' : ''}`,
            onClick: () => onChange(checked !== true),
          }, h('span', { className: 'dsh-ss-switchThumb', 'aria-hidden': 'true' })));
      }

      function WorkspacePicker({ controller, metaState, selectedIds, onChange, t, idPrefix }) {
        const [filter, setFilter] = useState('');
        const workspaces = Array.isArray(metaState.workspaces) ? metaState.workspaces : [];
        const loading = (metaState.status === 'loading' || metaState.status === 'idle') && workspaces.length === 0;
        const unavailable = metaState.status === 'error'
          || Boolean(metaState.capabilities && metaState.capabilities.workspaces === false);
        const selectedSet = new Set(selectedIds);
        const knownIds = new Set(workspaces.map((workspace) => workspace.id));
        const unknownIds = metaState.status === 'ready' ? selectedIds.filter((id) => !knownIds.has(id)) : [];
        const needle = filter.trim().toLowerCase();
        const filtered = needle.length === 0
          ? workspaces
          : workspaces.filter((workspace) => `${workspace.title}\n${workspace.path}`.toLowerCase().includes(needle));

        const toggle = (id, checked) => {
          const next = new Set(selectedIds);
          if (checked) next.add(id);
          else next.delete(id);
          onChange([...next]);
        };
        const selectShown = () => {
          const next = new Set(selectedIds);
          for (const workspace of filtered) next.add(workspace.id);
          onChange([...next]);
        };

        return h('div', { className: 'dsh-ss-workspacePicker', role: 'group', 'aria-label': t('settings.workspacesGroupLabel') },
          unavailable
            ? h('div', { className: 'dsh-ss-inlineWarning' },
              h('span', null, t('settings.workspacesUnavailable')),
              h('button', {
                type: 'button', className: 'dsh-ss-linkButton', onClick: () => { void controller.loadMeta(true); },
              }, t('settings.workspacesRefresh')))
            : null,
          loading ? h('p', { className: 'dsh-ss-hint' }, t('settings.workspacesLoading')) : null,
          !loading && !unavailable && workspaces.length === 0
            ? h('p', { className: 'dsh-ss-hint' }, t('settings.workspacesEmpty'))
            : null,
          workspaces.length > 0
            ? h(React.Fragment, null,
              h('div', { className: 'dsh-ss-pickerTools' },
                h('input', {
                  type: 'search', className: 'dsh-ss-input dsh-ss-inputSmall', value: filter,
                  placeholder: t('settings.workspacesSearch'),
                  'aria-label': t('settings.workspacesSearch'),
                  onChange: (event) => setFilter(event.target.value),
                  onKeyDown: (event) => { if (event.key === 'Enter') event.preventDefault(); },
                }),
                h('button', { type: 'button', className: 'dsh-ss-button dsh-ss-buttonSmall', onClick: selectShown }, t('settings.workspacesSelectAll')),
                h('button', { type: 'button', className: 'dsh-ss-button dsh-ss-buttonSmall', onClick: () => onChange([]) }, t('settings.workspacesClearAll')),
                h('button', {
                  type: 'button', className: 'dsh-ss-button dsh-ss-buttonSmall',
                  onClick: () => { void controller.loadMeta(true); },
                }, t('settings.workspacesRefresh'))),
              h('ul', { className: 'dsh-ss-workspaceList' },
                filtered.map((workspace) => h('li', { key: workspace.id },
                  h('label', { className: 'dsh-ss-workspaceOption' },
                    h('input', {
                      type: 'checkbox', checked: selectedSet.has(workspace.id),
                      onChange: (event) => toggle(workspace.id, event.target.checked),
                    }),
                    h('span', { className: 'dsh-ss-workspaceOptionText' },
                      h('span', { className: 'dsh-ss-workspaceTitle' }, workspace.title),
                      h('span', { className: 'dsh-ss-workspaceMeta', title: workspace.path },
                        `${workspace.path} · ${t('settings.workspacesSessionCount', { n: workspace.sessionCount })}`))))),
                unknownIds.map((id) => h('li', { key: `unknown-${id}` },
                  h('label', { className: 'dsh-ss-workspaceOption dsh-ss-workspaceOptionUnknown' },
                    h('input', {
                      type: 'checkbox', checked: true,
                      onChange: () => toggle(id, false),
                    }),
                    h('span', { className: 'dsh-ss-workspaceOptionText' },
                      h('span', { className: 'dsh-ss-workspaceTitle' }, t('settings.workspacesUnknown', { id }))))))),
              filtered.length === 0 && unknownIds.length === 0
                ? h('p', { className: 'dsh-ss-hint' }, t('settings.workspacesNoMatch'))
                : null)
            : null);
      }

      function ResultsView({
        result, sessionList, archivedSet, workspaceByPath, localeId, t,
        onRetry, onOpenSession, onOpenParent, onUnarchive, busyId,
      }) {
        const totalHits = result.sessions.reduce((total, session) => total + session.hits.length, 0);
        const hasMore = result.coverage && result.coverage.hasMoreSessions === true;
        return h('section', { className: 'dsh-ss-results', 'aria-label': t('results.region') },
          h('div', { className: 'dsh-ss-resultHead' },
            h('div', { className: 'dsh-ss-resultSummaryWrap' },
              h('p', { className: 'dsh-ss-resultSummary' }, t('status.resultSummary', {
                sessions: result.sessions.length, hits: totalHits,
              })),
              hasMore ? h('p', { className: 'dsh-ss-resultNote' }, t('status.moreSessions')) : null),
            h('button', { type: 'button', className: 'dsh-ss-button dsh-ss-buttonSmall', onClick: onRetry }, t('status.refresh'))),
          h(ModeNotice, { result, t }),
          h('div', { className: 'dsh-ss-cards' },
            result.sessions.map((session) => h(SessionCard, {
              key: session.sessionId,
              session,
              sessionList,
              archivedSet,
              workspaceByPath,
              localeId,
              t,
              mode: result.mode,
              query: result.query,
              onOpenSession,
              onOpenParent,
              onUnarchive,
              busyId,
            }))));
      }

      function SearchPage({ controller, locale, navigation, useSessions, useWorkspaces }) {
        const { snapshot, t } = useLocale(locale);
        const search = useStore(controller.searchStore);
        const prefsState = useStore(controller.prefsStore);
        const metaState = useStore(controller.metaStore);
        const sessionList = useSessions((state) => state);
        const workspaceState = useWorkspaces((state) => state);
        const [settingsOpen, setSettingsOpen] = useState(false);
        const [notice, setNotice] = useState(null);
        const [busyId, setBusyId] = useState(null);
        const inputRef = useRef(null);
        const gearRef = useRef(null);
        const headingRef = useRef(null);
        const timerRef = useRef(null);
        const pageId = useId();
        const settingsPanelId = `${pageId}-settings`;

        const archivedSet = useMemo(() => {
          const ids = workspaceState && Array.isArray(workspaceState.archivedSessionIds)
            ? workspaceState.archivedSessionIds
            : [];
          return new Set(ids);
        }, [workspaceState]);

        const workspaceByPath = useMemo(() => {
          const map = new Map();
          for (const workspace of (metaState.workspaces || [])) map.set(workspace.path, workspace);
          return map;
        }, [metaState.workspaces]);

        useEffect(() => {
          void controller.loadMeta();
        }, [controller]);

        useEffect(() => {
          if (normalizeQueryText(controller.searchStore.getState().input).length === 0) {
            inputRef.current?.focus();
          }
        }, [controller]);

        useEffect(() => {
          if (settingsOpen) headingRef.current?.focus();
        }, [settingsOpen]);

        useEffect(() => {
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          const normalized = normalizeQueryText(search.input);
          if (codePointLength(normalized) < 2) return undefined;
          const current = controller.searchStore.getState();
          if (normalized === current.lastQuery) return undefined;
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            const latest = controller.searchStore.getState();
            if (normalizeQueryText(latest.input) !== latest.lastQuery) controller.search();
          }, 350);
          return () => {
            if (timerRef.current !== null) {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            }
          };
        }, [search.input, controller]);

        const openSettings = () => {
          setSettingsOpen(true);
          void controller.loadMeta();
        };
        const closeSettings = () => {
          setSettingsOpen(false);
          if (gearRef.current) gearRef.current.focus();
        };
        const toggleSettings = () => {
          if (settingsOpen) closeSettings();
          else openSettings();
        };

        const submitSearch = (event) => {
          event.preventDefault();
          setNotice(null);
          if (normalizeQueryText(controller.searchStore.getState().input).length > 0) controller.search();
        };
        const clearSearch = () => {
          setNotice(null);
          controller.setInput('');
          inputRef.current?.focus();
        };
        const useRecent = (query) => {
          setNotice(null);
          controller.useQuery(query);
        };

        const handleOpen = async (session) => {
          setNotice(null);
          try {
            await navigation.openSession(session.sessionId);
          } catch {
            if (typeof session.parentSessionId === 'string' && session.parentSessionId.length > 0) {
              try {
                await navigation.openSession(session.parentSessionId);
                setNotice('notice.openedParent');
                return;
              } catch {
                // Fall through to the general open error below.
              }
            }
            setNotice('notice.openFailed');
          }
        };
        const handleOpenParent = async (parentId) => {
          setNotice(null);
          try {
            await navigation.openSession(parentId);
          } catch {
            setNotice('notice.openFailed');
          }
        };
        const handleUnarchive = async (session) => {
          setBusyId(session.sessionId);
          setNotice(null);
          try {
            await navigation.unarchiveSession(session.sessionId);
            await navigation.openSession(session.sessionId);
          } catch {
            setNotice('notice.unarchiveFailed');
          } finally {
            setBusyId(null);
          }
        };

        const normalizedInput = normalizeQueryText(search.input);
        const inputLength = codePointLength(normalizedInput);
        const isCurrent = normalizedInput.length > 0 && normalizedInput === search.lastQuery;
        const limits = metaState.limits || BASE_LIMITS;

        let body;
        if (search.status === 'loading') {
          body = h(LoadingState, { query: search.pendingQuery, onCancel: () => controller.cancel(), t });
        } else if (search.status === 'success' && isCurrent && search.result) {
          const result = search.result;
          body = result.sessions.length === 0
            ? h(React.Fragment, null,
              h(ModeNotice, { result, t }),
              h(EmptyState, { t, onOpenSettings: openSettings }))
            : h(ResultsView, {
              result, sessionList, archivedSet, workspaceByPath, localeId: snapshot.active, t,
              onRetry: () => controller.retry(),
              onOpenSession: handleOpen,
              onOpenParent: handleOpenParent,
              onUnarchive: handleUnarchive,
              busyId,
            });
        } else if (search.status === 'error' && isCurrent) {
          body = h(ErrorState, {
            error: search.error, t,
            onRetry: () => controller.retry(),
            onOpenSettings: openSettings,
          });
        } else if (search.status === 'cancelled' && isCurrent) {
          body = h(CancelledState, { t, onRetry: () => controller.retry() });
        } else if (inputLength === 0) {
          body = h(InitialState, { recent: search.recent, onUseRecent: useRecent, t });
        } else if (inputLength < 2) {
          body = h('div', { className: 'dsh-ss-hintBox' }, t('hint.typeMore'));
        } else {
          body = h('div', { className: 'dsh-ss-hintBox' }, t('hint.pressEnter'));
        }

        let liveMessage = '';
        if (search.status === 'loading') {
          liveMessage = t('status.liveLoading', { query: search.pendingQuery });
        } else if (isCurrent && search.status === 'success' && search.result) {
          const sessions = search.result.sessions.length;
          const hits = search.result.sessions.reduce((total, session) => total + session.hits.length, 0);
          liveMessage = sessions === 0 ? t('empty.title') : t('status.liveResults', { sessions, hits });
        } else if (isCurrent && search.status === 'error') {
          liveMessage = t('status.liveError');
        } else if (isCurrent && search.status === 'cancelled') {
          liveMessage = t('status.liveCancelled');
        }

        const metaUnavailable = metaState.status === 'ready'
          && metaState.capabilities
          && metaState.capabilities.sessionQuery === false;

        return h('div', { className: 'dsh-ss-page', 'data-dsh-plugin': 'cross-session-search' },
          h('div', { className: 'dsh-ss-shell' },
            h('header', { className: 'dsh-ss-header' },
              h('div', { className: 'dsh-ss-headText' },
                h('h1', { className: 'dsh-ss-title' }, t('panel.heading')),
                h('p', { className: 'dsh-ss-subtitle' }, t('panel.subtitle'))),
              h('button', {
                ref: gearRef, type: 'button', className: 'dsh-ss-iconButton',
                'aria-label': t(settingsOpen ? 'settings.close' : 'settings.open'),
                title: t(settingsOpen ? 'settings.close' : 'settings.open'),
                'aria-expanded': settingsOpen, 'aria-controls': settingsPanelId,
                onClick: toggleSettings,
              }, h(SlidersIcon, { size: 18 }))),
            h('div', { className: 'dsh-ss-searchArea' },
              h('form', { className: 'dsh-ss-search', role: 'search', onSubmit: submitSearch },
                h('button', {
                  type: 'submit', className: 'dsh-ss-searchSubmit', 'aria-label': t('search.submit'), title: t('search.submit'),
                }, h(SearchIcon, { size: 18 })),
                h('input', {
                  ref: inputRef, type: 'text', className: 'dsh-ss-input dsh-ss-mainInput',
                  value: search.input, placeholder: t('search.placeholder'), 'aria-label': t('search.label'),
                  autoComplete: 'off', spellCheck: false, maxLength: limits.queryMaxChars, enterKeyHint: 'search',
                  onChange: (event) => { setNotice(null); controller.setInput(event.target.value); },
                }),
                search.input.length > 0
                  ? h('button', {
                    type: 'button', className: 'dsh-ss-clear', 'aria-label': t('search.clear'), title: t('search.clear'),
                    onClick: clearSearch,
                  }, h(CloseIcon, { size: 14 }))
                  : null),
              h('div', { className: 'dsh-ss-filterRow' },
                h('div', { className: 'dsh-ss-chips' }, filterChipLabels(prefsState.prefs, t).map((label, index) => (
                  h('span', { key: index, className: 'dsh-ss-chip' }, label)
                ))),
                h('button', { type: 'button', className: 'dsh-ss-filterEdit', onClick: openSettings }, t('summary.edit')))),
            metaUnavailable ? h('div', { className: 'dsh-ss-banner', role: 'status' }, t('meta.searchUnavailable')) : null,
            h('div', { className: 'dsh-ss-srOnly', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, liveMessage),
            notice
              ? h('div', { className: 'dsh-ss-noticeBar', role: 'alert' },
                h('span', null, t(notice)),
                h('button', {
                  type: 'button', className: 'dsh-ss-iconButtonSmall',
                  'aria-label': t('notice.dismiss'), title: t('notice.dismiss'), onClick: () => setNotice(null),
                }, h(CloseIcon, { size: 14 })))
              : null,
            settingsOpen
              ? h('section', { className: 'dsh-ss-settingsCard', id: settingsPanelId },
                h(SettingsForm, {
                  controller, locale, showHeading: true, headingRef,
                  onSaved: closeSettings, onCancel: closeSettings,
                }))
              : null,
            h('div', { className: 'dsh-ss-body', 'aria-busy': search.status === 'loading' ? 'true' : undefined }, body)));
      }

      function SettingsForm({ controller, locale, onSaved, onCancel, showHeading = true, headingRef }) {
        const { t } = useLocale(locale);
        const prefsState = useStore(controller.prefsStore);
        const metaState = useStore(controller.metaStore);
        const limits = metaState.limits || BASE_LIMITS;
        const baseId = useId();
        const [draft, setDraft] = useState(() => preferencesToDraft(controller.prefsStore.getState().prefs));
        const [tab, setTab] = useState('simple');
        const [errors, setErrors] = useState({});
        const [notice, setNotice] = useState(null);

        useEffect(() => {
          void controller.loadMeta();
        }, [controller]);

        const change = (updater) => {
          setDraft(updater);
          setErrors({});
          setNotice(null);
        };
        const changeTime = (patch) => change((previous) => ({
          ...previous, time: { ...previous.time, ...patch },
        }));
        const changeWorkspaces = (patch) => change((previous) => ({
          ...previous, workspaces: { ...previous.workspaces, ...patch },
        }));
        const changeLimits = (patch) => change((previous) => ({
          ...previous, limits: { ...previous.limits, ...patch },
        }));
        const changeContent = (patch) => change((previous) => ({
          ...previous, content: { ...previous.content, ...patch },
        }));

        const save = () => {
          const result = controller.savePreferencesDraft(draft);
          if (!result.ok) {
            setErrors(result.errors);
            setNotice(null);
            return;
          }
          setErrors({});
          if (result.persisted) {
            setNotice('settings.saved');
            if (onSaved) onSaved();
          } else {
            setNotice('settings.appliedNotSaved');
          }
        };
        const reset = () => {
          setDraft(preferencesToDraft(defaultPreferences()));
          setErrors({});
          setNotice('settings.resetNotice');
        };

        const onTabKeyDown = (event, current) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const next = current === 'simple' ? 'detailed' : 'simple';
          setTab(next);
          const node = document.getElementById(`${baseId}-tab-${next}`);
          if (node) node.focus();
        };

        const selectId = `${baseId}-time`;
        const timeErrorId = `${baseId}-time-error`;
        const sessionsId = `${baseId}-sessions`;
        const sessionsHintId = `${baseId}-sessions-hint`;
        const sessionsErrorId = `${baseId}-sessions-error`;
        const hitsId = `${baseId}-hits`;
        const hitsHintId = `${baseId}-hits-hint`;
        const hitsErrorId = `${baseId}-hits-error`;
        const basisId = `${baseId}-basis`;
        const basisHintId = `${baseId}-basis-hint`;
        const contentId = `${baseId}-content`;
        const contentErrorId = `${baseId}-content-error`;
        const matchId = `${baseId}-match`;
        const matchHintId = `${baseId}-match-hint`;
        const matchErrorId = `${baseId}-match-error`;
        const advanced = advancedSummaryLabels(draft, t);
        const generalError = errors.content || errors.match || errors.general;
        const warnings = [];
        if (prefsState.persistence === 'repaired') warnings.push(t('settings.repaired'));
        if (prefsState.persistence === 'memory') warnings.push(t('settings.persistenceMemory'));

        return h('form', {
          className: 'dsh-ss-settingsForm', noValidate: true,
          onSubmit: (event) => { event.preventDefault(); save(); },
        },
        showHeading
          ? h('div', { className: 'dsh-ss-settingsHead' },
            h('h2', {
              ref: headingRef, tabIndex: -1, id: `${baseId}-settings-title`, className: 'dsh-ss-settingsTitle',
            }, t('settings.title')))
          : null,
        warnings.length > 0
          ? h('div', { className: 'dsh-ss-formWarnings' }, warnings.map((message, index) => h('p', { key: index }, message)))
          : null,
        h('div', { className: 'dsh-ss-tabs', role: 'tablist', 'aria-label': t('settings.tablist') },
          ['simple', 'detailed'].map((key) => h('button', {
            key, type: 'button', role: 'tab', id: `${baseId}-tab-${key}`,
            'aria-selected': tab === key, 'aria-controls': `${baseId}-panel`,
            tabIndex: tab === key ? 0 : -1,
            className: `dsh-ss-tab${tab === key ? ' dsh-ss-tabActive' : ''}`,
            onClick: () => setTab(key),
            onKeyDown: (event) => onTabKeyDown(event, key),
          }, t(`settings.tab.${key}`)))),
        h('div', {
          className: 'dsh-ss-settingsBody', role: 'tabpanel', id: `${baseId}-panel`,
          'aria-labelledby': `${baseId}-tab-${tab}`,
        },
        generalError
          ? h('p', { className: 'dsh-ss-error', role: 'alert' }, t(generalError))
          : null,
        h('section', { className: 'dsh-ss-formSection' },
          h('h3', { className: 'dsh-ss-formSectionTitle' }, t('settings.scopeTitle')),
          h('div', { className: 'dsh-ss-field' },
            h('label', { className: 'dsh-ss-label', htmlFor: selectId }, t('settings.timeRange')),
            h('select', {
              id: selectId, className: 'dsh-ss-select', value: draft.time.preset,
              'aria-invalid': errors.time ? 'true' : undefined,
              'aria-describedby': errors.time ? timeErrorId : undefined,
              onChange: (event) => {
                const preset = event.target.value;
                change((previous) => {
                  const time = { ...previous.time, preset };
                  if (preset === 'custom' && (!time.from || !time.to)) {
                    const end = localDateString(new Date());
                    time.from = time.from || addLocalDays(end, -6);
                    time.to = time.to || end;
                  }
                  return { ...previous, time };
                });
              },
            }, PRESETS.map((preset) => h('option', { key: preset, value: preset }, t(`summary.time.${preset}`)))),
            draft.time.preset === 'custom'
              ? h('div', { className: 'dsh-ss-datePair' },
                h('div', { className: 'dsh-ss-dateField' },
                  h('label', { className: 'dsh-ss-label dsh-ss-labelSmall', htmlFor: `${selectId}-from` }, t('settings.customFrom')),
                  h('input', {
                    id: `${selectId}-from`, type: 'date', className: 'dsh-ss-select',
                    min: '1970-01-01', max: '9999-12-31', value: draft.time.from || '',
                    'aria-invalid': errors.time ? 'true' : undefined,
                    'aria-describedby': errors.time ? timeErrorId : undefined,
                    onChange: (event) => changeTime({ from: event.target.value }),
                  })),
                h('div', { className: 'dsh-ss-dateField' },
                  h('label', { className: 'dsh-ss-label dsh-ss-labelSmall', htmlFor: `${selectId}-to` }, t('settings.customTo')),
                  h('input', {
                    id: `${selectId}-to`, type: 'date', className: 'dsh-ss-select',
                    min: '1970-01-01', max: '9999-12-31', value: draft.time.to || '',
                    'aria-invalid': errors.time ? 'true' : undefined,
                    'aria-describedby': errors.time ? timeErrorId : undefined,
                    onChange: (event) => changeTime({ to: event.target.value }),
                  })))
              : null,
            errors.time
              ? h('p', { id: timeErrorId, className: 'dsh-ss-error', role: 'alert' }, t(errors.time))
              : null),
          tab === 'detailed'
            ? h('div', { className: 'dsh-ss-field' },
              h('label', { className: 'dsh-ss-label', htmlFor: basisId }, t('settings.timeBasis')),
              h('select', {
                id: basisId, className: 'dsh-ss-select', value: draft.time.basis,
                disabled: draft.time.preset === 'any',
                'aria-describedby': basisHintId,
                onChange: (event) => changeTime({ basis: event.target.value }),
              },
              h('option', { value: 'message' }, t('settings.basis.message')),
              h('option', { value: 'session' }, t('settings.basis.session'))),
              h('p', { id: basisHintId, className: 'dsh-ss-hint' }, t('settings.timeBasisHint')))
            : null,
          h('fieldset', { className: 'dsh-ss-fieldset' },
            h('legend', { className: 'dsh-ss-label' }, t('settings.workspaces')),
            h('div', { className: 'dsh-ss-radioRow', role: 'radiogroup', 'aria-label': t('settings.workspacesModeLegend') },
              h('label', { className: 'dsh-ss-radio' },
                h('input', {
                  type: 'radio', name: `${baseId}-workspace-mode`, value: 'all',
                  checked: draft.workspaces.mode === 'all',
                  onChange: () => changeWorkspaces({ mode: 'all' }),
                }),
                h('span', null, t('settings.workspacesAll'))),
              h('label', { className: 'dsh-ss-radio' },
                h('input', {
                  type: 'radio', name: `${baseId}-workspace-mode`, value: 'selected',
                  checked: draft.workspaces.mode === 'selected',
                  onChange: () => changeWorkspaces({ mode: 'selected' }),
                }),
                h('span', null, t('settings.workspacesSelected')))),
            h('p', { className: 'dsh-ss-hint' }, t(draft.workspaces.mode === 'all' ? 'settings.workspacesAllHint' : 'settings.workspacesSelectedHint')),
            draft.workspaces.mode === 'selected'
              ? h(WorkspacePicker, {
                controller, metaState, selectedIds: draft.workspaces.ids,
                onChange: (ids) => changeWorkspaces({ ids }), t, idPrefix: baseId,
              })
              : null,
            errors.workspaces
              ? h('p', { className: 'dsh-ss-error', role: 'alert' }, t(errors.workspaces))
              : null)),
        h('section', { className: 'dsh-ss-formSection' },
          h('h3', { className: 'dsh-ss-formSectionTitle' }, t('settings.resultsTitle')),
          h('div', { className: 'dsh-ss-fieldRow' },
            h('div', { className: 'dsh-ss-field dsh-ss-fieldHalf' },
              h('label', { className: 'dsh-ss-label', htmlFor: sessionsId }, t('settings.sessions')),
              h('input', {
                id: sessionsId, type: 'number', inputMode: 'numeric', className: 'dsh-ss-select dsh-ss-number',
                min: limits.sessions.min, max: limits.sessions.max, step: 1,
                value: draft.limits.sessions,
                'aria-invalid': errors.sessions ? 'true' : undefined,
                'aria-describedby': describedBy(sessionsHintId, errors.sessions ? sessionsErrorId : null),
                onChange: (event) => changeLimits({ sessions: event.target.value }),
              }),
              h('p', { id: sessionsHintId, className: 'dsh-ss-hint' }, t('settings.sessionsHint', {
                min: limits.sessions.min, max: limits.sessions.max,
              })),
              errors.sessions
                ? h('p', { id: sessionsErrorId, className: 'dsh-ss-error', role: 'alert' }, t(errors.sessions, {
                  min: limits.sessions.min, max: limits.sessions.max,
                }))
                : null),
            h('div', { className: 'dsh-ss-field dsh-ss-fieldHalf' },
              h('label', { className: 'dsh-ss-label', htmlFor: hitsId }, t('settings.hits')),
              h('input', {
                id: hitsId, type: 'number', inputMode: 'numeric', className: 'dsh-ss-select dsh-ss-number',
                min: limits.hitsPerSession.min, max: limits.hitsPerSession.max, step: 1,
                value: draft.limits.hitsPerSession,
                'aria-invalid': errors.hitsPerSession ? 'true' : undefined,
                'aria-describedby': describedBy(hitsHintId, errors.hitsPerSession ? hitsErrorId : null),
                onChange: (event) => changeLimits({ hitsPerSession: event.target.value }),
              }),
              h('p', { id: hitsHintId, className: 'dsh-ss-hint' }, t('settings.hitsHint', {
                min: limits.hitsPerSession.min, max: limits.hitsPerSession.max,
              })),
              errors.hitsPerSession
                ? h('p', { id: hitsErrorId, className: 'dsh-ss-error', role: 'alert' }, t(errors.hitsPerSession, {
                  min: limits.hitsPerSession.min, max: limits.hitsPerSession.max,
                }))
                : null))),
        tab === 'detailed'
          ? h('section', { className: 'dsh-ss-formSection' },
            h('h3', { className: 'dsh-ss-formSectionTitle' }, t('settings.detailTitle')),
            h('div', { className: 'dsh-ss-field' },
              h('label', { className: 'dsh-ss-label', htmlFor: contentId }, t('settings.content')),
              h('select', {
                id: contentId, className: 'dsh-ss-select', value: draft.content.kind,
                'aria-invalid': errors.content ? 'true' : undefined,
                'aria-describedby': errors.content ? contentErrorId : undefined,
                onChange: (event) => changeContent({ kind: event.target.value }),
              },
              h('option', { value: 'messages' }, t('settings.content.messages')),
              h('option', { value: 'tools' }, t('settings.content.tools')),
              h('option', { value: 'all' }, t('settings.content.all'))),
              errors.content
                ? h('p', { id: contentErrorId, className: 'dsh-ss-error', role: 'alert' }, t(errors.content))
                : null),
            h(SwitchSetting, {
              id: `${baseId}-historical`, label: t('settings.includeHistorical'),
              hint: t('settings.includeHistoricalHint'), checked: draft.content.includeHistorical === true,
              onChange: (value) => changeContent({ includeHistorical: value }),
            }),
            h(SwitchSetting, {
              id: `${baseId}-subagents`, label: t('settings.includeSubagents'),
              hint: t('settings.includeSubagentsHint'), checked: draft.content.includeSubagents === true,
              onChange: (value) => changeContent({ includeSubagents: value }),
            }),
            h('div', { className: 'dsh-ss-field' },
              h('label', { className: 'dsh-ss-label', htmlFor: matchId }, t('settings.match')),
              h('select', {
                id: matchId, className: 'dsh-ss-select', value: draft.match,
                'aria-invalid': errors.match ? 'true' : undefined,
                'aria-describedby': describedBy(matchHintId, errors.match ? matchErrorId : null),
                onChange: (event) => change((previous) => ({ ...previous, match: event.target.value })),
              },
              h('option', { value: 'auto' }, t('settings.match.auto')),
              h('option', { value: 'index' }, t('settings.match.index')),
              h('option', { value: 'substring' }, t('settings.match.substring'))),
              h('p', { id: matchHintId, className: 'dsh-ss-hint' }, t(`settings.matchHint.${draft.match}`)),
              errors.match
                ? h('p', { id: matchErrorId, className: 'dsh-ss-error', role: 'alert' }, t(errors.match))
                : null))
          : h('div', { className: 'dsh-ss-advancedSummary' },
            h('span', { className: 'dsh-ss-advancedSummaryLabel' }, t('settings.advancedSummaryLabel')),
            h('span', null, advanced.length > 0 ? advanced.join(' · ') : t('settings.advancedDefaults')))),
        notice
          ? h('p', { className: 'dsh-ss-formNotice', role: 'status' }, t(notice))
          : null,
        h('div', { className: 'dsh-ss-settingsFooter' },
          h('button', { type: 'button', className: 'dsh-ss-button dsh-ss-buttonSubtle', onClick: reset }, t('settings.reset')),
          h('div', { className: 'dsh-ss-settingsFooterActions' },
            onCancel
              ? h('button', { type: 'button', className: 'dsh-ss-button', onClick: onCancel }, t('settings.cancel'))
              : null,
            h('button', { type: 'submit', className: 'dsh-ss-button dsh-ss-buttonPrimary' }, t('settings.save')))));
      }

      function SettingsPage({ controller, locale }) {
        const { t } = useLocale(locale);
        return h('div', { className: 'dsh-ss-settingsPage' },
          h('div', { className: 'dsh-ss-shell' },
            h('header', { className: 'dsh-ss-settingsPageHeader' },
              h('h1', { className: 'dsh-ss-title' }, t('panel.heading')),
              h('p', { className: 'dsh-ss-subtitle' }, t('settings.pageIntro'))),
            h('div', { className: 'dsh-ss-settingsCard dsh-ss-settingsCardPage' },
              h(SettingsForm, { controller, locale, showHeading: false }))));
      }

      function apply(ctx) {
        const controller = new SearchController();
        controller.start();
        const locale = ctx.locale;
        const navigation = {
          openSession: (sessionId) => ctx.uiWorkspace.openSession(sessionId),
          unarchiveSession: (sessionId) => ctx.uiWorkspace.unarchiveSession(sessionId),
        };

        ctx.effect(() => () => controller.dispose(), 'cross-session-search: controller');
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'cross-session-search: dictionaries');
        ctx.effect(() => installStyles(), 'cross-session-search: styles');

        const label = () => locale.bind(NS)('panel.label');

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 5, label,
        }, PanelIcon));

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID, locale: NS,
          inject: () => ({ controller, locale, navigation }),
        }, SearchPage));

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: PANEL_ID, order: 45, label,
          inject: () => ({ controller, locale }),
        }, SettingsPage));

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: PANEL_ID, order: 45,
        }, SettingsNavIcon));
      }

      function installStyles() {
        const marker = 'cross-session-search';
        for (const existing of document.querySelectorAll(`style[data-plugin-css="${marker}"]`)) {
          existing.remove();
        }
        const style = document.createElement('style');
        style.dataset.plugin = PLUGIN_ID;
        style.dataset.pluginCss = marker;
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }

      return {
        inject: ['slots', 'locale', 'uiWorkspace'],
        apply,
      };
    },
  });
})();

