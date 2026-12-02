import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReportQuery } from "@daemon-tools/adjust";
import { describe, expect, it } from "vitest";
import { DailyPull, POP_DROP_ANDROID, type AdjustPull } from "../src/adjust-pull.js";
import { ExportStore } from "../src/store.js";

const PULL: AdjustPull = { installsFrom: "2026-10-24", query: { dimensions: "day", metrics: "installs" } };
const CSV = [
  "day,installs,cost,retention_rate_d1,retention_rate_d7,roas_d0,roas_d7",
  "2026-10-24,10,20,0.3,0.1,0.1,0.2",
  "2026-10-25,12,24,0.35,0.12,0.1,0.25",
].join("\n");

function setup(answers: Array<string | Error>) {
  const store = new ExportStore(mkdtempSync(join(tmpdir(), "web-pulls-")), 3);
  const queries: ReportQuery[] = [];
  const lines: string[] = [];
  let now = new Date("2026-12-02T07:00:00Z");
  const pull = new DailyPull({
    store,
    pull: PULL,
    appToken: "app123",
    now: () => now,
    log: (line) => lines.push(line),
    reports: {
      csv: async (query) => {
        queries.push(query);
        const next = answers.shift();
        if (next === undefined) throw new Error("the script ran out of answers");
        if (next instanceof Error) throw next;
        return next;
      },
    },
  });
  return { store, pull, queries, lines, at: (iso: string) => (now = new Date(iso)) };
}

describe("daily pull", () => {
  it("pulls every install day up to yesterday, once per UTC day, from 06:00", async () => {
    const t = setup([CSV, CSV]);
    t.at("2026-12-02T05:59:00Z");
    expect(await t.pull.runIfDue()).toBe("not due");
    t.at("2026-12-02T06:00:00Z");
    expect(await t.pull.runIfDue()).toBe("pulled");
    expect(t.queries).toEqual([{ ...PULL.query, app_token__in: "app123", date_period: "2026-10-24:2026-12-01" }]);
    const [saved] = await t.store.list();
    expect(saved).toMatchObject({ name: "2026-12-02_adjust_report_export.csv", rows: 2 });
    expect((await t.store.latest())?.csv).toBe(CSV);

    t.at("2026-12-02T23:59:00Z");
    expect(await t.pull.runIfDue()).toBe("not due");
    t.at("2026-12-03T06:30:00Z");
    expect(await t.pull.runIfDue()).toBe("pulled");
    expect(t.queries[1].date_period).toBe("2026-10-24:2026-12-02");
    expect((await t.store.list()).map((e) => e.name)).toEqual(["2026-12-03_adjust_report_export.csv", "2026-12-02_adjust_report_export.csv"]);
  });

  it("keeps the last good pull when one fails, and tries again at the next check", async () => {
    const t = setup([CSV, new Error("Adjust answered 401: Invalid token"), "day,clicks\n2026-10-24,5", CSV]);
    t.at("2026-12-02T07:00:00Z");
    expect(await t.pull.runIfDue()).toBe("pulled");
    t.at("2026-12-03T07:00:00Z");
    expect(await t.pull.runIfDue()).toBe("failed");
    expect(t.lines.at(-1)).toMatch(/failed.*401: Invalid token/);
    // A report the forecast can't read is a failure too, not a new export.
    t.at("2026-12-03T08:00:00Z");
    expect(await t.pull.runIfDue()).toBe("failed");
    expect(t.lines.at(-1)).toMatch(/has no installs, retention_rate_dN column/);
    expect((await t.store.list()).map((e) => e.name)).toEqual(["2026-12-02_adjust_report_export.csv"]);
    t.at("2026-12-03T09:00:00Z");
    expect(await t.pull.runIfDue()).toBe("pulled");
  });

  it("runs one pull at a time", async () => {
    const t = setup([CSV]);
    const [a, b] = await Promise.all([t.pull.runIfDue(), t.pull.runIfDue()]);
    expect([a, b]).toEqual(["pulled", "pulled"]);
    expect(t.queries).toHaveLength(1);
  });
});

describe("Pop Drop's report", () => {
  const metrics = POP_DROP_ANDROID.query.metrics.split(",");

  // Without cohort revenue for every ROAS day, the forecast falls back to estimating what installs
  // without spend earned, and the total stops counting organic and untrusted installs exactly.
  it("has cohort revenue for every ROAS day", () => {
    const roasDays = metrics.filter((m) => /^roas_d\d+$/.test(m)).map((m) => m.slice("roas_d".length));
    expect(roasDays.length).toBeGreaterThan(0);
    for (const d of roasDays) expect(metrics).toContain(`all_revenue_total_d${d}`);
  });

  it("leaves the dates to each pull, the app token to the server, and repeats no metric", () => {
    expect(POP_DROP_ANDROID.query).not.toHaveProperty("date_period");
    expect(POP_DROP_ANDROID.query).not.toHaveProperty("app_token__in");
    expect(new Set(metrics).size).toBe(metrics.length);
  });
});
