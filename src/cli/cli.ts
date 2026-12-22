#!/usr/bin/env node
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  AXTAPE_BRIDGE_VERSION,
  AxtapeBridge,
  DEFAULT_BRIDGE_PORT,
  isLoopbackAddress,
  resolveMcpBridge,
} from '../bridge/index.js';
import { AxtapeMcpHandler, type JsonRpcRequest } from '../mcp/index.js';
import { replayTape } from '../repro/index.js';
import {
  SUPPORTED_AGENT_TARGETS,
  connectAgent,
  initViteProject,
  isAgentTarget,
} from './onboarding.js';
import { buildAgentsHelpPayload, formatAgentsHelpMarkdown } from './agents-help.js';

const [, , subcommand, ...rest] = process.argv;
const CLI_VERSION = AXTAPE_BRIDGE_VERSION;

interface ParsedArgs {
  positionals: string[];
  values: Record<string, string>;
  booleans: Set<string>;
}

function parseCliArgs(
  args: string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
): ParsedArgs {
  const positionals: string[] = [];
  const values: Record<string, string> = {};
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

    if (valueFlags.has(flagName)) {
      if (inlineVal !== undefined) {
        if (!inlineVal.length) {
          throw new Error(`Flag "${flagName}" requires a non-empty value.`);
        }
        values[flagName] = inlineVal;
      } else {
        const next = args[i + 1];
        if (!next || next.startsWith('-')) {
          throw new Error(`Flag "${flagName}" requires a value.`);
        }
        values[flagName] = next;
        i++;
      }
      continue;
    }
    if (booleanFlags.has(flagName)) {
      if (inlineVal !== undefined) {
        throw new Error(`Boolean flag "${flagName}" does not take a value.`);
      }
      booleans.add(flagName);
      continue;
    }
    throw new Error(`Unknown flag "${flagName}".`);
  }

  return { positionals, values, booleans };
}

const HELP_PAYLOAD = {
  ok: true,
  name: 'axtape',
  package: '@axtape/core',
  version: CLI_VERSION,
  description: 'Live Browser/WebView Pair-Debugger & 2.4KB Deterministic Flight Recorder CLI',
  commands: [
    {
      name: 'agents help',
      usage: 'axtape agents help [--json]',
      description: 'Print an LLM-ready self-onboarding runbook so an AI coding agent can install MCP, SKILL.md, and the Chrome extension automatically.',
    },
    {
      name: 'connect',
      usage:
        'axtape connect <claude|codex|cursor|antigravity> [--dry-run] [--bridge-url <url>] [--global|--project] [--config <path>] [--json]',
      description: 'Register axtape MCP server in the target coding agent config without clobbering existing servers.',
    },
    {
      name: 'init',
      usage: 'axtape init [--dry-run] [--remote] [--cwd <dir>] [--json]',
      description: 'Detect Vite config & package.json and print or apply the 1-line axtapeVitePlugin() setup.',
    },
    {
      name: 'bridge',
      usage: 'axtape bridge [--port 4848] [--host 127.0.0.1] [--lan] [--json]',
      description: 'Start the standalone local axtape WebSocket/HTTP bridge for Chrome extension or QR mobile sessions.',
    },
    {
      name: 'extension-path',
      usage: 'axtape extension-path [--json]',
      description: 'Print the absolute path to the packaged unpacked Chrome extension (dist/extension) for chrome://extensions.',
    },
    {
      name: 'mcp',
      usage: 'axtape mcp [--bridge-url http://127.0.0.1:4848] [--auto-bridge]',
      description: 'Start the stdio MCP server (auto-reuses or auto-starts local bridge on 127.0.0.1:4848 when --bridge-url is omitted).',
    },
    {
      name: 'repro',
      usage:
        'axtape repro <tape.json> [--url http://127.0.0.1:5173] [--screenshot out.png] [--export-test tests/repro.spec.ts] [--json]',
      description: 'Deterministically replay an axtape@1 flight tape in Playwright and optionally export a standalone test.',
    },
    {
      name: 'help',
      usage: 'axtape help [--json]',
      description: 'Print CLI usage (or machine-readable command catalog with --json).',
    },
  ],
};

