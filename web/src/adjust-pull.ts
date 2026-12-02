import type { ReportQuery } from "@daemon-tools/adjust";
import { loadAdjustExport } from "@daemon-tools/roas-forecast";
import type { ExportStore } from "./store.js";

/**
 * A report the forecast page pulls from Adjust once a day: every install day from `installsFrom`
 * to yesterday. The query is a Datascape report written out as API parameters, so changing what the
 * page shows means changing it here.
 */
export interface AdjustPull {
  /** First install day, yyyy-mm-dd (UTC). */
  installsFrom: string;
  /** Every parameter except date_period, which each pull sets, and the app token, which the server keeps. */
  query: ReportQuery;
}

const days = (prefix: string, ns: number[]) => ns.map((n) => `${prefix}${n}`);

// Pop Drop on Android, as it was exported from Datascape by hand until December 2026: an API pull of
// Oct 24 – Nov 29 matched that export cell for cell. Added since: cohort revenue, and D60/D90. Its
// app token lives on the server with the API token (ADJUST_APP_TOKEN), not in this public repo.
export const POP_DROP_ANDROID: AdjustPull = {
  // The first campaign that mattered started that day.
  installsFrom: "2026-10-24",
  query: {
    dimensions: "day,app,channel,campaign_network",
    metrics: [
      "installs", "network_ecpi", "cost", "ad_revenue", "revenue", "all_revenue", "gross_profit",
      "iap_purchase_events_verified_passed", "roas", "cohort_revenue",
      ...days("roas_ad_d", [0, 3, 7, 30, 60]),
      ...days("roas_d", [0, 3, 7, 14, 21, 30, 60, 90]),
      ...days("retention_rate_d", [1, 2, 3, 4, 5, 6, 7, 14, 21, 28, 30, 60, 90]),
      "roas_iap_d0", "revenue_total_d0",
      // Cohort revenue for every roas_dN day, so the total counts what installs without spend
      // (organic, untrusted devices) earned instead of estimating it.
      ...days("all_revenue_total_d", [0, 3, 7, 14, 21, 30, 60, 90]),
    ].join(","),
    utc_offset: "+00:00",
    cohort_maturity: "mature",
    ad_revenue_sources: "AdMob,Applovin MAX SDK",
    iap_revenue_mode: "GROSS_85",
    // Datascape doesn't show these two, and the API's defaults differ from what its export had:
    // spend reported by the networks, and revenue booked under the player's first attribution.
    ad_spend_mode: "network",
    attribution_source: "first",
  },
};

export interface DailyPullOptions {
  reports: { csv(query: ReportQuery): Promise<string> };
  store: ExportStore;
  pull: AdjustPull;
  /** The app's token, from Adjust's app list. */
  appToken: string;
  /** UTC hour from which a day's pull is due, once overnight spend imports have landed. Default 6. */
  hour?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

export type PullOutcome = "pulled" | "not due" | "failed";

/**
 * Pulls the report once per UTC day, from `hour` on. A pull that fails is tried again at the next
 * check, and the page keeps the last good one meanwhile.
 */
export class DailyPull {
  private running: Promise<PullOutcome> | null = null;

  constructor(private readonly options: DailyPullOptions) {}

  /** Pulls when today has no pull yet and the hour has come. One at a time. */
  runIfDue(): Promise<PullOutcome> {
    this.running ??= this.check().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Checks now and then every `everyMs`. Returns a function that stops it. */
  start(everyMs = 60 * 60 * 1000): () => void {
    const tick = () => void this.runIfDue();
    tick();
    const timer = setInterval(tick, everyMs);
    return () => clearInterval(timer);
  }

  private async check(): Promise<PullOutcome> {
    const { store, hour = 6, now = () => new Date() } = this.options;
    const at = now();
    const today = isoDay(at);
    // A pull is named by the UTC day it was made.
    const [last] = await store.list();
    if ((last && last.name.slice(0, 10) >= today) || at.getUTCHours() < hour) return "not due";
    return this.pull(at);
  }

  private async pull(at: Date): Promise<PullOutcome> {
    const { reports, store, pull, appToken, log = console.log } = this.options;
    const today = isoDay(at);
    const yesterday = isoDay(new Date(at.getTime() - 86_400_000));
    // The forecast reads the export date from the name, as from Datascape's downloads.
    const name = `${today}_adjust_report_export.csv`;
    try {
      const csv = await reports.csv({ ...pull.query, app_token__in: appToken, date_period: `${pull.installsFrom}:${yesterday}` });
      const loaded = loadAdjustExport(csv, name);
      if (!loaded.ok) {
        throw new Error(loaded.empty ? "the report has no rows with an install date" : `the report has no ${loaded.schema.missing.join(", ")} column`);
      }
      const info = await store.save(name, csv, loaded.cohorts.length);
      log(`adjust pull: saved ${info.name}, installs ${pull.installsFrom} to ${yesterday}, ${info.rows} rows`);
      return "pulled";
    } catch (err) {
      log(`adjust pull: failed, trying again at the next check: ${err instanceof Error ? err.message : String(err)}`);
      return "failed";
    }
  }
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}
