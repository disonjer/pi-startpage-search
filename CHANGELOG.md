# Changelog

## [0.1.1] - 2026-12-08

- README: replaced the example output with a neutral technical result set.

## [0.1.0] - 2026-12-08

Initial release.

- `startpage_search` tool: Startpage (Google index) results with no API key.
- Anubis proof-of-work solved in-process (`crypto.hash`, difficulty 4, 1-66 ms).
- `sc` form token transport: one warm-up of three hops, then a single POST per query.
- 60-second in-memory result cache, keyed by category, page, limit and query.
- Compact model-facing output: two lines per hit, 170-char snippets, date prefixes,
  tags, entities and tracking parameters stripped, dedupe and a 3-per-domain cap.
- News vertical (`category: "news"`) with publisher, relative date and `redirectURL` unwrapping.
- Pagination 1-5 through the same single-hop POST.
- Suspended-IP detection (`307 -> localhost`, "Access Denied") with actionable error and
  no client-side cooldown.
- Offline parser tests with fixtures (`npm test`).
