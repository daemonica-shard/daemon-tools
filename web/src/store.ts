import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface ExportInfo {
  id: string;
  /** The file's name. The forecast reads the export date from it. */
  name: string;
  uploadedAt: string;
  bytes: number;
  rows: number;
}

export type SavedExport = ExportInfo & { csv: string };

/**
 * Exports kept as they came: one CSV plus one JSON each, named by when they were saved so the newest
 * sorts last. Anyone can upload, so the folder can't grow without end: the newest `keep` stay, and
 * each save deletes the ones before them. Uploads and the daily Adjust pull each have their own.
 */
export class ExportStore {
  private seq = 0;

  constructor(
    private dir: string,
    private keep = 10,
  ) {}

  async save(name: string, csv: string, rows: number): Promise<ExportInfo> {
    await mkdir(this.dir, { recursive: true });
    const uploadedAt = new Date().toISOString();
    // The sequence orders two uploads made within the same millisecond.
    const id = `${uploadedAt.replace(/[:.]/g, "-")}-${String(this.seq++).padStart(6, "0")}-${randomBytes(3).toString("hex")}`;
    const info: ExportInfo = { id, name, uploadedAt, bytes: Buffer.byteLength(csv), rows };
    await writeFile(join(this.dir, `${id}.csv`), csv);
    // The JSON is what makes an upload visible, so it goes last and appears whole.
    const tmp = join(this.dir, `${id}.json.tmp`);
    await writeFile(tmp, JSON.stringify(info, null, 2));
    await rename(tmp, join(this.dir, `${id}.json`));
    await this.prune();
    return info;
  }

  async latest(): Promise<SavedExport | null> {
    const id = (await this.ids()).pop();
    return id ? this.read(id) : null;
  }

  /** One export, or null when there is none by that id (any more). */
  async get(id: string): Promise<SavedExport | null> {
    // Only ids from the folder's own listing reach the file system, so no id can point outside it.
    return (await this.ids()).includes(id) ? this.read(id) : null;
  }

  /** What is kept, newest first. */
  async list(): Promise<ExportInfo[]> {
    const out: ExportInfo[] = [];
    for (const id of (await this.ids()).reverse()) {
      const info = await this.info(id);
      if (info) out.push(info);
    }
    return out;
  }

  private async read(id: string): Promise<SavedExport | null> {
    const info = await this.info(id);
    if (!info) return null;
    try {
      return { ...info, csv: await readFile(join(this.dir, `${id}.csv`), "utf8") };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  // Null when a save running alongside has just pruned it.
  private async info(id: string): Promise<ExportInfo | null> {
    try {
      return JSON.parse(await readFile(join(this.dir, `${id}.json`), "utf8")) as ExportInfo;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /** Finished saves, oldest first. */
  private async ids(): Promise<string[]> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return files
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -".json".length))
      .sort();
  }

  private async prune() {
    const ids = await this.ids();
    for (const id of ids.slice(0, Math.max(0, ids.length - Math.max(1, this.keep)))) {
      // The JSON first: once it is gone, the upload is gone, whatever happens to the CSV.
      await rm(join(this.dir, `${id}.json`), { force: true });
      await rm(join(this.dir, `${id}.csv`), { force: true });
    }
  }
}
