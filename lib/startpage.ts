// startpage.ts — free, keyless search via Startpage (Google index, proxied).
//
// Transport. One warm-up GET pays Startpage's Anubis proof-of-work (3 hops,
// ~950 ms) and yields the `sc` form token embedded in the results page. Every
// later query is a single POST with that token: 1 hop, ~370 ms, no challenge.
// The token is rotated from every response, so a long session re-warms only if
// Startpage explicitly re-challenges.
//
// A suspended IP is reported as a plain error with the two real remedies
// (switch egress, or the captcha-block form) — no client-side cooldown, so a new
// IP starts working on the very next call.
//
// Output is tuned for an LLM reader: one line per hit plus a snippet for web,
// one line for news (publisher + relative date instead of a snippet), snippets
// clipped to 170 chars, date prefixes stripped, dedupe by normalized URL.
//
// Measured 2026-12-08: warm POST median 374 ms direct (330-985), ~584 ms through a
// VPN (478-1044); warm-up 950-1118 ms; cache hit 0 ms.

import { hash as sha256 } from "node:crypto";

export type StartpageCategory = "web" | "news";

export interface StartpageResult {
  title: string;
  url: string;
  snippet: string;
  /** News only: relative ("a day ago") or absolute timestamp. */
  date?: string;
  /** News only: publisher name. */
  source?: string;
}

export interface StartpageTimings {
  /** Network round-trips actually made: 0 (cache), 1 (POST) or 3 (warm-up). */
  hops: number;
  totalMs: number;
  /** ms inside the warm-up (3 hops + PoW). 0 when the token was warm. */
  warmMs: number;
  /** ms spent hashing the proof-of-work. 0 when the token was warm. */
  powMs: number;
  /** ms on the POST that fetched results. */
  fetchMs: number;
  /** Age of the `sc` token when this call started (undefined when warming). */
  tokenAgeMs?: number;
  cached: boolean;
}

export interface StartpageOutcome {
  results: StartpageResult[];
  timings: StartpageTimings;
  /** Category actually served: `news` falls back to `web` when the vertical is empty. */
  category: StartpageCategory;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
const BASE = "https://www.startpage.com";
const SEARCH = `${BASE}/sp/search`;
const PASS_URL = `${BASE}/.within.website/x/cmd/anubis/api/pass-challenge`;

const SNIPPET_MAX = 170;
const TITLE_MAX = 110;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 200;
const DEFAULT_RESULTS = 8;
/** One SERP page holds 10-11 hits; more requires page=2..5. */
export const MAX_RESULTS = 11;
const MAX_PAGE = 5;
const MAX_PER_DOMAIN = 3;
/** Guard against a runaway response body when slicing result blocks. */
const BLOCK_MAX = 4000;

interface Cookie {
  value: string;
  expires: number;
}

const jar = new Map<string, Cookie>();
const cache = new Map<string, { expires: number; results: StartpageResult[] }>();

/** Form token scraped from the last results page. Single-hop POSTs while it lives. */
let scToken: { value: string; issuedAt: number } | null = null;

// ─── cookies ─────────────────────────────────────────────────────────────────

function jarHeader(): string {
  const now = Date.now();
  const parts: string[] = [];
  for (const [name, cookie] of jar) {
    if (cookie.expires <= now) {
      jar.delete(name);
      continue;
    }
    parts.push(`${name}=${cookie.value}`);
  }
  return parts.join("; ");
}

function rememberCookies(response: Response): void {
  for (const raw of response.headers.getSetCookie?.() ?? []) {
    const [pair] = raw.split(";");
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name) continue;
    if (!value) {
      jar.delete(name);
      continue;
    }
    const maxAge = raw.match(/Max-Age=(\d+)/i)?.[1];
    jar.set(name, {
      value,
      expires: Date.now() + (maxAge ? Number(maxAge) * 1000 : 4 * 60 * 1000),
    });
  }
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "User-Agent": UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.5",
    Referer: `${BASE}/`,
    ...extra,
  };
}

// ─── text cleanup ────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

function decodeEntities(input: string): string {
  return input
    .replace(/&([a-z]+|#\d+|#x[0-9a-f]+);/gi, (match, entity: string) => {
      const key = entity.toLowerCase();
      if (ENTITIES[key]) return ENTITIES[key];
      if (key.startsWith("#x")) return String.fromCodePoint(parseInt(key.slice(2), 16));
      if (key.startsWith("#")) return String.fromCodePoint(Number(key.slice(1)));
      return match;
    })
    .replace(/\u00a0/g, " ");
}

