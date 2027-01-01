// Posts last week's token usage, Monday to Sunday, to Telegram every Monday morning.
//
// It runs here and not on the Mac so that a Mac asleep or offline at 09:00 no longer costs the week its
// message. The counting stays on the Mac: jobs/claude-usage sends each finished day at night, and this
// only reads what has arrived in Prometheus. So it waits until the Mac has sent Sunday. If that has not
// happened by the evening, it sends what there is and names the missing days.
//
// One file, no dependencies, no build: docker-compose.yml runs it on a stock Node image.
//
//   node summary.mjs           check every five minutes, for as long as the container runs
//   node summary.mjs --print   print last week's message and stop, without sending anything

import { readFile, rename, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const SEND_FROM = 9; // Monday, o'clock in USAGE_TZ
const SEND_BY = 20; // from then on it no longer waits for the Mac
const CHECK_EVERY_MS = 5 * 60_000;

// As jobs/claude-usage names them (src/publish.ts). Each day is one sample, stamped at its own 00:00 UTC
// whatever zone it was counted in, so dates here are plain YYYY-MM-DD strings.
const TOKENS = "claude_usage_archive_daily_tokens";
const COST = "claude_usage_archive_daily_cost_USD";
const THROUGH = "claude_usage_archive_through_time_seconds";

const stamp = (date) => Date.parse(`${date}T00:00:00Z`) / 1000;
const dateOf = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
const shift = (date, days) => dateOf(stamp(date) + days * 86_400);

/** The last full Monday to Sunday by the clock in `timeZone`, and the hours since it ended. */
export function lastWeek(now, timeZone) {
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
  });
  const { year, month, day, hour } = Object.fromEntries(clock.formatToParts(now).map((p) => [p.type, p.value]));
  const today = `${year}-${month}-${day}`;
  const sinceMonday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = shift(today, -sinceMonday);
  return { from: shift(monday, -7), to: shift(monday, -1), hoursSince: sinceMonday * 24 + Number(hour) };
}

/** The last day the Mac says it is done with, or "" when it has not said so in a month. */
async function readThrough(query) {
  // The max, because the Mac's name, and with it the series, changes from network to network.
  const [latest] = await query("query", { query: `max(last_over_time(${THROUGH}[30d]))` });
  return latest ? dateOf(Number(latest.value[1])) : "";
}

async function readUsage(query, { from, to }) {
  const week = { start: stamp(from), end: stamp(to), step: 86_400 };
  const [tokens, costs, allDays, allTokens, allCost] = await Promise.all([
    query("query_range", { query: `sum by (type, model) (${TOKENS})`, ...week }),
    query("query_range", { query: `sum(${COST})`, ...week }),
    query("query", { query: `count_over_time(sum(${TOKENS})[5y:1d])` }),
    query("query", { query: `sum(sum_over_time(${TOKENS}[5y]))` }),
    query("query", { query: `sum(sum_over_time(${COST}[5y]))` }),
  ]);

  const usage = { days: {}, types: {}, models: {}, cost: 0 };
  const add = (to, key, n) => (to[key] = (to[key] ?? 0) + n);
  for (const { metric, values } of tokens) {
    for (const [at, value] of values) {
      add(usage.days, dateOf(at), Number(value));
      add(usage.types, metric.type, Number(value));
      add(usage.models, metric.model, Number(value));
    }
  }
  for (const { values } of costs) for (const [, value] of values) usage.cost += Number(value);

  const single = ([result]) => Number(result?.value[1] ?? 0);
  return { ...usage, all: { days: single(allDays), tokens: single(allTokens), cost: single(allCost) } };
}

function compact(n = 0) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

const label = (date) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** "Jan 3", "Dec 21 to 27" or "Dec 28 to Jan 3". */
function span(from, to) {
  if (from === to) return label(from);
  return `${label(from)} to ${from.slice(0, 7) === to.slice(0, 7) ? Number(to.slice(8)) : label(to)}`;
}

const byTokens = (counts) => Object.entries(counts).sort((a, b) => b[1] - a[1]);

// Plain text, no Markdown: Telegram's parsers choke on an unescaped `-` or `.`.
export function message({ from, to }, usage, through) {
  const lines = [`Claude Code and Codex, ${span(from, to)}`, ""];

  if (through < to) {
    const missing = through < from ? from : shift(through, 1);
    lines.push(`Not in yet: ${span(missing, to)}. The Mac hasn't sent ${missing === to ? "that day" : "those days"}.`, "");
  }

  const days = byTokens(usage.days);
  if (days.length) {
    const [busiest, most] = days[0];
    const { output, input, cacheCreation, cacheRead } = usage.types;
    lines.push(
      `Tokens: ${compact(days.reduce((sum, [, n]) => sum + n, 0))} over ${days.length} active ${days.length === 1 ? "day" : "days"}`,
      `  output ${compact(output)} · input ${compact(input)}`,
      `  cache write ${compact(cacheCreation)} · read ${compact(cacheRead)}`,
      `Equivalent API cost: $${usage.cost.toFixed(2)}`,
      `Busiest: ${label(busiest)} (${compact(most)})`,
      `Models: ${byTokens(usage.models).map(([model]) => model.replace(/^claude-/, "")).join(", ")}`,
    );
  } else {
    lines.push("No tokens counted.");
  }

  const { all } = usage;
  lines.push("", `All time: ${all.days} days, ${compact(all.tokens)} tokens, $${all.cost.toFixed(2)}`);
  return lines.join("\n");
}