function printHelp(jsonMode: boolean): void {
  if (jsonMode) {
    console.log(JSON.stringify(HELP_PAYLOAD, null, 2));
    return;
  }
  console.log(`axtape v${CLI_VERSION} — ${HELP_PAYLOAD.description}

Commands:
  axtape agents help [--json]
      Print an LLM-ready self-onboarding runbook so an AI coding agent can install MCP, SKILL.md, and the Chrome extension automatically.

  axtape connect <claude|codex|cursor|antigravity> [--dry-run] [--bridge-url <url>] [--global|--project] [--config <path>] [--json]
      Register axtape MCP server in the target coding agent config without clobbering existing servers.

  axtape init [--dry-run] [--remote] [--cwd <dir>] [--json]
      Detect Vite config & package.json and print or apply the 1-line axtapeVitePlugin() setup.

  axtape bridge [--port 4848] [--host 127.0.0.1] [--lan] [--json]
      Start the standalone local axtape WebSocket/HTTP bridge for Chrome extension or QR mobile sessions.

  axtape extension-path [--json]
      Print the absolute path to the packaged unpacked Chrome extension (dist/extension) for chrome://extensions.

  axtape mcp [--bridge-url http://127.0.0.1:4848] [--auto-bridge]
      Start the stdio MCP server (auto-reuses or auto-starts local bridge on 127.0.0.1:4848 when --bridge-url is omitted).

  axtape repro <tape.json> [--url http://127.0.0.1:5173] [--screenshot out.png] [--export-test tests/repro.spec.ts] [--json]
      Deterministically replay an axtape@1 flight tape in Playwright and optionally export a standalone test.

  axtape help [--json]
      Show this help message (or JSON command catalog with --json).
`);
}

function failCli(jsonMode: boolean, code: string, message: string, suggestedAction: string, exitCode = 1): never {
  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: {
            code,
            message,
            suggested_action: suggestedAction,
          },
        },
        null,
        2,
      ),
    );
  } else {
    console.error(`Error: ${message}\nHint: ${suggestedAction}`);
  }
  process.exit(exitCode);
}

const rawAllArgs = [subcommand ?? '', ...rest];
const jsonMode = rawAllArgs.includes('--json');

if (
  !subcommand ||
  subcommand === '-h' ||
  subcommand === '--help' ||
  subcommand === 'help' ||
  subcommand === '--json'
) {
  printHelp(jsonMode);
  process.exit(0);
}

