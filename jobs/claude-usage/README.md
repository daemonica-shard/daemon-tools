# claude-usage

Archives Claude Code token usage before Claude Code deletes it, and posts a weekly summary to
Telegram.

## Why

On a Max plan there is no billing page to read, so the only record of what you actually consumed is
the session transcripts under `~/.claude/projects/**/*.jsonl` — and those are pruned on
`cleanupPeriodDays` (30 by default). [`ccusage`](https://github.com/ryoppippi/ccusage) reads them
and reports beautifully, but it can only ever see the surviving window: run it in December and your
June is simply gone.

This job runs ccusage on a schedule and merges each report into a permanent archive, so the window
slides but the history accumulates.

`/usage` inside Claude Code remains the authority on **plan limits** (the 5-hour and weekly windows).
This job measures **tokens**, which is a different question — the two will not agree, and neither is
wrong.

## What it does

1. Shells out to `npx ccusage daily --json`.
2. Merges the result into `~/.claude-usage/archive.json`, keyed by date.
3. Publishes each newly finished day to Prometheus, so the Grafana panels keep moving.
4. With `--digest`, formats the last 7 days and sends it to Telegram.

With `--today` it does none of that, and only sends [today's running total](#todays-running-total).

The merge takes the **larger** reading for any day it already holds. A day inside the window can
only grow as you work; a day that has aged out vanishes from the report rather than returning
smaller — so max is what preserves pruned history.

### Time zone

"Can only grow" is true only while midnight stays put. Take the Mac to another time zone and every day
in the window is recounted with different hours in it. The merge keeps whichever version is larger, so
some late-evening hours end up in two days and the archive slowly drifts too high.

So set `TZ` in the env file to your home zone. The job and the ccusage it starts both follow it, and
days keep the same edges wherever the Mac is. launchd still goes by the Mac's own clock, which is fine:
a run that comes before midnight at home sends that day the next night.

## Scope

Local to the machine it runs on. It reads *this* Mac's transcripts, and only while the machine is
awake. Claude Code usage from another laptop, or from the web app, is invisible to it.

## Usage

```sh
pnpm --filter claude-usage build

node dist/index.js                 # refresh the archive, publish finished days
node dist/index.js --today         # only send today's running total
node dist/index.js --digest        # also send the digest to Telegram
node dist/index.js --dry-run       # print the digest instead of sending
node dist/index.js --days 30       # widen the digest window
node dist/index.js --no-publish    # refresh only, leave Prometheus alone
```

These run with your shell's settings. `launchd/run.sh` takes the same flags and reads the env file
first, so use that one when the Mac is away from home.

| Variable | Meaning |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Same bot as the CI build notifications. Unset → digest skipped, not failed. |
| `TELEGRAM_CHAT_ID` | Target chat. Unset → digest skipped. |
| `CLAUDE_USAGE_ARCHIVE` | Archive path. Default `~/.claude-usage/archive.json`. |
| `CLAUDE_USAGE_OTLP_ENDPOINT` | OTLP base, e.g. `https://otel.<domain>/api/v1/otlp`. Unset → publish skipped, not failed. |
| `CLAUDE_USAGE_OTLP_TOKEN` | The server's `OTEL_INGEST_TOKEN`. Unset → publish skipped. |
| `TZ` | [Time zone](#time-zone) the days are counted in, e.g. `Europe/Berlin`. Unset → the Mac's own, which changes on a trip. |
| `CCUSAGE_SPEC` | npx spec for ccusage. Default `ccusage@latest`; pin here if a release breaks the JSON shape. |

## Publishing to Prometheus

The archive on this Mac is the source of truth; Prometheus is a projection of it that Grafana can
draw. Each finished day is sent once as a gauge stamped at that day's `00:00 UTC`, under the same
metric names the [backfill](backfill/README.md) seeded — the series has to be continuous across the
two eras or every panel gets a seam on the day this job took over.

Three consequences worth knowing:

- **The archive panels run a day behind.** Today is never published: its total is still growing, and
  a day may only ever be sent once. The dashboard's stat panels `sum_over_time()` every sample in
  range, so a second sample for a day it already holds silently inflates the totals. "Today so
  far" covers the present; this covers the record.
- **Backdated samples need a window.** A day's sample is always in the past, which Prometheus
  rejects at its default `out_of_order_time_window` of `0`. `deploy/prometheus/prometheus.yml` sets
  `7d`, sized for a laptop that slept rather than for the ordinary one-day lag. `WINDOW_DAYS` in
  `src/index.ts` must match it.
- **Days past that window are written off**, named once in the log. Only the promtool block import
  can recover those.

State lives in `~/.claude-usage/published.json`, next to the archive: the days already dealt with,
so nothing is sent twice. A first run publishes *only yesterday* and writes off everything earlier —
those days are already in Prometheus from the promtool import, and re-sending one whose value moved
by a rounding step is a duplicate-sample error that fails the batch. To fill a known gap, say so:

```sh
node dist/index.js --publish-since 2026-08-12    # only days Prometheus does not already hold
```

The archive lives outside the repo on purpose — **this repo is public**, and the archive is a record
of your personal working hours.

### Today's running total

Every 30 minutes `--today` counts today again from the transcripts and sends the result, for the
dashboard's "Today so far" tile. It has its own metric names (`claude_usage_today_*`) and never
touches the archive. A missed run costs nothing: the next one sends the full number.

The tile's queries rely on two things:

- **Each total says which day it belongs to**, as midnight in the job's [time zone](#time-zone), in
  `claude_usage_today_start_time_seconds`. The tile drops anything from an earlier day. Without that,
  a Mac that slept through midnight would show yesterday's total as today's.
- **They take the `max` across instances, not the `sum`.** The instance is the hostname, and macOS
  changes that from network to network, so a sum would count one Mac's day twice.

Claude Code's own live counters are no substitute, so they are switched off
([SETUP.md](../../deploy/SETUP.md), 14.4 has the reason).

## Scheduling (macOS)

```sh
REPO=$(git rev-parse --show-toplevel)

# Secrets and PATH in one 600 file, so they stay out of the plists. TZ is filled in from the Mac's
# clock, so run this at home or type your home zone instead.
mkdir -p ~/.claude-usage
cat > ~/.claude-usage/env <<EOF
PATH=$(dirname "$(which node)"):/usr/bin:/bin
NODE=$(which node)
TZ=$(readlink /etc/localtime | sed 's#.*/zoneinfo/##')
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
CLAUDE_USAGE_OTLP_ENDPOINT=https://otel.<domain>/api/v1/otlp
CLAUDE_USAGE_OTLP_TOKEN=...
EOF
chmod 600 ~/.claude-usage/env

chmod +x "$REPO/jobs/claude-usage/launchd/run.sh"

for job in archive today digest; do
  sed -e "s#REPO#$REPO#g" -e "s#HOME#$HOME#g" \
    "$REPO/jobs/claude-usage/launchd/com.daemonica.claude-usage.$job.plist" \
    > ~/Library/LaunchAgents/com.daemonica.claude-usage.$job.plist
  launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.daemonica.claude-usage.$job.plist
done
```

Archive runs nightly at 03:10, today's total goes out every 30 minutes, and the digest goes out Monday
at 09:00. Unlike cron, launchd runs a missed calendar interval when the machine next wakes, so a
sleeping laptop does not silently skip nights.

**`PATH` matters.** launchd gives an agent almost no environment: no shell profile, so no nvm, so
neither `node` nor the `npx` this job shells out to. That is what the env file is for. If you switch
Node versions with nvm, update it.

Check on it:

```sh
launchctl list | grep claude-usage      # second column is the last exit status; 0 is good
tail -f ~/Library/Logs/claude-usage.log
launchctl kickstart -p "gui/$(id -u)/com.daemonica.claude-usage.digest"   # force a run now
```

To remove:

```sh
for job in archive today digest; do
  launchctl bootout "gui/$(id -u)/com.daemonica.claude-usage.$job"
  rm ~/Library/LaunchAgents/com.daemonica.claude-usage.$job.plist
done
```

## Tests

```sh
pnpm --filter claude-usage test
```

Covers the merge rule (including that pruned days survive), what gets published and digest formatting.
The ccusage call itself is not mocked — it is one `execFile` with a JSON parse, and mocking it would
test the mock.
