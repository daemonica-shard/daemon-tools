# @daemon-tools/adjust

A client for Adjust's [Report Service API](https://dev.adjust.com/en/api/rs-api/csv): the numbers
behind Datascape, as CSV. [`web/`](../../web) uses it to pull the ROAS forecast's report once a day.

```ts
import { AdjustReports } from "@daemon-tools/adjust";

const reports = new AdjustReports({ token: process.env.ADJUST_API_TOKEN! });
const csv = await reports.csv({
  app_token__in: "<app token>",
  date_period: "2026-10-24:2026-12-01", // install days, both included
  dimensions: "day,app,channel,campaign_network",
  metrics: "installs,cost,retention_rate_d7,roas_d7,all_revenue_total_d7",
  utc_offset: "+00:00",
});
```

Things to know as a caller:

- **The token is a person's.** It comes from an Adjust user's profile (Account settings → My
  profile), reads every app that user can see, and stops working when that user resets it. There is
  no read-only or per-app token, so a separate Adjust user that sees only what you need is safer.
- **Columns are named by the slugs you ask for**, the same names a CSV exported from Datascape
  has, so a pull reads like an export. Adjust's byte-order mark is stripped.
- **Datascape's settings are parameters, and the API's defaults differ.** Copy every setting from
  the report you mean (`utc_offset`, `cohort_maturity`, `ad_revenue_sources`, `iap_revenue_mode` …),
  then compare a pull with an export of the same report before relying on it. Two that Datascape
  doesn't show still changed the numbers for Pop Drop: without `ad_spend_mode=network` spend came
  back near zero, and without `attribution_source=first` revenue moved to the network that
  reattributed a player.
- **Cohort metrics:** `retention_rate_dN`, `roas_dN` (revenue ÷ spend), `roas_ad_dN`, and
  `all_revenue_total_dN`: cumulative revenue from install day to day N, which counts installs
  without spend too. Days 0–120 exist (`filters_data`, `full_cohort_periods`). With
  `cohort_maturity=mature`, cells a cohort hasn't reached yet come back as 0.
- **Refusals are passed on as Adjust words them** (`Adjust answered 400: Unsupported metric: …`),
  without retrying. Rate limits, 5xx answers and network errors are retried three times.
