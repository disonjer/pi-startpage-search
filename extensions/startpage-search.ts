// startpage_search: free, keyless web search with Google-index results.
//
// Built for an LLM reader: two lines per hit (`N. Title — url` + snippet),
// no headers, no labels, no HTML/JSON. News hits append `(Source, 3 days ago)`
// to the title line instead of a second line. Repeat queries inside 60 s are
// served from memory with zero network hops.

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  formatSize,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { MAX_RESULTS, startpageSearch, type StartpageResult, type StartpageTimings } from "../lib/startpage.ts";

const DEFAULT_RESULTS = 8;

const StartpageParams = Type.Object({
  query: Type.String({ description: "What to search for." }),
  num_results: Type.Optional(
    Type.Number({
      description: `Results to return (default ${DEFAULT_RESULTS}, max ${MAX_RESULTS} = one SERP page; use page 2-5 for more).`,
    }),
  ),
  page: Type.Optional(Type.Number({ description: "Result page 1-5 (default 1). Page 2+ is one extra request, no penalty." })),
  category: Type.Optional(StringEnum(["web", "news"] as const)),
  timeout: Type.Optional(Type.Number({ description: "Seconds to wait (default 10, max 30)." })),
});

interface StartpageDetails {
  query: string;
  category?: string;
  page?: number;
  resultCount?: number;
  bytes?: number;
  timings?: StartpageTimings;
  savedTo?: string;
  truncated?: boolean;
  error?: string;
}

function format(results: StartpageResult[]): string {
  return results
    .map((result, index) => {
      const meta = result.date ? ` (${result.source ? `${result.source}, ` : ""}${result.date})` : "";
      const head = `${index + 1}. ${result.title}${meta} — ${result.url}`;
      return result.snippet ? `${head}\n   ${result.snippet}` : head;
    })
    .join("\n");
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "startpage_search",
    label: "Startpage Search",
    description: [
      "Search the web through Startpage (Google's index, proxied; no API key, no account).",
      "Compact output: one line per hit (title — url), plus a short snippet for web results.",
      "category=news returns publisher and relative date instead of a snippet.",
      "Use it when web_search comes back empty or rate limited, or when the query must not be",
      "tied to a paid API key. Follow up with web_fetch when a snippet is not enough.",
    ].join(" "),
    promptSnippet: "Search the web via Startpage (free, keyless, Google-index results)",
    promptGuidelines: [
      "Use startpage_search as a fallback when web_search returns no results or is rate limited.",
      "Use startpage_search with category=news for recent events; the output carries publisher and date.",
    ],
    parameters: StartpageParams,

    async execute(_toolCallId, params, signal) {
      const query = params.query.trim();
      const fail = (error: string) => ({
        content: [{ type: "text" as const, text: `Error: ${error}` }],
        details: { query, error } as StartpageDetails,
        isError: true,
      });

      if (!query) return fail("query must not be empty");

      const seconds = Math.min(Math.max(params.timeout ?? 10, 5), 30);
      const timeout = AbortSignal.timeout(seconds * 1000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

      let outcome;
      try {
        outcome = await startpageSearch({
          query,
          numResults: params.num_results ?? DEFAULT_RESULTS,
          page: params.page,
          category: params.category,
          signal: combined,
        });
      } catch (error) {
        if (timeout.aborted && !signal?.aborted) {
          return fail(`timed out after ${seconds}s searching for "${query}"`);
        }
        return fail(error instanceof Error ? error.message : String(error));
      }

      const text = format(outcome.results);
      const bytes = Buffer.byteLength(text, "utf8");
      const truncation = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });

      let output = truncation.content;
      const details: StartpageDetails = {
        query,
        category: outcome.category,
        page: params.page ?? 1,
        resultCount: outcome.results.length,
        bytes,
        timings: outcome.timings,
      };

      if (truncation.truncated) {
        const { mkdtempSync, writeFileSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const dir = mkdtempSync(join(tmpdir(), "pi-startpage-"));
        const file = join(dir, "results.md");
        writeFileSync(file, text, { mode: 0o600 });
        details.savedTo = file;
        details.truncated = true;
        output +=
          `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines` +
          ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).` +
          ` Full results saved to: ${file}]`;
      }

      return {
        content: [{ type: "text" as const, text: output }],
        details,
      };
    },

    renderCall(args, theme) {
      let text =
        theme.fg("toolTitle", theme.bold("startpage_search ")) + theme.fg("accent", args.query ?? "...");
      const extras = [
        args.num_results !== undefined ? `${args.num_results}` : null,
        args.category ?? null,
        args.page && args.page > 1 ? `p${args.page}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      if (extras) text += theme.fg("dim", ` (${extras})`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details as StartpageDetails | undefined;
      if (!details) return new Text(theme.fg("dim", "no results"), 0, 0);
      if (details.error) return new Text(theme.fg("error", details.error), 0, 0);

      const timings = details.timings;
      const meta = [
        timings?.cached ? "cache" : `${(timings?.totalMs ?? 0).toFixed(0)}ms`,
        timings && timings.hops === 1 ? "1 hop" : timings?.hops === 3 ? "warm-up" : null,
        formatSize(details.bytes ?? 0),
      ]
        .filter(Boolean)
        .join(" · ");

      const head = theme.fg("success", `${details.resultCount} results`) + theme.fg("dim", ` · ${meta}`);
      if (!expanded) return new Text(head, 0, 0);

      const body = result.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
      return new Text(`${head}\n${body}`, 0, 0);
    },
  });
}
