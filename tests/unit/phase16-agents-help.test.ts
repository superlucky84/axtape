import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  buildAgentsHelpPayload,
  formatAgentsHelpMarkdown,
} from '../../dist/cli/agents-help.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), 'dist/cli/cli.js');

describe('Phase 16: axtape agents help [--json] LLM self-onboarding runbook', () => {
  it('builds structured payload with resolved extension, skill, and llms paths', () => {
    const payload = buildAgentsHelpPayload('0.3.0', path.resolve(process.cwd(), 'dist/cli'));
    expect(payload.ok).toBe(true);
    expect(payload.command).toBe('agents help');
    expect(payload.package).toBe('@axtape/core');
    expect(payload.paths.extensionPath).toBe(path.resolve(process.cwd(), 'dist/extension'));
    expect(payload.paths.extensionExists).toBe(true);
    expect(payload.paths.skillPath).toBe(path.resolve(process.cwd(), 'skills/axtape/SKILL.md'));
    expect(payload.paths.skillExists).toBe(true);
    expect(payload.paths.llmsPath).toBe(path.resolve(process.cwd(), 'llms.txt'));
    expect(payload.paths.llmsExists).toBe(true);
    expect(payload.steps.map(s => s.id)).toEqual([
      'register-mcp',
      'install-skill',
      'prepare-extension',
      'load-extension-chrome',
      'optional-vite-init',
    ]);

    const md = formatAgentsHelpMarkdown(payload);
    expect(md).toContain('npx -y @axtape/core connect antigravity');
    expect(md).toContain('npx -y @axtape/core connect claude');
    expect(md).toContain('npx -y @axtape/core connect codex');
    expect(md).toContain('npx -y @axtape/core connect cursor');
    expect(md).toContain('npx -y skills add superlucky84/axtape');
    expect(md).toContain('~/.agents/skills/axtape/SKILL.md');
    expect(md).toContain('~/.axtape/extension');
    expect(md).toContain('chrome://extensions');
    expect(md).toContain('scrollTrace');
  });

  it('executes axtape agents help, axtape agents alias, --json mode, and rejects unknown topics cleanly', async () => {
    const mdOut = await execFileAsync(process.execPath, [CLI_PATH, 'agents', 'help']);
    expect(mdOut.stdout).toContain('AI Agent Self-Onboarding Playbook');
    expect(mdOut.stdout).toContain('npx -y @axtape/core connect');
    expect(mdOut.stdout).toContain('npx -y skills add superlucky84/axtape');

    // `axtape agents --json` alias
    const jsonOut = await execFileAsync(process.execPath, [CLI_PATH, 'agents', '--json']);
    const parsed = JSON.parse(jsonOut.stdout) as {
      ok: boolean;
      command: string;
      paths: { extensionExists: boolean; skillExists: boolean; llmsExists: boolean };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe('agents help');
    expect(parsed.paths.extensionExists).toBe(true);
    expect(parsed.paths.skillExists).toBe(true);
    expect(parsed.paths.llmsExists).toBe(true);

    // `axtape agents help --json`
    const jsonHelpOut = await execFileAsync(process.execPath, [CLI_PATH, 'agents', 'help', '--json']);
    expect(JSON.parse(jsonHelpOut.stdout).ok).toBe(true);

    // `axtape help --json` includes `agents help`
    const helpOut = await execFileAsync(process.execPath, [CLI_PATH, 'help', '--json']);
    const help = JSON.parse(helpOut.stdout) as { commands: Array<{ name: string }> };
    expect(help.commands.some(c => c.name === 'agents help')).toBe(true);

    // Unknown topic and extra positional args return structured JSON error & non-zero exit
    for (const badArgs of [
      ['agents', 'bogus', '--json'],
      ['agents', 'help', 'extra', '--json'],
      ['agents-help', 'extra', '--json'],
    ]) {
      let errStdout = '';
      let exitCode = 0;
      try {
        await execFileAsync(process.execPath, [CLI_PATH, ...badArgs]);
      } catch (err) {
        const e = err as { stdout?: string; code?: number };
        errStdout = e.stdout ?? '';
        exitCode = e.code ?? 1;
      }
      expect(exitCode, `expected non-zero exit for ${badArgs.join(' ')}`).toBe(1);
      const errJson = JSON.parse(errStdout) as { ok: boolean; error: { code: string } };
      expect(errJson.ok).toBe(false);
      expect(errJson.error.code).toBe('INVALID_INPUT');
    }
  });

  it('safely POSIX-single-quotes paths containing spaces, $, and single quotes and keeps agentTargets clean', () => {
    const weirdDir = "/tmp/my app/$work/o'reilly/dist/cli";
    const payload = buildAgentsHelpPayload('0.3.1', weirdDir);
    const md = formatAgentsHelpMarkdown(payload);

    // W-1: POSIX single-quoted paths prevent $work expansion and escape single quotes
    expect(md).toContain("'/tmp/my app/$work/o'\\''reilly/skills/axtape/SKILL.md'");
    expect(md).toContain("'/tmp/my app/$work/o'\\''reilly/dist/extension/.'");

    // S-1: JSON agentTargets contain pure executable commands with no trailing comments
    for (const cmd of Object.values(payload.agentTargets)) {
      expect(cmd).not.toContain('#');
      expect(cmd).toMatch(/^npx -y @axtape\/core connect /);
    }
  });
});