/**
 * Sends each week's message once. `load` and `save` keep the Sunday of the last week dealt with, so a
 * restart neither repeats a message nor loses one that came due while the server was down.
 */
export class WeeklySummary {
  #done;

  constructor({ timeZone, query, send, load, save, log }) {
    Object.assign(this, { timeZone, query, send, load, save, log });
  }

  /** Picks up where the last run stopped. The very first run skips a week whose time has already come. */
  async open(now) {
    const week = lastWeek(now, this.timeZone);
    this.#done = (await this.load()) ?? (week.hoursSince < SEND_FROM ? shift(week.to, -7) : week.to);
    // Written back at once: if the folder can't be written to, stop here, not after every message.
    await this.save(this.#done);
    const next = this.#done < week.to ? week : { from: shift(week.to, 1), to: shift(week.to, 7) };
    this.log(`next message: ${span(next.from, next.to)}, due Monday ${SEND_FROM}:00 (${this.timeZone})`);
  }

  async check(now) {
    const week = lastWeek(now, this.timeZone);
    if (week.to <= this.#done || week.hoursSince < SEND_FROM) return "not due";

    const through = await readThrough(this.query);
    if (through < week.to && week.hoursSince < SEND_BY) {
      this.log(`waiting for the Mac: ${through ? `it has sent everything up to ${label(through)}` : "nothing from it in a month"}`);
      return "waiting";
    }

    await this.send(message(week, await readUsage(this.query, week), through));
    // Before saving, so that a failed save can't send the same week again in five minutes.
    this.#done = week.to;
    this.log(`sent ${span(week.from, week.to)}`);
    await this.save(week.to);
    return "sent";
  }
}

export function prometheus(base) {
  return async (endpoint, params) => {
    const res = await fetch(`${base}/api/v1/${endpoint}?${new URLSearchParams(params)}`, {
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json();
    if (body.status !== "success") throw new Error(`Prometheus answered ${res.status}: ${body.error}`);
    return body.data.result;
  };
}

export function telegram(botToken, chatId) {
  return async (text) => {
    let res;
    try {
      res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // Rewritten, never passed on: the address holds the bot's key, and fetch can quote it.
      throw new Error(`Telegram can't be reached: ${err.cause?.code ?? err.name}`);
    }
    if (!res.ok) {
      const { description = "no reason given" } = await res.json().catch(() => ({}));
      throw new Error(`Telegram answered ${res.status}: ${description}`);
    }
  };
}

function file(path) {
  return {
    async load() {
      try {
        return JSON.parse(await readFile(path, "utf8")).done;
      } catch (err) {
        if (err.code === "ENOENT") return undefined;
        throw err;
      }
    },
    async save(done) {
      await writeFile(`${path}.tmp`, `${JSON.stringify({ done })}\n`);
      await rename(`${path}.tmp`, path);
    },
  };
}

async function main() {
  const { PROMETHEUS_URL, USAGE_TZ, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, STATE_FILE } = process.env;
  const timeZone = USAGE_TZ || "UTC";
  const query = prometheus(PROMETHEUS_URL || "http://prometheus:9090");

  if (process.argv.includes("--print")) {
    const week = lastWeek(new Date(), timeZone);
    console.log(message(week, await readUsage(query, week), await readThrough(query)));
    return;
  }

  // As process 1 in a container, Node would otherwise ignore the signal and be killed 10 s later.
  process.on("SIGTERM", () => process.exit(0));

  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are not both set, so there is nothing to do");
    setInterval(() => {}, 2 ** 30); // stay up: exiting would only make Docker start it again
    return;
  }

  let last;
  const log = (line) => {
    if (line !== last) console.log(line); // a wait or an outage lasts hours; say it once
    last = line;
  };

  const summary = new WeeklySummary({
    timeZone,
    query,
    send: telegram(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID),
    ...file(STATE_FILE || "/home/node/usage-summary.json"),
    log,
  });
  await summary.open(new Date());

  const tick = async () => {
    await summary.check(new Date()).catch((err) => {
      const cause = err.cause?.code ?? err.cause?.message; // fetch itself only says "fetch failed"
      log(`failed, trying again in five minutes: ${err.message}${cause ? ` (${cause})` : ""}`);
    });
    setTimeout(tick, CHECK_EVERY_MS - (Date.now() % CHECK_EVERY_MS)); // on the clock, so 9:00 means 9:00
  };
  await tick();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`usage-summary: ${err.message}`);
    process.exit(1);
  });
}
