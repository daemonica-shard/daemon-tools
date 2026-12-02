# web

Browser tools for people rather than for Claude, served at `tools.<domain>`. So far one: the ROAS
payback forecast from [`lib/roas-forecast`](../lib/roas-forecast).

| Path | What |
|------|------|
| `/roas-forecast/` | the forecast page, built from the library's page with no data in it |
| `GET /roas-forecast/api/export` | the export the page opens on: the newest daily pull, or the newest upload before the first pull (204 before either) |
| `GET /roas-forecast/api/export?source=pull&id=…` | one export from the list (`source=upload` for an upload) |
| `GET /roas-forecast/api/exports` | every export kept: pulls first, then uploads, each newest first |
| `POST /roas-forecast/api/export` | upload one: `text/csv` body, file name in `X-File-Name` |

An upload is checked with the same reader the page uses, then kept as uploaded. The 10 newest
uploads and the 7 newest pulls stay on disk, and the page lists them to switch between. The file
name matters: the page reads the export date from it.

## Daily pull from Adjust

Once a day, from 06:00 UTC, the server pulls the forecast's report from Adjust's Report Service API
(via [`lib/adjust`](../lib/adjust)) and saves it as `<today>_adjust_report_export.csv`. The report is
written out in [`src/adjust-pull.ts`](src/adjust-pull.ts): Pop Drop on Android, every install day
from Oct 24, 2026 to yesterday, with the metrics and settings of the export that used to be made
by hand in Datascape, plus cohort revenue (so the total counts organic and untrusted installs
exactly) and D60/D90. Changing the report means changing that file.

The pull needs two tokens, kept on the server in `.env` like its other secrets (step 15.4 of
[`deploy/SETUP.md`](../deploy/SETUP.md)): `ADJUST_API_TOKEN` (or a file named by
`ADJUST_TOKEN_FILE`) and the app's `ADJUST_APP_TOKEN`. Without them there is no pull, and the page
works from uploads as before. A failed pull is logged and tried again an hour later; the page keeps
the last good one meanwhile.

## No sign-in

Anyone with a page's address can open it, read the export on it and upload a new one. The root
answers 404 and every response tells search engines to stay out, so the address isn't handed out,
but that is all the protection there is. The page renders uploaded text as text only, so a hostile
upload can show wrong numbers but cannot run code in a visitor's browser.

Deploying it is step 15 of [`deploy/SETUP.md`](../deploy/SETUP.md).

## Local

```sh
pnpm --filter web... build     # the server, its pages, and the libraries they use
pnpm --filter web dev          # http://localhost:3000/roas-forecast/, uploads in web/data (gitignored)
ADJUST_TOKEN_FILE=~/.config/adjust/token ADJUST_APP_TOKEN=<app token> pnpm --filter web dev   # with the pull
pnpm --filter web test
```

Uploads and pulls are real spend and revenue, and this repo is public: keep `DATA_DIR` out of the
repo, or in the default `web/data`, which git ignores.
