import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AdjustReports } from "@daemon-tools/adjust";
import { DailyPull, POP_DROP_ANDROID } from "./adjust-pull.js";
import { createApp } from "./app.js";
import { ExportStore } from "./store.js";

const port = Number(process.env.PORT ?? 3000);
// Uploads and pulls are real spend and revenue: locally this defaults to web/data, which git ignores.
const dataDir = process.env.DATA_DIR ?? "data";
const roasPage = readFileSync(new URL("./pages/roas-forecast.html", import.meta.url), "utf8");
const roasPulls = new ExportStore(join(dataDir, "roas-forecast", "pulls"), 7);

const app = createApp({ roasPage, roasExports: new ExportStore(join(dataDir, "roas-forecast", "exports")), roasPulls });

app.listen(port, () => {
  console.log(`web listening on :${port}, data in ${dataDir}`);
  console.log("  /roas-forecast/  ROAS payback forecast");
  // Both are server secrets, in .env with the rest. Without them the page works from uploads.
  const token = adjustToken();
  const appToken = process.env.ADJUST_APP_TOKEN?.trim();
  if (token && appToken) {
    new DailyPull({ reports: new AdjustReports({ token }), store: roasPulls, pull: POP_DROP_ANDROID, appToken }).start();
    console.log("  Adjust: pulls the forecast's report once a day, from 06:00 UTC");
  } else {
    const missing = [!token && "API token (ADJUST_API_TOKEN or ADJUST_TOKEN_FILE)", !appToken && "app token (ADJUST_APP_TOKEN)"];
    console.log(`  Adjust: no ${missing.filter(Boolean).join(" and no ")}, so no daily pull`);
  }
});

/** The API token from ADJUST_API_TOKEN, or from the file ADJUST_TOKEN_FILE names (handy locally). */
function adjustToken(): string | undefined {
  const direct = process.env.ADJUST_API_TOKEN?.trim();
  if (direct) return direct;
  const file = process.env.ADJUST_TOKEN_FILE;
  if (!file) return undefined;
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch (err) {
    console.error(`Adjust: can't read the API token from ${file}: ${(err as Error).message}`);
    return undefined;
  }
}
