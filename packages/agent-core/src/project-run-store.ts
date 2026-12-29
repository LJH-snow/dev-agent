import { createHash, randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, opendir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const MAX_RUNS = 20;
const MAX_BYTES = 64 * 1024;

// Check each directory before creating children. A project cannot redirect the board through a symlink.
async function ensureDirectory(path: string, create: boolean): Promise<void> {
  const parent = dirname(path);
  if (parent !== path) await ensureDirectory(parent, create);
  let info;
  try { info = await lstat(path); }
  catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try { await mkdir(path, { mode: 0o700 }); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause; }
    info = await lstat(path);
  }
  if (!info.isDirectory()) throw new Error("Run storage unavailable");
}

/** One atomic file per run prevents writers in different CLI and Desktop processes from losing each other's updates. */
export class ProjectRunStore<T extends { runId: string; status: string; updatedAt: string }> {
  private readonly pattern: RegExp;
  private readonly decode: (raw: unknown, id: string) => T | undefined;
  private readonly key: string;
  private readonly directory: string;

  constructor(options: {
    readonly projectRoot: string;
    readonly directory: string;
    readonly pattern: RegExp;
    readonly decode: (raw: unknown, id: string) => T | undefined;
  }) {
    this.pattern = new RegExp(options.pattern.source, options.pattern.flags.replace(/[gy]/gu, ""));
    this.decode = options.decode;
    let root = resolve(options.projectRoot);
    try { root = realpathSync(root); } catch { /* Best effort for an unavailable workspace. */ }
    this.key = createHash("sha256").update(root).digest("hex").slice(0, 24);
    const base = resolve(options.directory);
    this.directory = join(process.platform === "darwin" && /^\/(?:var|tmp|etc)\//u.test(base) ? "/private" + base : base, this.key);
  }

  private accepts(id: string): boolean {
    return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(id) && this.pattern.test(id);
  }

  async list(): Promise<readonly T[]> {
    try { return (await this.readAll()).slice(0, MAX_RUNS); }
    catch { return []; }
  }

  private async readAll(): Promise<T[]> {
    await ensureDirectory(this.directory, false);
    const runs: T[] = [];
    let inspected = 0;
    for await (const entry of await opendir(this.directory)) {
      if (++inspected > 128) break;
      const id = entry.name.slice(0, -5);
      if (!entry.isFile() || !entry.name.endsWith(".json") || !this.accepts(id)) continue;
      try {
        const file = await open(join(this.directory, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) continue;
          const bytes = Buffer.alloc(stat.size);
          if ((await file.read(bytes)).bytesRead !== stat.size) continue;
          const raw = JSON.parse(bytes.toString("utf8")) as { version?: number; project?: string; run?: unknown };
          if (!raw || raw.version !== 1 || raw.project !== this.key) continue;
          const run = this.decode(raw.run, id);
          if (run && run.runId === id) runs.push(run);
        } finally { await file.close(); }
      } catch { /* One corrupt or concurrently replaced file must not hide the other runs. */ }
    }
    return runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async save(run: T): Promise<void> {
    try {
      const safe = this.accepts(run.runId) && this.decode(run, run.runId);
      if (!safe || safe.runId !== run.runId) throw new Error("Invalid run");
      const data = JSON.stringify({ version: 1, project: this.key, run: safe });
      if (Buffer.byteLength(data) > MAX_BYTES) throw new Error("Run exceeds storage limit");
      await ensureDirectory(this.directory, true);
      const temp = join(this.directory, "." + randomUUID() + ".tmp");
      try {
        await writeFile(temp, data, { flag: "wx", mode: 0o600 });
        await rename(temp, join(this.directory, safe.runId + ".json"));
      } finally { await unlink(temp).catch(() => undefined); }
      if (safe.status !== "running") {
        const old = (await this.readAll()).slice(MAX_RUNS);
        for (const item of old) {
          if (item.status !== "running") await unlink(join(this.directory, item.runId + ".json")).catch(() => undefined);
        }
      }
    } catch { throw new Error("Run storage unavailable"); }
  }
}
