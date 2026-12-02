import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { ExportStore } from "../src/store.js";

const CSV = [
  "day,installs,cost,retention_rate_d1,retention_rate_d7,roas_d0,roas_d7",
  "2026-10-24,10,20,0.3,0.1,0.1,0.2",
].join("\n");

let server: Server;
let base: string;
const pulls = new ExportStore(mkdtempSync(join(tmpdir(), "web-pulls-")), 3);
const uploads = new ExportStore(mkdtempSync(join(tmpdir(), "web-uploads-")), 3);

beforeAll(async () => {
  const app = createApp({ roasPage: "<!doctype html>", roasExports: uploads, roasPulls: pulls });
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("no port");
  base = `http://127.0.0.1:${address.port}/roas-forecast/api`;
});

afterAll(() => {
  server.close();
});

const get = async (path: string) => {
  const res = await fetch(`${base}/${path}`);
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};

describe("exports with daily pulls", () => {
  it("opens on the newest upload until the first pull, then on the newest pull", async () => {
    expect((await get("export")).status).toBe(204);
    const up = await uploads.save("2026-11-30_adjust_report_export.csv", CSV + "\n", 1);
    expect((await get("export")).body).toMatchObject({ id: up.id, source: "upload", name: up.name });

    await pulls.save("2026-12-01_adjust_report_export.csv", CSV, 1);
    const newest = await pulls.save("2026-12-02_adjust_report_export.csv", CSV, 1);
    // Uploading after the pull doesn't change what the page opens on.
    await uploads.save("later.csv", CSV, 1);
    expect((await get("export")).body).toEqual({ id: newest.id, source: "pull", name: newest.name, uploadedAt: newest.uploadedAt, csv: CSV });
  });

  it("lists the pulls first, then the uploads, each newest first", async () => {
    const { body } = await get("exports");
    expect(body.exports.map((e: { source: string; name: string }) => `${e.source} ${e.name}`)).toEqual([
      "pull 2026-12-02_adjust_report_export.csv",
      "pull 2026-12-01_adjust_report_export.csv",
      "upload later.csv",
      "upload 2026-11-30_adjust_report_export.csv",
    ]);
    expect(body.exports[0]).not.toHaveProperty("csv");
  });

  it("serves any listed export by source and id, and nothing else", async () => {
    const [, older, , firstUpload] = (await get("exports")).body.exports;
    const one = await get(`export?source=pull&id=${encodeURIComponent(older.id)}`);
    expect(one.body).toMatchObject({ id: older.id, source: "pull", name: "2026-12-01_adjust_report_export.csv", csv: CSV });
    expect((await get(`export?source=upload&id=${encodeURIComponent(firstUpload.id)}`)).body.csv).toBe(CSV + "\n");

    for (const query of [
      `source=upload&id=${encodeURIComponent(older.id)}`, // right id, wrong source
      `source=nope&id=${encodeURIComponent(older.id)}`,
      `source=pull&id=${encodeURIComponent("../exports/" + older.id)}`,
      "source=pull&id=",
      "source=pull&id[a]=b",
    ]) {
      const res = await get(`export?${query}`);
      expect(res.status, query).toBe(404);
      expect(res.body.error).toMatch(/no longer kept/);
    }
  });
});
