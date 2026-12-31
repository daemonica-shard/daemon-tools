import { hostname } from "node:os";
import type { DayUsage } from "./ccusage.js";
import { compact } from "./digest.js";
import { attrs, endpointFromEnv, envelope, localDate, send, TOKEN_TYPES } from "./publish.js";

// Today's running total, sent every few minutes so the dashboard is not blind until the nightly run.
//
// Counted from the transcripts, not taken from Claude Code's own OTLP counters: with session IDs off
// (deploy/SETUP.md 14.4) every open session writes its own running total to one shared series, and
// nothing added up from that is right.
//
// Its own metric names, never the archive's. A day may be published there exactly once, and today is
// still growing. These are plain gauges stamped at the moment of sending: the newest sample is the
// answer, and a missed run costs nothing.

const TOKENS_METRIC = "claude_usage_today_tokens";
const COST_METRIC = "claude_usage_today_cost_USD";
const START_METRIC = "claude_usage_today_start_time_seconds";

function find(days: DayUsage[], now: Date): DayUsage | undefined {
  return days.find((d) => d.period === localDate(now));
}

export function todayPayload(days: DayUsage[], now: Date, instance: string): unknown {
  const today = find(days, now);
  const gauge = (name: string, description: string, points: [number, Record<string, string>][]) => ({
    name,
    description,
    gauge: {
      dataPoints: points.map(([asDouble, labels]) => ({
        timeUnixNano: `${now.getTime()}000000`,
        asDouble,
        attributes: attrs(labels),
      })),
    },
  });

  // Local midnight, matching the day ccusage counts. Without it a Mac that slept through midnight
  // leaves yesterday's total on the dashboard under today's name.
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;

  return envelope(
    [
      // Every type every time, zeros included: the zeros are what clears yesterday after midnight.
      gauge(
        TOKENS_METRIC,
        "Tokens used so far today, counted from the local transcripts",
        Object.entries(TOKEN_TYPES).map(([field, type]) => [Number(today?.[field] ?? 0), { type }]),
      ),
      gauge(COST_METRIC, "Equivalent API cost so far today", [[today?.totalCost ?? 0, {}]]),
      gauge(START_METRIC, "Start of the day these totals belong to", [[midnight, {}]]),
    ],
    instance,
  );
}

export async function publishToday(days: DayUsage[], now: Date): Promise<string> {
  const endpoint = endpointFromEnv();
  if (!endpoint) return "today skipped (CLAUDE_USAGE_OTLP_ENDPOINT/TOKEN unset)";

  await send(endpoint, todayPayload(days, now, hostname()));
  const today = find(days, now);
  return `sent today so far: ${compact(today?.totalTokens ?? 0)} tokens, $${(today?.totalCost ?? 0).toFixed(2)}`;
}
