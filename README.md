# Cross-session search for DeepSeek Harness

A DSH Web plugin that searches message content across sessions. It adds a global sidebar entry, a focused search page, and a settings section with simple and detailed views. Time range, workspace scope, and both display limits are configurable.

## Features

- **Sidebar entry and main panel.** Opens a search page from the left sidebar, including its collapsed rail. Results are grouped by session with the session title, workspace, role, time, and a highlighted preview.
- **Search scopes.** Filter by time, workspace, content type, and whether archived or replaced history and subagent sessions are included.
- **Display limits.** Set how many sessions are shown and how many matches each session may contribute. With 8 sessions and 3 matches each, a query displays at most 24 matches across 8 sessions.
- **Simple and detailed settings.** The Simple tab exposes the common controls. The Detailed tab exposes time basis, content type, historical history, subagent sessions, and matching behavior. The Simple tab shows a summary of any non-default advanced options that remain in effect.
- **Indexed search with a bounded fallback.** Full-text search uses the host session query service. If indexed search returns nothing, Automatic mode retries as a literal text scan, which can find partial CJK or other unspaced text. The scan is capped and reports its coverage.
- **Live navigation.** Opening a match opens its session. Archived sessions have an explicit "Unarchive and open" action. Subagent results also offer their parent session.
- **Two entry points for settings.** Open settings from the search page or from Settings → Cross-session search. Both edit the same browser-local preferences.
- **Themes, keyboard, and languages.** The UI uses host theme tokens and follows light/dark themes. It supports keyboard navigation, live status announcements, and English/Chinese copy. Other DSH languages fall back to English.

## Requirements

- DSH `0.2.2-rc.1` or newer.
- A DSH composition that provides `sessionQuery`. When full-text search is enabled, Automatic uses it for fast, ranked results. DSH ships with content indexing off by default; in that case Automatic and Text contains use the provider-independent exact reads with a capped literal scan. Without `sessionQuery`, search is unavailable.
- A browser context for the Web UI. Settings are stored in that browser's `localStorage`.

## Install

The package is distributed from GitHub. It is not published to npm.

- **DSH Web / terminal-started DSH**: `dsh plugin --profile web add github:maxlu0519/dsh-cross-session-search` then restart.
- **DSH NEXT (desktop)**: open **Plugins → Add plugin** in DSH NEXT and enter the same GitHub address. Desktop package operations are owned by the desktop app; the `desktop` profile is not managed by the `dsh` CLI.
- To pin a release, append `#v0.1.0` (or a full commit id) to the GitHub address.
- Each GitHub release also attaches a packaged `.tgz` for offline installation, for example `dsh plugin --profile web add ./dsh-cross-session-search-0.1.0.tgz`.

For local development, install this directory as a local bundle with `install_bundle` instead. Reload the Web UI if the client module was not loaded during installation. No build step is required: the browser half is a self-contained client module and the host half is plain ESM.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Time range | Any time | Any time, today, last 7/30/90 days, or custom dates |
| Time basis | Message time | Message time or session creation time; applies only with a time range |
| Workspaces | All workspaces | All workspaces, or a chosen subset |
| Sessions shown | 8 | 1–50 |
| Matches per session | 3 | 1–10 |
| Content included | Conversation messages | Conversation messages, conversation + tool messages, or all content types |
| Include compacted or replaced history | Off | Also searches earlier versions of messages |
| Include subagent sessions | Off | Adds subagent sessions; results may repeat parent-session content |
| Matching | Automatic | Automatic, Indexed search only, or Text contains (slower) |

Time ranges use the browser's local time zone. "Last N days" is a rolling window recalculated each time you search. Custom dates include the whole end day. Preferences are stored under `dsh.cross-session-search.prefs.v1`; they are not synced between browsers.

## Search behavior

- Queries are plain text. Query syntax such as quotes, `OR`, or `*` is treated as data.
- Indexed search uses the host's `sessionQuery` provider for ranked session and event results. It then reads each returned session for the requested number of matches.
- When Automatic mode's indexed query returns no sessions, it retries as a literal text scan. Text contains mode uses the same scan directly.
- The literal scan checks at most the number of sessions you asked to show, and never more than 12 candidates: live sessions first, then the newest persisted sessions. It orders results by the most recent matching event and reports how many candidates were checked and whether the scan was capped. It is not an exhaustive search over an unlimited history.
- Indexed search does not fall back when the indexed query succeeds, even if a phrase also appears inside longer unindexed words. Use Text contains mode for that case.
- The server enforces 1–50 sessions and 1–10 matches per session. The client validates the same limits before saving settings.
- Matching sessions that fall outside the limit are reported as "may be more". A session can also indicate that more matches exist inside it.

## Large histories and indexing

DSH ships with full-text session indexing disabled by default. When the host's session search index is enabled, Automatic searches the index quickly and is not limited to a small candidate set. When it is disabled, Automatic and Text contains must read whole session logs; the scan is capped at `min(sessions shown, 12)` candidates and can be slow on very large histories. In that situation, narrow the time or workspace scope, lower the "Sessions shown" limit, or ask the DSH deployment to enable full-text session search. This plugin does not change the host's index configuration.

To enable the official index for faster searches, add this override to the profile's `cordis.patch.yml` (one-time per profile; use a separate database file for each running DSH process):

```yaml
- id: session-query-sqlite
  name: '@deepseek-ai/dsh-session-query-sqlite'
  config:
    openAt: first-search
    path: C:/Users/you/.dsh/cache/session-search-web.db
```

Web's profile is `~/.dsh/profiles/web`, and DSH NEXT's is `~/.dsh/profiles/desktop`. Restart after changing the file. The first search builds the index, which can take a while on a large history; later searches use it. The index matches tokens and phrases, not arbitrary substrings, so keep **Matching** on **Automatic** if you still want partial CJK text to fall back to the slower scan, or use **Indexed search only** for the fastest behavior with that recall tradeoff.

## Privacy and security

- The two JSON routes are registered through DSH's authenticated connection API, not as public web routes. DSH authentication and its owner-only exact-route policy guard them.
- Search never writes to a session. The only state-changing action is the explicit "Unarchive and open" action, which uses DSH's own workspace navigation API.
- Queries and snippets are sent in POST bodies, never in URLs. The plugin does not log queries, snippets, or search results, and does not persist them in browser storage. Recent search terms live in memory only.
- Preferences are the only values persisted by the plugin. They live in browser `localStorage`; if storage is unavailable, the UI warns and keeps them in memory for the current page.
- The plugin registers no model-facing tools and sends no model requests.

## Known limits

- **Message-level navigation.** Results open the session, not a specific message. DSH does not currently expose a public navigation API for a message anchor. Message sequence numbers are returned to keep that option open for later.
- **No separate index.** The plugin does not build, migrate, or repair its own search index. Freshness follows whatever the host's session query backend has indexed.
- **No semantic search.** Search is lexical. There are no embeddings, summaries, or saved searches.
- **No title-only search.** Session titles are displayed from the current session catalog, but matching runs over indexed message content.
- **Owned by the owner.** The routes are available only to the DSH owner. Guest or non-owner access is not supported by this version.
- **Preferences are local.** Different browsers can have different settings for the same Host.

## Development

Requires Node.js 22.19 or newer (the version the containing DSH package targets). No dependencies are installed by this package.

```sh
npm test
```

The test suite covers request validation, filter construction, workspace resolution, indexed search paging, subagent filtering, per-session limits, partial failures, automatic fallback, literal scan coverage, snippets, and route behavior. The browser module is checked with `node --check` and exercised in the running DSH Web UI.

## License

MIT. See [LICENSE](LICENSE).
