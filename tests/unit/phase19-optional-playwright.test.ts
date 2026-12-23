import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** The package as `npx` installs it: with its dependencies, without its optional peers, outside of the project. */
describe('Phase 19: axtape without playwright-core', () => {
  let dir: string;
  const link = async (name: string, modules: string) => {
    await mkdir(modules, { recursive: true });
    await symlink(await realpath(`node_modules/${name}`), path.join(modules, name), 'dir');
  };
  // Node in place of Chrome: a replay gets as far as starting it.
  const env = { ...process.env, AXTAPE_CHROME_PATH: process.execPath };
  const axtape = (...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      execFile(
        process.execPath,
        [path.join(dir, 'npx/node_modules/@axtape/core/dist/cli/cli.js'), ...args],
        { cwd: path.join(dir, 'project'), env },
        (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
      );
    });

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'axtape-npx-'));
    const modules = path.join(dir, 'npx/node_modules');
    await cp('dist', path.join(modules, '@axtape/core/dist'), { recursive: true });
    await cp('package.json', path.join(modules, '@axtape/core/package.json'));
    await link('ws', modules);
    await link('qrcode', modules);
    await mkdir(path.join(dir, 'project'));
    const tape = { schema: 'axtape@1', id: 't', env: { url: 'http://localhost/' }, events: [], anomalies: [] };
    await writeFile(path.join(dir, 'project/tape.json'), JSON.stringify(tape));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('runs the commands that do not need it', async () => {
    const results = await Promise.all([axtape('help', '--json'), axtape('agents', 'help', '--json')]);
    expect(results.map(r => [r.code, r.stderr])).toEqual([[0, ''], [0, '']]);
  });

  it('says how to install it for a replay, and takes it from the project', async () => {
    const missing = await axtape('repro', 'tape.json', '--json');
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout).error.message).toContain('npm install -D playwright-core');

    await link('playwright-core', path.join(dir, 'project/node_modules'));
    const found = await axtape('repro', 'tape.json', '--json');
    expect(JSON.parse(found.stdout).error.message).toContain('browserType.launch');
  });
});