if (subcommand === 'agents' || subcommand === 'agents-help' || subcommand === 'agent-help') {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(rest, new Set([]), new Set(['--json', '-h', '--help']));
  } catch (err) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      err instanceof Error ? err.message : String(err),
      'Usage: axtape agents help [--json]',
    );
  }

  const maxPositionals = subcommand === 'agents' ? 1 : 0;
  if (parsed.positionals.length > maxPositionals) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      `Unexpected extra argument "${parsed.positionals[maxPositionals]}".`,
      'Usage: axtape agents help [--json]',
    );
  }
  const topic = parsed.positionals[0]?.toLowerCase();
  if (subcommand === 'agents' && topic && topic !== 'help') {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      `Unknown agents topic "${topic}". Supported: help.`,
      'Usage: axtape agents help [--json]',
    );
  }

  const payload = buildAgentsHelpPayload(CLI_VERSION);
  if (jsonMode) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(formatAgentsHelpMarkdown(payload));
  }
  process.exit(0);
} else if (subcommand === 'connect') {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(
      rest,
      new Set(['--cwd', '--bridge-url', '--config']),
      new Set(['--dry-run', '--global', '--project', '--json']),
    );
  } catch (err) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      err instanceof Error ? err.message : String(err),
      'Usage: axtape connect <claude|codex|cursor|antigravity> [--dry-run] [--bridge-url <url>] [--global|--project] [--config <path>] [--json]',
    );
  }

  const target = parsed.positionals[0]?.toLowerCase();
  if (!isAgentTarget(target)) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      `Missing or unsupported target "${target ?? ''}". Supported targets: ${SUPPORTED_AGENT_TARGETS.join(', ')}.`,
      'Run: npx @axtape/core connect claude --dry-run',
    );
  }
  try {
    const result = await connectAgent({
      target,
      cwd: parsed.values['--cwd'],
      bridgeUrl: parsed.values['--bridge-url'],
      dryRun: parsed.booleans.has('--dry-run'),
      global: parsed.booleans.has('--global'),
      project: parsed.booleans.has('--project'),
      configPath: parsed.values['--config'],
    });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const verb = result.dryRun
        ? `[dry-run] Would ${result.action}`
        : result.action === 'unchanged'
          ? 'Already configured'
          : result.action === 'create'
            ? 'Created'
            : 'Updated';
      console.log(`${verb} ${result.target} MCP config at ${result.configPath}`);
      if (result.dryRun) {
        console.log('\nPreview:\n' + result.preview);
      }
    }
    process.exit(0);
  } catch (err) {
    failCli(
      jsonMode,
      'CONNECT_FAILED',
      err instanceof Error ? err.message : String(err),
      'Check the target config path and flags, or re-run with --dry-run.',
    );
  }
} else if (subcommand === 'init') {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(
      rest,
      new Set(['--cwd']),
      new Set(['--dry-run', '--remote', '--json']),
    );
  } catch (err) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      err instanceof Error ? err.message : String(err),
      'Usage: axtape init [--dry-run] [--remote] [--cwd <dir>] [--json]',
    );
  }
  try {
    const result = await initViteProject({
      cwd: parsed.values['--cwd'],
      dryRun: parsed.booleans.has('--dry-run'),
      remote: parsed.booleans.has('--remote'),
    });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.status === 'updated') {
        console.log(`Updated ${result.viteConfigPath} with axtapeVitePlugin().`);
      } else if (result.status === 'would_update') {
        console.log(`[dry-run] Would update ${result.viteConfigPath} with axtapeVitePlugin().`);
        if (result.preview) console.log('\nPreview:\n' + result.preview);
      } else if (result.status === 'already_configured') {
        console.log(`Already configured: ${result.viteConfigPath} already references axtapeVitePlugin.`);
      } else {
        console.log(`${result.reason ?? 'Manual setup required.'}\n\nAdd to your Vite config:\n${result.snippet}`);
      }
      if (!result.hasAxtapeDep) {
        console.log(`\nNext: install @axtape/core if not yet installed:\n  ${result.installCommand}`);
      }
    }
    process.exit(0);
  } catch (err) {
    failCli(
      jsonMode,
      'INIT_FAILED',
      err instanceof Error ? err.message : String(err),
      'Run axtape init --dry-run to inspect the Vite configuration.',
    );
  }
} else if (subcommand === 'bridge') {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(
      rest,
      new Set(['--port', '--host']),
      new Set(['--lan', '--json']),
    );
  } catch (err) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      err instanceof Error ? err.message : String(err),
      'Usage: axtape bridge [--port 4848] [--host 127.0.0.1] [--lan] [--json]',
    );
  }

  const lan = parsed.booleans.has('--lan');
  const host = parsed.values['--host'] ?? (lan ? '0.0.0.0' : '127.0.0.1');
  if (!lan && !isLoopbackAddress(host)) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      `Refusing to bind non-loopback host "${host}" without --lan.`,
      'Pass --lan to explicitly opt in to LAN pairing, or use --host 127.0.0.1.',
    );
  }

  let port = DEFAULT_BRIDGE_PORT;
  if (parsed.values['--port'] !== undefined) {
    const num = Number(parsed.values['--port']);
    if (!Number.isInteger(num) || num < 0 || num > 65535) {
      failCli(
        jsonMode,
        'INVALID_INPUT',
        `Invalid --port value "${parsed.values['--port']}". Expected an integer between 0 and 65535.`,
        'Usage: axtape bridge [--port 4848] [--host 127.0.0.1] [--lan] [--json]',
      );
    }
    port = num;
  }

  const bridge = new AxtapeBridge({ host, port, lan });
  try {
    const bound = await bridge.listen(port, host);
    const pairing = lan ? await bridge.issuePairing({ port: bound.port }) : null;
    const payload = {
      ok: true,
      service: 'axtape-bridge',
      version: CLI_VERSION,
      host: bound.host,
      port: bound.port,
      baseUrl: bound.baseUrl,
      healthUrl: `${bound.baseUrl}/__axtape/health`,
      wsUrl: `${bound.baseUrl.replace(/^http/, 'ws')}/__axtape/ws`,
      lan,
      ...(pairing
        ? {
            pairing: {
              url: pairing.url,
              expiresAt: pairing.expiresAt,
              lanIp: pairing.lanIp,
            },
          }
        : {}),
    };

    if (jsonMode) {
      console.log(JSON.stringify(payload));
    } else {
      console.log(`axtape bridge v${CLI_VERSION} listening on ${bound.baseUrl}`);
      console.log(`  Health: ${payload.healthUrl}`);
      console.log(`  WS:     ${payload.wsUrl}`);
      if (pairing) {
        console.log(`\nLAN QR Pairing (expires ${pairing.expiresAt}):\n  ${pairing.url}\n${pairing.qrAscii}`);
      }
      console.log('Press Ctrl+C to stop.');
    }

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await bridge.close().catch(() => {});
      process.exit(0);
    };
    process.on('SIGINT', () => {
      void shutdown();
    });
    process.on('SIGTERM', () => {
      void shutdown();
    });
  } catch (err) {
    await bridge.close().catch(() => {});
    failCli(
      jsonMode,
      'BRIDGE_START_FAILED',
      err instanceof Error ? err.message : String(err),
      'Verify the port is free or pass --port <other-port>.',
    );
  }
} else if (subcommand === 'extension-path') {
  try {
    parseCliArgs(rest, new Set([]), new Set(['--json']));
  } catch (err) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      err instanceof Error ? err.message : String(err),
      'Usage: axtape extension-path [--json]',
    );
  }

  const cliDir = path.dirname(fileURLToPath(import.meta.url));
  const extensionPath = path.resolve(cliDir, '..', 'extension');
  const exists = existsSync(extensionPath);
  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          path: extensionPath,
          exists,
          instructions:
            'Open chrome://extensions, enable Developer mode, click "Load unpacked", and select this directory.',
        },
        null,
        2,
      ),
    );
  } else {
    console.log(extensionPath);
  }
  process.exit(0);
} else if (subcommand === 'mcp') {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(rest, new Set(['--bridge-url']), new Set(['--auto-bridge']));
  } catch (err) {
    failCli(
      false,
      'INVALID_INPUT',
      err instanceof Error ? err.message : String(err),
      'Usage: axtape mcp [--bridge-url http://127.0.0.1:4848] [--auto-bridge]',
    );
  }
  const explicitBridgeUrl = parsed.values['--bridge-url'] ?? process.env.AXTAPE_BRIDGE_URL;
  const autoBridge = parsed.booleans.has('--auto-bridge');

  let resolvedBridge: Awaited<ReturnType<typeof resolveMcpBridge>>;
  try {
    resolvedBridge = await resolveMcpBridge({
      explicitBridgeUrl,
      autoBridge,
    });
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const handler = new AxtapeMcpHandler({ bridgeUrl: resolvedBridge.bridgeUrl });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const shutdownController = new AbortController();

  let closing = false;
  const cleanupBridge = async () => {
    if (closing) return;
    closing = true;
    shutdownController.abort();
    await resolvedBridge.close().catch(() => {});
  };

  process.on('SIGINT', () => {
    void cleanupBridge().then(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    void cleanupBridge().then(() => process.exit(0));
  });

  // Dispatch JSON-RPC requests without head-of-line blocking `ping` behind long-poll `axtape_wait_for_tape`
  const dispatch = async (req: JsonRpcRequest) => {
    try {
      const resp = await handler.handleJsonRpc(req, shutdownController.signal);
      if (resp && !shutdownController.signal.aborted) {
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    } catch (err) {
      if (!shutdownController.signal.aborted) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: req.id ?? null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          })}\n`,
        );
      }
    }
  };

  let serialQueue = Promise.resolve();
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
      return;
    }
    const isLongPollOrHeartbeat =
      req.method === 'ping' ||
      (req.method === 'tools/call' && req.params?.name === 'axtape_wait_for_tape');
    if (isLongPollOrHeartbeat) {
      void dispatch(req);
    } else {
      serialQueue = serialQueue.then(() => dispatch(req));
    }
  });

  rl.on('close', () => {
    void cleanupBridge();
  });
} else if (subcommand === 'repro') {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(
      rest,
      new Set(['--url', '--screenshot', '--export-test']),
      new Set(['--json']),
    );
  } catch (err) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      err instanceof Error ? err.message : String(err),
      'Usage: axtape repro <tape.json> [--url ...] [--screenshot ...] [--export-test ...] [--json]',
    );
  }
  const tapePath = parsed.positionals[0];
  if (!tapePath) {
    failCli(
      jsonMode,
      'INVALID_INPUT',
      'Missing <tape.json> path for axtape repro.',
      'Usage: axtape repro <tape.json> [--url ...] [--screenshot ...] [--export-test ...] [--json]',
    );
  }
  try {
    const result = await replayTape(tapePath, {
      url: parsed.values['--url'],
      screenshotPath: parsed.values['--screenshot'],
      exportTestPath: parsed.values['--export-test'],
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'DIVERGED') process.exit(2);
    process.exit(0);
  } catch (err) {
    failCli(
      jsonMode,
      'REPRO_FAILED',
      err instanceof Error ? err.message : String(err),
      'Verify the tape JSON path and that the target URL is reachable.',
    );
  }
} else {
  if (jsonMode) {
    failCli(
      true,
      'UNKNOWN_COMMAND',
      `Unknown subcommand: "${subcommand}"`,
      'Run `axtape help --json` to list available commands.',
    );
  }
  console.error(`Unknown subcommand: "${subcommand}"`);
  printHelp(false);
  process.exit(1);
}
