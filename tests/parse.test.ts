// Offline parser tests: no network, no Startpage, no tokens.
// Run with `npm test` (node --test, TS via Node's type stripping).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseNewsResults, parseWebResults } from "../lib/startpage.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(join(here, "fixtures", name), "utf8");

const web = parseWebResults(fixture("web.html"), 20);
const news = parseNewsResults(fixture("news.html"), 20);

test("web: respects the limit", () => {
  assert.equal(parseWebResults(fixture("web.html"), 2).length, 2);
});

test("web: caps three hits per domain", () => {
  const postgres = web.filter((r) => r.url.includes("postgresql.org"));
  assert.equal(postgres.length, 3);
});

test("web: normalizes tracking params and dedupes", () => {
  assert.equal(new Set(web.map((r) => r.url)).size, web.length);
  assert.ok(web.every((r) => !r.url.includes("utm_")), "utm params must be stripped");
  assert.ok(web.every((r) => !r.url.includes("ref=")), "ref param must be stripped");
});

test("web: strips date prefix, tags and entities from snippets", () => {
  const so = web.find((r) => r.url.includes("stackoverflow.com"));
  assert.ok(so, "stackoverflow hit missing");
  assert.ok(!so.snippet.startsWith("17 May 2026"), "date prefix leaked");
  assert.ok(!so.snippet.includes("<b>"), "html leaked");
  assert.ok(!so.snippet.includes("&quot;"), "entity leaked");
  assert.ok(so.snippet.includes('" Vacuum Analyze "'), "quotes must be decoded");
  assert.ok(!so.snippet.startsWith("17"), "date prefix leaked into the first char");
});

test("web: snippets stay within the cap", () => {
  assert.ok(web.every((r) => r.snippet.length <= 171));
});

test("web: hit without a description still parses", () => {
  const bare = web.find((r) => r.url.includes("example.org"));
  assert.ok(bare, "snippetless hit dropped");
  assert.equal(bare.snippet, "");
});

test("news: unwraps redirectURL and keeps publisher + date", () => {
  assert.equal(news.length, 3);
  assert.ok(news.every((r) => r.url.startsWith("https://") && !r.url.includes("airfind")));
  assert.equal(news[0].source, "Hackaday");
  assert.equal(news[0].date, "a day ago");
  assert.equal(news[1].source, "New Atlas");
  assert.equal(news[2].source, "How-To Geek");
  assert.equal(news[2].title, "My decade-old laptop couldn't keep up with Windows");
});

test("news: publisher line survives an ad block in between", () => {
  assert.equal(news[1].date, "3 days ago");
});
