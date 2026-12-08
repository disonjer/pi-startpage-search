# pi-startpage-search

A **Startpage** search tool for [pi](https://pi.dev): Google-index results, **no API key, no account, no billing**. One warm-up, then one HTTP hop per query.

```bash
pi install npm:pi-startpage-search
```

Then ask pi to search, or call the tool directly:

```
startpage_search(query: "searxng degoog", num_results: 8)
startpage_search(query: "nvidia", category: "news")
startpage_search(query: "rust tokio select", page: 2)
```

## Why

Every hosted search API (Tavily, Exa, Brave, Serper) means a key, a bill, and a log with your name on it. Self-hosted SearXNG lost its Google engine in 2025 — Google now requires JavaScript for logged-out search, so `google` is `disabled: true` upstream and only `google cse`, `google news` and `google videos` still work.

Startpage licenses the Google index and proxies it, so Google never sees you. Its only friction is an [Anubis](https://anubis.techaro.lol/) proof-of-work challenge — which this package solves in a few milliseconds, no browser involved.

## What it actually does

```
warm-up (once per process)           per query afterwards
──────────────────────────           ────────────────────
GET /sp/search  → Anubis challenge   POST /sp/search  { sc, query, page, cat }
sha256(randomData + nonce)           → results, 1 hop, no challenge
GET pass-challenge → spchal-auth
GET /sp/search  → results + sc token
```

The `sc` form token is embedded in every results page. It authorises the search POST, so after the first call each query costs **one** round-trip instead of three. The token is rotated from every response.

Measured 2026-12-08 (DEC-IX, EU):

| | |
|---|---|
| warm-up (3 hops + PoW) | 950–1120 ms, once |
| POST per query, direct | **median 374 ms** (330–985) |
| POST per query, through a VPN | median 584 ms (478–1044) |
| cache hit (60 s TTL) | 0 ms |
| PoW hashing | 1–66 ms (`crypto.hash`, difficulty 4) |

## Output is built for a model, not a human

Two lines per hit, nothing else — no headers, no labels, no HTML, no JSON:

```
1. Documentation: 19: VACUUM - PostgreSQL — https://www.postgresql.org/docs/current/sql-vacuum.html
   VACUUM reclaims storage occupied by dead tuples. In normal PostgreSQL operation, tuples that are deleted or obsoleted by an update...
2. How to efficiently vacuum analyze tables in Postgres - Stack Overflow — https://stackoverflow.com/questions/37261697/...
   " Vacuum Analyze " is a manual cleanup operation and it is usually done once a week or month...
```

* snippets clipped to 170 chars on a word boundary, `…` appended;
* date prefixes stripped (`17 May 2026 ...`, `3 days ago...`, `Just now`);
* HTML tags, entities and `zero-width` junk removed;
* URLs normalized (`utm_*`, `fbclid`, `gclid`, `msclkid`, `ref` dropped), deduped, max 3 per domain;
* works for any query — the sample above is just a representative technical result set;
* news returns publisher and relative date instead of a snippet, and unwraps Startpage's `redirectURL=` click tracker.

8 web results ≈ **1881 bytes (~470 tokens)**. 8 news results ≈ **1022 bytes (~256 tokens)**. That is ~45% less than the same data with labels and full snippets.

## Parameters

| name | default | notes |
|---|---|---|
| `query` | — | required |
| `num_results` | 8 | max 11 (one SERP page) |
| `page` | 1 | 1–5; each page is one extra POST, no challenge |
| `category` | `web` | `web` \| `news`; an empty news vertical falls back to web |
| `timeout` | 10 s | 5–30 |

## Rate limits and blocks

Startpage suspends IPs that look like scrapers: roughly 40–50 queries in 20 minutes is enough. A suspended IP gets `307 → http://localhost/` and an "Access Denied" page — the package detects both and reports:

```
startpage: connection suspended by Startpage (high-volume traffic from this IP).
Switch egress: NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://user:pass@host:port, or pick another VPN node.
Same IP: open https://www.startpage.com/sp/captcha-block and pass the form.
```

There is deliberately **no client-side cooldown**: a suspension can outlive any guess, and a fresh IP must work on the very next call. Suspensions usually clear by switching egress; on one IP they have been reported to last hours to over a day.

Proxy support is one environment variable away, no code changes:

```bash
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://user:pass@host:8080 pi
```

## Privacy

Google sees Startpage's servers. Startpage sees your IP (the Anubis challenge carries `X-Real-Ip`) and states it does not log queries. No API key exists, so there is no stable identifier tying queries together — which is more than any hosted search API can say.

## Files

```
extensions/startpage-search.ts   tool registration, output formatting, TUI rendering
lib/startpage.ts                 Anubis solver, sc-token transport, cache, parsers
tests/parse.test.ts              offline parser tests, no network
```

## Development

```bash
git clone https://github.com/disonjer/pi-startpage-search
cd pi-startpage-search
npm test               # offline parser tests
pi -e .                # run pi with this package loaded
```

## Notes and limits

* Startpage has **no public API**; this is HTML scraping and can break when their markup changes. The parsers are covered by fixtures so a break is caught by `npm test`, not in production.
* No `language`/`lui` support: Startpage ignores those on the SERP endpoint.
* No `with_date` filter: the parameter is accepted but not applied server-side.
* Results are not personalised — that is the point, and also the cost.

## License

MIT
