import { setTimeout as delay } from "node:timers/promises";

// Adjust's Report Service API: the numbers behind Datascape, as CSV with one row per combination of
// the requested dimensions. Columns are named by the requested slugs (installs, cost,
// retention_rate_d7, roas_d7 …), as in a CSV exported from Datascape.
//
// Datascape's report settings are query parameters here, and where a parameter is left out the
// API's default applies, which need not be what Datascape showed. Two that change the numbers:
// `ad_spend_mode` (the default left an app's network spend out almost entirely) and
// `attribution_source` (the default, dynamic, books a reattributed player's revenue under the network
// that reattributed them; a Datascape export had it under the first one). Compare a pull with an
// export of the same report before trusting it.
//
// https://dev.adjust.com/en/api/rs-api/csv

export const CSV_REPORT_URL = "https://automate.adjust.com/reports-service/csv_report";

/** Query parameters as Adjust names them: dimensions, metrics, date_period, app_token__in … */
export type ReportQuery = Readonly<Record<string, string>>;

export interface AdjustReportsOptions {
  /** An Adjust user's API token (Account settings → My profile). It reads every app that user can. */
  token: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Retries after a network error, a 429 or a 5xx answer. Default 3. */
  retries?: number;
}

export class AdjustError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when no answer came back. */
    readonly status: number,
  ) {
    super(message);
    this.name = "AdjustError";
  }
}

const REQUIRED = ["dimensions", "metrics", "date_period"] as const;

export class AdjustReports {
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retries: number;

  constructor(options: AdjustReportsOptions) {
    const token = options.token?.trim();
    if (!token) throw new Error("Adjust's Report Service API needs an API token");
    this.token = token;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => delay(ms));
    this.retries = options.retries ?? 3;
  }

  /** The report as CSV text, without the byte-order mark Adjust puts first. */
  async csv(query: ReportQuery): Promise<string> {
    for (const key of REQUIRED) if (!query[key]) throw new Error(`An Adjust report needs ${key}`);
    const url = `${CSV_REPORT_URL}?${new URLSearchParams(query)}`;
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      let reason: string;
      try {
        const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.token}` } });
        const text = await res.text();
        if (res.ok) return text.replace(/^﻿/, "");
        status = res.status;
        reason = this.scrub(describe(text)).slice(0, 300);
        if (res.status < 500 && res.status !== 429) {
          throw new AdjustError(`Adjust answered ${res.status}: ${reason}`, res.status);
        }
      } catch (err) {
        if (err instanceof AdjustError) throw err;
        reason = this.scrub(err instanceof Error ? err.message : String(err));
      }
      if (attempt >= this.retries) {
        throw new AdjustError(`Adjust failed ${attempt + 1} times in a row, last with: ${reason}`, status);
      }
      await this.sleep(10_000 * (attempt + 1));
    }
  }

  // The token travels in a header, which errors don't carry, but a server can echo it back.
  private scrub(text: string): string {
    return text.split(this.token).join("<api token>");
  }
}

/** Adjust explains a refusal in JSON: {"error_code": …, "error_desc": "Unsupported metric: …"}. */
function describe(text: string): string {
  try {
    const body = JSON.parse(text) as { error_desc?: unknown };
    if (typeof body?.error_desc === "string") return body.error_desc;
  } catch {
    // Not JSON: pass the text on.
  }
  return text.trim();
}
