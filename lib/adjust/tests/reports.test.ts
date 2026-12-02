import { describe, expect, it } from "vitest";
import { AdjustError, AdjustReports, type ReportQuery } from "../src/reports.js";

const TOKEN = "SECRET-api-token-0123";
const QUERY: ReportQuery = {
  app_token__in: "abc123",
  date_period: "2026-10-24:2026-12-01",
  dimensions: "day,app,channel",
  metrics: "installs,cost,roas_d7",
  utc_offset: "+00:00",
  ad_revenue_sources: "AdMob,Applovin MAX SDK",
};

function scripted(answers: Array<Response | Error>, retries = 3) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const sleeps: number[] = [];
  const client = new AdjustReports({
    token: TOKEN,
    retries,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      const next = answers.shift();
      if (!next) throw new Error("the script ran out of answers");
      if (next instanceof Error) throw next;
      return next;
    }) as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { client, calls, sleeps };
}

const refusal = (desc: string, status = 400) =>
  new Response(JSON.stringify({ error_code: "request_error", error_desc: desc, source: "API" }), { status });

describe("csv", () => {
  it("asks for the CSV report with the query as given and the token as a bearer header", async () => {
    const { client, calls } = scripted([new Response("day,installs\n2026-10-24,261\n")]);
    expect(await client.csv(QUERY)).toBe("day,installs\n2026-10-24,261\n");
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe("https://automate.adjust.com/reports-service/csv_report");
    // A literal "+" in a query string reads as a space, so the offset must arrive encoded.
    expect(calls[0].url).toContain("utc_offset=%2B00%3A00");
    expect(Object.fromEntries(url.searchParams)).toEqual(QUERY);
    expect(calls[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].url).not.toContain(TOKEN);
  });

  it("drops the byte-order mark Adjust starts its CSV with", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("day,installs\n")]);
    const { client } = scripted([new Response(bytes, { headers: { "content-type": "text/csv; charset=utf-8-sig" } })]);
    expect(await client.csv(QUERY)).toBe("day,installs\n");
  });

  it("passes on what Adjust says is wrong, without retrying", async () => {
    const { client, calls } = scripted([refusal("Unsupported metric: cohort_all_revenue_d7 loc=metrics")]);
    const err = await client.csv(QUERY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdjustError);
    expect((err as AdjustError).status).toBe(400);
    expect((err as Error).message).toBe("Adjust answered 400: Unsupported metric: cohort_all_revenue_d7 loc=metrics");
    expect(calls).toHaveLength(1);
  });

  it("never lets the token into an error", async () => {
    const echoed = scripted([new Response(`bad token ${TOKEN}`, { status: 401 })]);
    const err = await echoed.client.csv(QUERY).catch((e: unknown) => e);
    expect((err as Error).message).toContain("bad token <api token>");
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it("retries rate limits, server and network errors, then gives up", async () => {
    const recovered = scripted([new Response("slow down", { status: 429 }), new Response("busy", { status: 503 }), new TypeError("fetch failed"), new Response("day\n")]);
    await expect(recovered.client.csv(QUERY)).resolves.toBe("day\n");
    expect(recovered.sleeps).toEqual([10_000, 20_000, 30_000]);

    const down = scripted([refusal("Query took too long", 504), new TypeError("fetch failed")], 1);
    const err = await down.client.csv(QUERY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdjustError);
    expect((err as Error).message).toBe("Adjust failed 2 times in a row, last with: fetch failed");
    expect((err as AdjustError).status).toBe(0);
  });

  it("refuses a query without dimensions, metrics or dates, and a client without a token", async () => {
    const { client, calls } = scripted([]);
    await expect(client.csv({ ...QUERY, metrics: "" })).rejects.toThrow("An Adjust report needs metrics");
    const { date_period: _, ...undated } = QUERY;
    await expect(client.csv(undated)).rejects.toThrow("An Adjust report needs date_period");
    expect(calls).toHaveLength(0);
    expect(() => new AdjustReports({ token: " \n" })).toThrow(/needs an API token/);
  });
});