function stripTags(html: string): string {
  return decodeEntities(
    html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const space = head.lastIndexOf(" ");
  return `${head.slice(0, space > max * 0.6 ? space : max).trimEnd()}…`;
}

// "17 Sept 2026 ... ", "3 days ago... ", "Just now …" — noise for the model.
const DATE_PREFIX =
  /^(?:\d{1,2}\s+[A-Za-z]{3,9}\.?\s+\d{4}|\d+\s+(?:sec|min|hour|day|week|month|year)s?\s+ago|just now|yesterday|today)\s*(?:—|-|·|\.\.\.|…)?\s*/i;

function cleanSnippet(raw: string): string {
  const text = stripTags(raw)
    .replace(DATE_PREFIX, "")
    .replace(/^(?:\.\.\.|…)\s*/, "")
    .replace(/\s*(?:\.\.\.|…)\s*$/, "")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
  return clip(text, SNIPPET_MAX);
}

function cleanTitle(raw: string): string {
  return clip(stripTags(raw), TITLE_MAX);
}

/** Strips tracking params and trailing slashes so dedupe works. */
function normalizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) {
      if (key.startsWith("utm_") || key === "fbclid" || key === "gclid" || key === "msclkid" || key === "ref") {
        url.searchParams.delete(key);
      }
    }
    const query = url.searchParams.toString();
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/$/, "")}${query ? `?${query}` : ""}`;
  } catch {
    return raw;
  }
}

/** Unwraps Startpage's click-tracking wrapper, keeping the destination URL. */
function unwrapHref(href: string): string {
  const decoded = decodeEntities(href);
  const redirect = decoded.match(/[?&]redirectURL=([^&]+)/);
  if (!redirect) return decoded;
  try {
    return decodeURIComponent(redirect[1]);
  } catch {
    return decoded;
  }
}

// ─── Anubis proof-of-work ────────────────────────────────────────────────────

interface AnubisChallenge {
  id: string;
  randomData: string;
  difficulty: number;
}

function parseChallenge(html: string): AnubisChallenge | null {
  const start = html.indexOf('<script id="anubis_challenge"');
  if (start < 0) return null;
  const from = html.indexOf(">", start) + 1;
  const end = html.indexOf("</script>", from);
  if (end < 0) return null;
  try {
    const data = JSON.parse(html.slice(from, end)) as {
      challenge?: { id?: string; randomData?: string };
      rules?: { difficulty?: number };
    };
    if (!data.challenge?.id || !data.challenge.randomData) return null;
    return {
      id: data.challenge.id,
      randomData: data.challenge.randomData,
      difficulty: Number(data.rules?.difficulty ?? 4),
    };
  } catch {
    return null;
  }
}

/** sha256(randomData + nonce) with `difficulty` leading hex zeros. */
function solveChallenge(challenge: AnubisChallenge): { nonce: number; hash: string; ms: number } {
  const started = performance.now();
  const prefix = "0".repeat(challenge.difficulty);
  let nonce = 0;
  for (;;) {
    // crypto.hash() is ~2x faster here than createHash().update().digest().
    const hash = sha256("sha256", challenge.randomData + nonce, "hex");
    if (hash.startsWith(prefix)) return { nonce, hash, ms: performance.now() - started };
    nonce += 1;
  }
}

// ─── parsing ─────────────────────────────────────────────────────────────────

function pickToken(html: string): string | null {
  return html.match(/name="sc" value="([^"]+)"/)?.[1] ?? null;
}

interface Collector {
  results: StartpageResult[];
  seen: Set<string>;
  domains: Map<string, number>;
  limit: number;
}

function newCollector(limit: number): Collector {
  return { results: [], seen: new Set(), domains: new Map(), limit };
}

function addResult(collector: Collector, candidate: StartpageResult): void {
  if (collector.results.length >= collector.limit || !candidate.title) return;
  const url = normalizeUrl(candidate.url);
  if (collector.seen.has(url)) return;

  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    host = "";
  }
  const hits = collector.domains.get(host) ?? 0;
  if (hits >= MAX_PER_DOMAIN) return;

  collector.seen.add(url);
  collector.domains.set(host, hits + 1);
  collector.results.push({ ...candidate, url });
}

export function parseWebResults(html: string, limit: number): StartpageResult[] {
  const collector = newCollector(limit);
  const anchor = /<a\b[^>]*class="result-title result-link[^"]*"[^>]*>/gi;

  let match = anchor.exec(html);
  while (match && collector.results.length < limit) {
    const start = match.index;
    const tag = match[0];
    const next = html.indexOf('class="result-title result-link', start + tag.length);
    const block = html.slice(start, next > 0 ? next : Math.min(html.length, start + BLOCK_MAX));

    const href = tag.match(/\bhref="([^"]+)"/)?.[1];
    if (href?.startsWith("http")) {
      addResult(collector, {
        title: cleanTitle(block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/)?.[1] ?? ""),
        url: unwrapHref(href),
        snippet: cleanSnippet(block.match(/<p[^>]*class="description[^"]*"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? ""),
      });
    }
    match = anchor.exec(html);
  }
  return collector.results;
}

/**
 * News markup: a `Publisher<!-- --> · 3 days ago` div sits somewhere before an
 * <a data-testid="airfind-result-link"> whose href carries the real URL in
 * redirectURL=; the headline is that link's <h3>. The publisher line is not
 * always adjacent (ad blocks intervene), so look back a bounded window.
 */
const NEWS_META = /<div[^>]*>([^<]{2,40})<!-- --> · ([^<]{2,30})<\/div>/g;
const NEWS_LINK = /<a\b([^>]*data-testid="airfind-result-link"[^>]*)>([\s\S]*?)<\/a>/g;
const NEWS_LOOKBACK = 1500;

function lastNewsMeta(html: string, before: number): { source: string; date: string } | null {
  const windowStart = Math.max(0, before - NEWS_LOOKBACK);
  const slice = html.slice(windowStart, before);
  NEWS_META.lastIndex = 0;
  let last: RegExpExecArray | null = null;
  let match = NEWS_META.exec(slice);
  while (match) {
    last = match;
    match = NEWS_META.exec(slice);
  }
  if (!last) return null;
  return { source: decodeEntities(last[1]).trim(), date: decodeEntities(last[2]).trim() };
}

export function parseNewsResults(html: string, limit: number): StartpageResult[] {
  const collector = newCollector(limit);
  NEWS_LINK.lastIndex = 0;

  let match = NEWS_LINK.exec(html);
  while (match && collector.results.length < limit) {
    const [, attrs, inner] = match;
    const meta = lastNewsMeta(html, match.index);
    addResult(collector, {
      title: cleanTitle(inner.match(/<h3[^>]*>([\s\S]*?)<\/h3>/)?.[1] ?? ""),
      url: unwrapHref(attrs.match(/href="([^"]+)"/)?.[1] ?? ""),
      snippet: "",
      source: meta?.source ?? "",
      date: meta?.date ?? "",
    });
    match = NEWS_LINK.exec(html);
  }
  return collector.results;
}

function parseResults(html: string, category: StartpageCategory, limit: number): StartpageResult[] {
  return category === "news" ? parseNewsResults(html, limit) : parseWebResults(html, limit);
}

// ─── transport ───────────────────────────────────────────────────────────────

/**
 * Pays the Anubis challenge for `query` and returns the results page.
 * Never add &page to this GET: Startpage then renders an empty 87 KB SERP with
 * neither results nor an `sc` token.
 */
/** Reads a page; turns a blocked-IP redirect into a typed failure instead of a mystery. */
async function readHtml(response: Response): Promise<string> {
  rememberCookies(response);
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location") ?? "";
    await response.text().catch(() => "");
    if (/error-pages|blocked|localhost/i.test(location)) throw blockedError();
    throw new Error(`startpage: unexpected redirect ${response.status} -> ${location || "(none)"}`);
  }
  return response.text();
}

async function getPage(url: string, signal: AbortSignal): Promise<string> {
  return readHtml(
    await fetch(url, { headers: headers({ Cookie: jarHeader() }), redirect: "manual", signal }),
  );
}

async function warm(
  query: string,
  category: StartpageCategory,
  signal: AbortSignal,
): Promise<{ html: string; warmMs: number; powMs: number }> {
  const url = `${SEARCH}?query=${encodeURIComponent(query)}${category === "news" ? "&cat=news" : ""}`;
  const started = performance.now();

  let html = await getPage(url, signal);

  const challenge = parseChallenge(html);
  if (!challenge) return { html, warmMs: performance.now() - started, powMs: 0 };

  const solved = solveChallenge(challenge);
  const params = new URLSearchParams({
    id: challenge.id,
    response: solved.hash,
    nonce: String(solved.nonce),
    redir: url,
    elapsedTime: String(Math.max(Math.round(solved.ms), 1)),
  });

  // redirect:"manual" is load-bearing: spchal-auth rides on the 302 and undici
  // drops Set-Cookie from intermediate hops when following.
  const pass = await fetch(`${PASS_URL}?${params}`, {
    headers: headers({ Referer: url, Cookie: jarHeader() }),
    redirect: "manual",
    signal,
  });
  rememberCookies(pass);
  if (pass.status >= 400) throw new Error(`startpage: pass-challenge failed (${pass.status})`);
  await pass.text().catch(() => "");

  html = await getPage(url, signal);
  if (parseChallenge(html)) throw new Error("startpage: proof-of-work rejected (challenge still present)");
  return { html, warmMs: performance.now() - started, powMs: solved.ms };
}

/** One hop, no challenge: the token authorises the search form submission. */
async function postSearch(
  query: string,
  category: StartpageCategory,
  page: number,
  token: string,
  signal: AbortSignal,
): Promise<string> {
  const body = new URLSearchParams({
    sc: token,
    query,
    page: String(page),
    ...(category === "news" ? { cat: "news" } : {}),
  });
  const response = await fetch(SEARCH, {
    method: "POST",
    headers: headers({ "Content-Type": "application/x-www-form-urlencoded", Cookie: jarHeader() }),
    body: body.toString(),
    signal,
    redirect: "manual",
  });
  return readHtml(response);
}

/**
 * Startpage answers a rate-limited IP with a 302 to `cdn.startpage.com/sp/cdn/error-pages/blocked.html`
 * ("Access Denied - Startpage"). Detect it and stop hammering: further requests only extend the block.
 */
function isBlockedPage(html: string): boolean {
  return html.includes("Access Denied - Startpage") || html.includes("/error-pages/blocked");
}

function assertUsable(html: string): void {
  if (isBlockedPage(html)) throw blockedError();
}

/**
 * Only called when a page produced zero results, so a hit whose snippet merely
 * mentions "rate limit" cannot trigger it. Guards the head of the document.
 */
function assertNotRateLimited(html: string): void {
  if (/too many requests|rate limit/i.test(html.slice(0, 4096))) {
    throw new Error(
      "startpage: rate limited (429) — slow the queries down or route through another IP",
    );
  }
}

/**
 * No client-side cooldown on purpose: a suspension can outlive any guess we make,
 * and a fresh IP must work on the very next call. So we only report the state.
 */
function blockedError(): Error {
  return new Error(
    "startpage: connection suspended by Startpage (high-volume traffic from this IP). " +
      "Switch egress: NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://user:pass@host:port, or pick another VPN node. " +
      "Same IP: open https://www.startpage.com/sp/captcha-block and pass the form.",
  );
}

function cachePut(key: string, results: StartpageResult[]): void {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, { expires: Date.now() + CACHE_TTL_MS, results });
}

// ─── public API ──────────────────────────────────────────────────────────────

export interface StartpageOptions {
  query: string;
  numResults?: number;
  /** 1-5. Pages 2+ cost one extra POST, no challenge. */
  page?: number;
  category?: StartpageCategory;
  signal?: AbortSignal;
  /** Bypass the 60 s result cache (tests, freshness-critical callers). */
  noCache?: boolean;
}

export async function startpageSearch(options: StartpageOptions): Promise<StartpageOutcome> {
  const query = options.query.trim();
  if (!query) throw new Error("startpage: empty query");

  const category = options.category ?? "web";
  const page = Math.min(Math.max(options.page ?? 1, 1), MAX_PAGE);
  const limit = Math.min(Math.max(Math.round(options.numResults ?? DEFAULT_RESULTS), 1), MAX_RESULTS);
  const started = performance.now();
  const key = `${category}:${page}:${limit}:${query.toLowerCase()}`;

  if (!options.noCache) {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) {
      return {
        results: hit.results,
        category,
        timings: { hops: 0, totalMs: performance.now() - started, warmMs: 0, powMs: 0, fetchMs: 0, cached: true },
      };
    }
    if (hit) cache.delete(key);
  }

  const signal = options.signal ?? AbortSignal.timeout(20_000);
  const timings: StartpageTimings = { hops: 0, totalMs: 0, warmMs: 0, powMs: 0, fetchMs: 0, cached: false };

  const fetchPage = async (forceWarm: boolean): Promise<string> => {
    if (forceWarm || !scToken) {
      const warmed = await warm(query, category, signal);
      timings.hops += 3;
      timings.warmMs += warmed.warmMs;
      timings.powMs += warmed.powMs;
      return warmed.html;
    }
    timings.tokenAgeMs = Date.now() - scToken.issuedAt;
    const mark = performance.now();
    timings.hops += 1;
    const html = await postSearch(query, category, page, scToken.value, signal);
    timings.fetchMs += performance.now() - mark;
    return html;
  };

  let html = await fetchPage(false);
  assertUsable(html);
  let results = parseResults(html, category, limit);

  // Two recoverable cases: a stale `sc` returns a page with no results and no
  // challenge, and a fresh page can re-challenge. One warm GET fixes both.
  if (results.length === 0) {
    assertUsable(html);
    assertNotRateLimited(html);
    html = await fetchPage(true);
    results = parseResults(html, category, limit);
  }

  if (results.length === 0) {
    assertUsable(html);
    assertNotRateLimited(html);
    if (category === "news") {
      // Niche queries often have an empty news vertical; serve web instead of failing.
      return startpageSearch({ ...options, category: "web", noCache: true });
    }
    throw new Error(`startpage: no results for "${query}"`);
  }

  const token = pickToken(html);
  if (token) scToken = { value: token, issuedAt: Date.now() };

  timings.totalMs = performance.now() - started;
  if (!options.noCache) cachePut(key, results);
  return { results, timings, category };
}
