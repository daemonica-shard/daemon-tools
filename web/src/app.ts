import express from "express";
import { loadAdjustExport } from "@daemon-tools/roas-forecast";
import type { ExportInfo, ExportStore, SavedExport } from "./store.js";

export interface AppOptions {
  /** The forecast page, built to read and save its export at `api/export`. */
  roasPage: string;
  /** What people upload. */
  roasExports: ExportStore;
  /** The daily Adjust pulls, when the server makes them. The page opens on the newest. */
  roasPulls?: ExportStore;
  /** Largest accepted upload, in bytes. The page itself refuses files over 15 MB. */
  maxUpload?: number;
}

const ROAS = "/roas-forecast";

type Source = "pull" | "upload";

/**
 * There is no sign-in: anyone with a page's address can open it and upload. The root answers 404
 * and every response asks search engines to stay out, so the address isn't handed out, but that is
 * all the protection there is.
 */
export function createApp({ roasPage, roasExports, roasPulls, maxUpload = 20 * 1024 * 1024 }: AppOptions): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // Without it Express treats /roas-forecast and /roas-forecast/ as one path, and the redirect below would loop.
  app.enable("strict routing");
  // Caddy, inside the Docker network, is the only client: req.ip is then the visitor it forwards.
  app.set("trust proxy", "uniquelocal");
  app.use((_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      "X-Robots-Tag": "noindex, nofollow",
    });
    next();
  });

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  // The page finds its API at `api/export` relative to itself, which needs the trailing slash.
  app.get(ROAS, (_req, res) => res.redirect(301, `${ROAS}/`));
  app.get(`${ROAS}/`, (_req, res) => {
    res.set("Cache-Control", "no-cache").type("html").send(roasPage);
  });

  const tagged = (source: Source, e: SavedExport | null) => (e ? { ...e, source } : null);
  const storeFor = (source: unknown) => (source === "pull" ? roasPulls : source === "upload" ? roasExports : undefined);

  // The newest daily pull, or the newest upload before the first pull. `?source=pull&id=…` (or
  // upload) asks for one from the list below instead.
  app.get(`${ROAS}/api/export`, async (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      const { source, id } = req.query;
      let found;
      if (id !== undefined) {
        const store = storeFor(source);
        found = store && typeof id === "string" ? tagged(source as Source, await store.get(id)) : null;
        if (!found) {
          res.status(404).json({ error: "That export is no longer kept." });
          return;
        }
      } else {
        found = tagged("pull", (await roasPulls?.latest()) ?? null) ?? tagged("upload", await roasExports.latest());
      }
      if (!found) {
        res.status(204).end();
        return;
      }
      res.json({ id: found.id, source: found.source, name: found.name, uploadedAt: found.uploadedAt, csv: found.csv });
    } catch (err) {
      fail(res, err);
    }
  });

  // Every export kept, to switch between: the pulls first, then uploads, each newest first.
  app.get(`${ROAS}/api/exports`, async (_req, res) => {
    try {
      const entry = (source: Source) => (i: ExportInfo) => ({ id: i.id, source, name: i.name, uploadedAt: i.uploadedAt, rows: i.rows });
      const pulls = roasPulls ? (await roasPulls.list()).map(entry("pull")) : [];
      const uploads = (await roasExports.list()).map(entry("upload"));
      res.set("Cache-Control", "no-store").json({ exports: [...pulls, ...uploads] });
    } catch (err) {
      fail(res, err);
    }
  });

  app.post(`${ROAS}/api/export`, express.text({ type: "text/csv", limit: maxUpload }), async (req, res) => {
    try {
      if (typeof req.body !== "string") {
        res.status(415).json({ error: "Send the export as text/csv." });
        return;
      }
      const name = fileName(req.get("x-file-name"));
      // The same reader the page uses, so the server never keeps a file the page cannot open.
      const loaded = loadAdjustExport(req.body, name);
      if (!loaded.ok) {
        res.status(422).json({
          error: loaded.empty
            ? `${name} has no rows with an install date.`
            : `${name} has no ${loaded.schema.missing.join(", ")} column. Export the Adjust report grouped by day, with installs, cost, roas_dN and retention_rate_dN.`,
        });
        return;
      }
      const info = await roasExports.save(name, req.body, loaded.cohorts.length);
      console.log(`roas-forecast: ${req.ip} uploaded ${info.name} (${info.rows} rows) as ${info.id}`);
      res.status(201).json({ id: info.id, source: "upload", name: info.name, uploadedAt: info.uploadedAt });
    } catch (err) {
      fail(res, err);
    }
  });

  // Body-parser errors (an upload over the limit, a bad charset) arrive here with their status.
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = (err as { status?: number }).status;
    if (status === 413) {
      res.status(413).json({ error: `The export is over ${Math.round(maxUpload / 1024 / 1024)} MB.` });
      return;
    }
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: (err as Error).message });
      return;
    }
    fail(res, err);
  });

  return app;
}

/** The name as shown on the page and kept for the export date: no folders, no control characters. */
export function fileName(raw: string | undefined): string {
  let name = raw ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // Not percent-encoded: use it as sent.
  }
  name = (name.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 160);
  return name || "export.csv";
}

function fail(res: express.Response, err: unknown) {
  console.error(err);
  if (!res.headersSent) res.status(500).json({ error: "Something went wrong on the server." });
}
