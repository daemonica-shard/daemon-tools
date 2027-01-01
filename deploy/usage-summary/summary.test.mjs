// node --test deploy/usage-summary/summary.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastWeek, message, telegram, WeeklySummary } from "./summary.mjs";

const ZONE = "Etc/GMT-4"; // UTC+4: the sign is inverted in these names
const at = (local) => new Date(`${local}:00+04:00`);
const stamp = (date) => Date.parse(`${date}T00:00:00Z`) / 1000;

const DEC_21 = { from: "2026-12-21", to: "2026-12-27" };
const USAGE = {
  days: { "2026-12-21": 259_300_000, "2026-12-23": 396_800_000 },
  types: { output: 7_800_000, input: 5_300, cacheCreation: 21_800_000, cacheRead: 626_500_000 },
  models: { "claude-haiku-5-5": 1, "claude-opus-5-6": 3, "gpt-5.5-codex": 2 },
  cost: 549.606,
  all: { days: 185, tokens: 13_133_537_325, cost: 8730.78128832 },
};

test("a week is Monday to Sunday by the clock at home, not by UTC", () => {
  // Monday 00:30 at home is still Sunday in UTC.
  assert.deepEqual(lastWeek(at("2027-01-04T00:30"), ZONE), { from: "2026-12-28", to: "2027-01-03", hoursSince: 0 });
  assert.deepEqual(lastWeek(at("2027-01-04T09:00"), ZONE), { from: "2026-12-28", to: "2027-01-03", hoursSince: 9 });
  // Sunday evening still belongs to the week that isn't over.
  assert.deepEqual(lastWeek(at("2027-01-03T23:59"), ZONE), { ...DEC_21, hoursSince: 6 * 24 + 23 });
});

test("the message", () => {
  assert.equal(
    message(DEC_21, USAGE, "2026-12-27"),
    `Claude Code and Codex, Dec 21 to 27

Tokens: 656.1M over 2 active days
  output 7.8M · input 5.3K
  cache write 21.8M · read 626.5M
Equivalent API cost: $549.61
Busiest: Dec 23 (396.8M)
Models: opus-5-6, gpt-5.5-codex, haiku-5-5

All time: 185 days, 13.1B tokens, $8730.78`,
  );
});

