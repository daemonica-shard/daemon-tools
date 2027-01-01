import type { DayUsage } from "./ccusage.js";

export interface Totals {
  days: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  totalCost: number;
}

export function compact(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

export function sum(days: DayUsage[]): Totals {
  const totals: Totals = {
    days: days.length,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    totalCost: 0,
  };
  for (const day of days) {
    totals.inputTokens += day.inputTokens;
    totals.outputTokens += day.outputTokens;
    totals.cacheCreationTokens += day.cacheCreationTokens;
    totals.cacheReadTokens += day.cacheReadTokens;
    totals.totalTokens += day.totalTokens;
    totals.totalCost += day.totalCost;
  }
  return totals;
}
