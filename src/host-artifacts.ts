import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const files = ['screenshot.png', 'trace.zip'] as const;
const maxBytes = 2 * 1024 * 1024;
const retainedJobs = 100;

export class Artifacts {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  list(id: string) {
    return files.filter((name) => existsSync(join(this.root, 'devhub-job-' + id, name)));
  }

  save(id: string, values: unknown) {
    if (typeof values !== 'object' || values === null || Array.isArray(values)) return;
    const entries: [string, Buffer][] = [];
    for (const name of files) {
      const data: unknown = Object.hasOwn(values, name) ? Reflect.get(values, name) : undefined;
      if (typeof data !== 'string' || data.length > 4 * Math.ceil(maxBytes / 3)) continue;
      const buffer = Buffer.from(data, 'base64');
      if (buffer.length > 0 && buffer.length <= maxBytes) entries.push([name, buffer]);
    }
    if (!entries.length) return;
    const folder = join(this.root, 'devhub-job-' + id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const [name, buffer] of entries) {
      const path = join(folder, name);
      writeFileSync(path + '.tmp', buffer, { mode: 0o600 });
      renameSync(path + '.tmp', path);
    }
    const jobs = readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^devhub-job-[0-9a-f-]{36}$/.test(entry.name))
      .map((entry) => {
        const path = join(this.root, entry.name);
        return { path, modified: statSync(path).mtimeMs };
      })
      .sort((a, b) => b.modified - a.modified);
    for (const job of jobs.slice(retainedJobs)) {
      for (const name of files) {
        rmSync(join(job.path, name), { force: true });
        rmSync(join(job.path, name + '.tmp'), { force: true });
      }
      if (!readdirSync(job.path).length) rmdirSync(job.path);
    }
  }

  read(id: string, name: string) {
    if (!this.list(id).some((file) => file === name)) return null;
    return readFileSync(join(this.root, 'devhub-job-' + id, name));
  }
}