test("the message names the days the Mac has not sent", () => {
  const week = { from: "2026-12-28", to: "2027-01-03" };
  const note = (through) => message(week, USAGE, through).split("\n").slice(0, 3).join("|");
  assert.equal(note("2027-01-02"), "Claude Code and Codex, Dec 28 to Jan 3||Not in yet: Jan 3. The Mac hasn't sent that day.");
  assert.equal(note("2026-12-30"), "Claude Code and Codex, Dec 28 to Jan 3||Not in yet: Dec 31 to Jan 3. The Mac hasn't sent those days.");
  // Never heard of, or last heard of before the week began: the whole week is missing.
  for (const through of ["", "2026-12-20"]) {
    assert.match(note(through), /Not in yet: Dec 28 to Jan 3\. The Mac hasn't sent those days\.$/);
  }
  assert.doesNotMatch(message(week, USAGE, "2027-01-04"), /Not in yet/);
});

test("a week without usage still gets its message", () => {
  const text = message(DEC_21, { ...USAGE, days: {}, types: {}, models: {}, cost: 0 }, "2026-12-27");
  assert.equal(text, "Claude Code and Codex, Dec 21 to 27\n\nNo tokens counted.\n\nAll time: 185 days, 13.1B tokens, $8730.78");
});

// A stand-in for Prometheus, Telegram and the state file. `through` is what the Mac has reported.
function setup({ done, through = "2027-01-03" } = {}) {
  const world = { through, done, sent: [], log: [], sendFails: false, saveFails: false };
  const query = async (endpoint, { query: q, start, end }) => {
    if (q.includes("through")) return world.through ? [{ value: [0, String(stamp(world.through))] }] : [];
    if (endpoint === "query") return [{ value: [0, "185"] }];
    assert.equal(end - start, 6 * 86_400, "asks for seven days");
    if (q.includes("cost")) return [{ metric: {}, values: [[start, "12.5"]] }];
    return [{ metric: { type: "output", model: "claude-opus-5-6" }, values: [[start, "1000000"], [end, "2000000"]] }];
  };
  const open = async (now) => {
    const summary = new WeeklySummary({
      timeZone: ZONE,
      query,
      send: async (text) => {
        if (world.sendFails) throw new Error("no Telegram");
        world.sent.push(text);
      },
      load: async () => world.done,
      save: async (day) => {
        if (world.saveFails) throw new Error("read-only");
        world.done = day;
      },
      log: (line) => world.log.push(line),
    });
    await summary.open(now);
    return summary;
  };
  return { world, open };
}

test("sends on Monday at nine, once", async () => {
  const { world, open } = setup({ done: "2026-12-27" });
  const summary = await open(at("2027-01-01T20:00"));
  assert.equal(await summary.check(at("2027-01-03T12:00")), "not due");
  assert.equal(await summary.check(at("2027-01-04T08:55")), "not due");
  assert.equal(await summary.check(at("2027-01-04T09:00")), "sent");
  assert.equal(await summary.check(at("2027-01-04T09:05")), "not due");
  assert.equal(await summary.check(at("2027-01-04T20:00")), "not due");
  assert.equal(world.sent.length, 1);
  assert.match(world.sent[0], /^Claude Code and Codex, Dec 28 to Jan 3\n\nTokens: 3\.0M over 2 active days\n/);
  assert.equal(world.done, "2027-01-03");

  // And the next week on its own Monday.
  world.through = "2027-01-10";
  assert.equal(await summary.check(at("2027-01-11T09:00")), "sent");
  assert.match(world.sent[1], /^Claude Code and Codex, Jan 4 to 10\n/);
});

test("waits for a Mac that sleeps through Monday morning", async () => {
  const { world, open } = setup({ done: "2026-12-27", through: "2027-01-02" });
  const summary = await open(at("2027-01-04T00:00"));
  assert.equal(await summary.check(at("2027-01-04T09:00")), "waiting");
  assert.equal(await summary.check(at("2027-01-04T10:30")), "waiting");
  world.through = "2027-01-03";
  assert.equal(await summary.check(at("2027-01-04T10:35")), "sent");
  assert.doesNotMatch(world.sent[0], /Not in yet/);
});

test("stops waiting in the evening and says what is missing", async () => {
  const { world, open } = setup({ done: "2026-12-27", through: "2027-01-02" });
  const summary = await open(at("2027-01-04T00:00"));
  assert.equal(await summary.check(at("2027-01-04T19:55")), "waiting");
  assert.equal(await summary.check(at("2027-01-04T20:00")), "sent");
  assert.match(world.sent[0], /Not in yet: Jan 3\./);
});

test("tries again when Telegram fails, and only then counts the week as sent", async () => {
  const { world, open } = setup({ done: "2026-12-27" });
  const summary = await open(at("2027-01-04T00:00"));
  world.sendFails = true;
  await assert.rejects(summary.check(at("2027-01-04T09:00")), /no Telegram/);
  assert.equal(world.done, "2026-12-27");
  world.sendFails = false;
  assert.equal(await summary.check(at("2027-01-04T09:05")), "sent");
  assert.equal(world.sent.length, 1);
});

test("a restart neither repeats a message nor loses one", async () => {
  const { world, open } = setup({ done: "2026-12-27" });
  await (await open(at("2027-01-04T09:00"))).check(at("2027-01-04T09:00"));
  assert.equal(await (await open(at("2027-01-04T09:03"))).check(at("2027-01-04T09:05")), "not due");
  assert.equal(world.sent.length, 1);

  // Down all Monday: it goes out when the server is back.
  world.through = "2027-01-11";
  assert.equal(await (await open(at("2027-01-12T15:00"))).check(at("2027-01-12T15:00")), "sent");
  assert.match(world.sent[1], /^Claude Code and Codex, Jan 4 to 10\n/);
});

test("the very first start sends nothing for a week whose Monday has passed", async () => {
  const friday = setup();
  const summary = await friday.open(at("2027-01-01T20:00"));
  assert.equal(await summary.check(at("2027-01-01T20:00")), "not due");
  assert.equal(friday.world.done, "2026-12-27");
  assert.deepEqual(friday.world.log, ["next message: Dec 28 to Jan 3, due Monday 9:00 (Etc/GMT-4)"]);

  const monday = setup();
  const early = await monday.open(at("2027-01-04T08:00"));
  assert.equal(await early.check(at("2027-01-04T09:00")), "sent");
});

test("a state that can't be saved stops it at the start, and never repeats a message", async () => {
  const broken = setup({ done: "2026-12-27" });
  broken.world.saveFails = true;
  await assert.rejects(broken.open(at("2027-01-04T09:00")), /read-only/);

  const { world, open } = setup({ done: "2026-12-27" });
  const summary = await open(at("2027-01-04T00:00"));
  world.saveFails = true;
  await assert.rejects(summary.check(at("2027-01-04T09:00")), /read-only/);
  assert.equal(await summary.check(at("2027-01-04T09:05")), "not due");
  assert.equal(world.sent.length, 1);
});

test("Telegram's errors say what happened without the bot's key", async (t) => {
  const send = telegram("123:SECRET", "42");
  const fails = async (answer) => {
    t.mock.method(globalThis, "fetch", answer);
    return send("hi").then(() => assert.fail("should have failed"), (err) => `${err.message} ${err.cause ?? ""} ${err.stack}`);
  };
  const offline = await fails(async (url) => {
    throw Object.assign(new TypeError(`fetch failed: ${url}`), { cause: { code: "ENOTFOUND" } });
  });
  assert.match(offline, /^Telegram can't be reached: ENOTFOUND/);
  assert.doesNotMatch(offline, /SECRET/);

  const refused = await fails(async () => Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 }));
  assert.match(refused, /^Telegram answered 400: Bad Request: chat not found/);
  assert.doesNotMatch(refused, /SECRET/);
});
