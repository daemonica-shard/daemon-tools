import { describe, expect, it } from "vitest";
import type { DayUsage } from "../src/ccusage.js";
import { compact, sum } from "../src/totals.js";

function day(period: string, totalTokens: number): DayUsage {
  return {
    period,
    inputTokens: 10,
    outputTokens: 20,
    cacheCreationTokens: 30,
    cacheReadTokens: 40,
    totalTokens,
    totalCost: totalTokens / 1000,
  };
}

describe("compact", () => {
  it("scales to K, M and B", () => {
    expect(compact(985)).toBe("985");
    expect(compact(12_300)).toBe("12.3K");
    expect(compact(4_120_000)).toBe("4.1M");
    expect(compact(985_004_038)).toBe("985.0M");
    expect(compact(1_250_000_000)).toBe("1.3B");
  });
});

describe("sum", () => {
  it("totals every token column", () => {
    const totals = sum([day("2026-06-01", 100), day("2026-06-02", 200)]);
    expect(totals).toMatchObject({
      days: 2,
      inputTokens: 20,
      outputTokens: 40,
      cacheCreationTokens: 60,
      cacheReadTokens: 80,
      totalTokens: 300,
    });
  });
});
