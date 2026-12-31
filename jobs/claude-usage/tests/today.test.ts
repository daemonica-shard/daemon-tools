import { describe, expect, it } from "vitest";
import type { DayUsage } from "../src/ccusage.js";
import { todayPayload } from "../src/today.js";

function day(period: string, outputTokens: number, totalCost: number): DayUsage {
  return {
    period,
    inputTokens: 10,
    outputTokens,
    cacheCreationTokens: 20,
    cacheReadTokens: 30,
    totalTokens: outputTokens + 60,
    totalCost,
  };
}

interface Emitted {
  resourceMetrics: {
    scopeMetrics: {
      metrics: {
        name: string;
        gauge: { dataPoints: { timeUnixNano: string; asDouble: number; attributes: { value: { stringValue: string } }[] }[] };
      }[];
    }[];
  }[];
}

// { metric name: { type label, or "" without one: value } }
function emit(days: DayUsage[], now: Date) {
  const { metrics } = (todayPayload(days, now, "test-host") as Emitted).resourceMetrics[0].scopeMetrics[0];
  const values = Object.fromEntries(
    metrics.map((m) => [
      m.name,
      Object.fromEntries(m.gauge.dataPoints.map((p) => [p.attributes[0]?.value.stringValue ?? "", p.asDouble])),
    ]),
  );
  const stamps = metrics.flatMap((m) => m.gauge.dataPoints.map((p) => p.timeUnixNano));
  return { values, stamps };
}

describe("todayPayload", () => {
  const noon = new Date(2026, 7, 15, 12, 0, 0);
  const days = [day("2026-08-14", 900, 9), day("2026-08-15", 100, 1.5)];

  it("sends today's totals, not the day before's", () => {
    const { values } = emit(days, noon);
    expect(values.claude_usage_today_tokens).toEqual({ input: 10, output: 100, cacheCreation: 20, cacheRead: 30 });
    expect(values.claude_usage_today_cost_USD).toEqual({ "": 1.5 });
  });

  // Prometheus keeps answering with the last value it was given, so silence would leave yesterday's
  // total standing.
  it("sends zeros when nothing has been used yet today", () => {
    const { values } = emit(days, new Date(2026, 7, 16, 0, 5, 0));
    expect(values.claude_usage_today_tokens).toEqual({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0 });
    expect(values.claude_usage_today_cost_USD).toEqual({ "": 0 });
  });

  it("carries the local midnight its day started at", () => {
    const { values } = emit(days, noon);
    expect(values.claude_usage_today_start_time_seconds).toEqual({ "": new Date(2026, 7, 15).getTime() / 1000 });
  });

  it("stamps every point at the moment of sending", () => {
    const { stamps } = emit(days, noon);
    expect(new Set(stamps)).toEqual(new Set([`${noon.getTime()}000000`]));
  });

  // A day may be published there exactly once: the range totals add up every sample they find.
  it("stays out of the archive's metrics", () => {
    expect(Object.keys(emit(days, noon).values).some((name) => name.includes("archive"))).toBe(false);
  });
});
