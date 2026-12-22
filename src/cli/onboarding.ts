import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type AgentTarget = 'claude' | 'codex' | 'cursor' | 'antigravity';

export const SUPPORTED_AGENT_TARGETS: readonly AgentTarget[] = [
  'claude',
  'codex',
  'cursor',
  'antigravity',
] as const;

export interface ConnectAgentOptions {
  target: AgentTarget;
  cwd?: string;
  homeDir?: string;
  bridgeUrl?: string;
  dryRun?: boolean;
  global?: boolean;
  project?: boolean;
  configPath?: string;
}

export interface McpServerEntry {
  command: string;
  args: string[];
}

export interface ConnectAgentResult {
  ok: true;
  target: AgentTarget;
  format: 'json' | 'toml';
  scope: 'project' | 'global' | 'custom';
  configPath: string;
  action: 'create' | 'update' | 'unchanged';
  dryRun: boolean;
  applied: boolean;
  bridgeUrl?: string;
  entry: McpServerEntry;
  preview: string;
}

export interface InitViteOptions {
  cwd?: string;
  dryRun?: boolean;
  remote?: boolean;
}

export type InitViteStatus =
  | 'updated'
  | 'would_update'
  | 'already_configured'
  | 'manual_required'
  | 'no_vite_config';

export interface InitViteResult {
  ok: true;
  status: InitViteStatus;
  applied: boolean;
  dryRun: boolean;
  cwd: string;
  viteConfigPath: string | null;
  packageJsonPath: string | null;
  hasAxtapeDep: boolean;
  hasViteDep: boolean;
  installCommand: string;
  snippet: string;
  reason?: string;
  preview?: string;
}

const VITE_CONFIG_CANDIDATES = [
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.cjs',
] as const;

export function isAgentTarget(value: string | undefined): value is AgentTarget {
  return Boolean(value && (SUPPORTED_AGENT_TARGETS as readonly string[]).includes(value));
}

function validateBridgeUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid --bridge-url "${raw}". Expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported --bridge-url protocol "${parsed.protocol}". Expected http: or https:.`);
  }
  return parsed.toString().replace(/\/$/, '');
}

function resolveAgentConfigLocation(options: ConnectAgentOptions): {
  configPath: string;
  format: 'json' | 'toml';
  scope: 'project' | 'global' | 'custom';
} {
  if (options.global && options.project) {
    throw new Error('Cannot pass both --global and --project together.');
  }

  const cwd = path.resolve(options.cwd ?? process.cwd());
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const format: 'json' | 'toml' = options.target === 'codex' ? 'toml' : 'json';

  if (options.configPath) {
    return {
      configPath: path.resolve(cwd, options.configPath),
      format,
      scope: 'custom',
    };
  }

  switch (options.target) {
    case 'claude':
      return options.global
        ? { configPath: path.join(homeDir, '.claude.json'), format: 'json', scope: 'global' }
        : { configPath: path.join(cwd, '.mcp.json'), format: 'json', scope: 'project' };
    case 'cursor':
      return options.global
        ? { configPath: path.join(homeDir, '.cursor', 'mcp.json'), format: 'json', scope: 'global' }
        : { configPath: path.join(cwd, '.cursor', 'mcp.json'), format: 'json', scope: 'project' };
    case 'codex':
      return options.project
        ? { configPath: path.join(cwd, '.codex', 'config.toml'), format: 'toml', scope: 'project' }
        : { configPath: path.join(homeDir, '.codex', 'config.toml'), format: 'toml', scope: 'global' };
    case 'antigravity':
      if (options.project) {
        throw new Error(
          'Antigravity MCP configuration is global (~/.gemini/antigravity/mcp_config.json). Use --config <path> for a custom file.',
        );
      }
      return {
        configPath: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
        format: 'json',
        scope: 'global',
      };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeJsonMcpConfig(
  existingRaw: string | null,
  entry: McpServerEntry,
  configPath: string,
): { nextContent: string; unchanged: boolean } {
  let root: Record<string, unknown> = {};
  if (existingRaw !== null && existingRaw.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
    } catch (err) {
      throw new Error(
        `Existing MCP config at "${configPath}" is not valid JSON (${String(err)}). Fix it manually before running axtape connect.`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Existing MCP config at "${configPath}" must contain a JSON object at top level.`);
    }
    root = parsed;
  }

  const existingServersRaw = root.mcpServers;
  if (existingServersRaw !== undefined && !isPlainObject(existingServersRaw)) {
    throw new Error(`"mcpServers" in "${configPath}" must be a JSON object.`);
  }
  const existingServers: Record<string, unknown> = existingServersRaw ? { ...existingServersRaw } : {};
  const prevEntry = existingServers.axtape;
  const unchanged =
    existingRaw !== null &&
    isPlainObject(prevEntry) &&
    prevEntry.command === entry.command &&
    Array.isArray(prevEntry.args) &&
    prevEntry.args.length === entry.args.length &&
    prevEntry.args.every((v, i) => v === entry.args[i]) &&
    Object.keys(prevEntry).length === 2;

  existingServers.axtape = entry;
  const nextRoot = { ...root, mcpServers: existingServers };
  const nextContent = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return { nextContent, unchanged };
}

function renderCodexTomlSection(entry: McpServerEntry, eol: string): string {
  const argsLiteral = `[${entry.args.map(arg => JSON.stringify(arg)).join(', ')}]`;
  return [
    '[mcp_servers.axtape]',
    `command = ${JSON.stringify(entry.command)}`,
    `args = ${argsLiteral}`,
  ].join(eol);
}

function normalizeTomlHeaderPath(headerText: string): string[] {
  const segments: string[] = [];
  let i = 0;
  const len = headerText.length;

  while (i < len) {
    while (i < len && (headerText[i] === ' ' || headerText[i] === '\t' || headerText[i] === '.')) i++;
    if (i >= len) break;
    const ch = headerText[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let buf = '';
      while (i < len && headerText[i] !== quote) {
        if (quote === '"' && headerText[i] === '\\' && i + 1 < len) {
          buf += headerText[i + 1];
          i += 2;
        } else {
          buf += headerText[i];
          i++;
        }
      }
      if (i < len && headerText[i] === quote) i++;
      segments.push(buf);
    } else {
      let start = i;
      while (i < len && headerText[i] !== '.' && headerText[i] !== ' ' && headerText[i] !== '\t') i++;
      segments.push(headerText.slice(start, i));
    }
  }
  return segments;
}

function mergeCodexTomlConfig(
  existingRaw: string | null,
  entry: McpServerEntry,
): { nextContent: string; unchanged: boolean } {
  const eol = existingRaw && existingRaw.includes('\r\n') ? '\r\n' : '\n';
  const renderedBlock = renderCodexTomlSection(entry, eol);

  if (existingRaw === null || existingRaw.trim().length === 0) {
    return { nextContent: `${renderedBlock}${eol}`, unchanged: false };
  }

  const lines = existingRaw.split(/\r?\n/);
  const hasTrailingNewline = /\r?\n$/.test(existingRaw);
  if (hasTrailingNewline && lines[lines.length - 1] === '') {
    lines.pop();
  }

  // Match both standard [table] and [[array_of_tables]] headers so [[...]] sections are never swallowed
  const sectionHeaderRe = /^\s*(?:\[\[([^\]]+)\]\]|\[([^\]]+)\])\s*(?:#.*)?$/;
  const isAxtapeHeader = (headerText: string): boolean => {
    const parts = normalizeTomlHeaderPath(headerText);
    return parts.length >= 2 && parts[0] === 'mcp_servers' && parts[1] === 'axtape';
  };

  const out: string[] = [];
  let skippingAxtape = false;
  let inserted = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = line.match(sectionHeaderRe);
    if (match) {
      const isArrayTable = Boolean(match[1]);
      const headerBody = (match[1] ?? match[2])!;
      if (!isArrayTable && isAxtapeHeader(headerBody)) {
        if (!inserted) {
          out.push(...renderedBlock.split(eol));
          inserted = true;
        }
        skippingAxtape = true;
        continue;
      }
      if (skippingAxtape) {
        if (out.length > 0 && out[out.length - 1] !== '') {
          out.push('');
        }
        skippingAxtape = false;
      }
    }
    if (!skippingAxtape) {
      out.push(line);
    }
  }

  if (!inserted) {
    while (out.length > 0 && out[out.length - 1] === '') {
      out.pop();
    }
    if (out.length > 0) {
      out.push('');
    }
    out.push(...renderedBlock.split(eol));
  }

  const nextContent = `${out.join(eol)}${eol}`;
  const unchanged = nextContent === existingRaw;
  return { nextContent, unchanged };
}

export async function connectAgent(options: ConnectAgentOptions): Promise<ConnectAgentResult> {
  const bridgeUrl = options.bridgeUrl ? validateBridgeUrl(options.bridgeUrl) : undefined;
  const args = ['-y', '@axtape/core', 'mcp', ...(bridgeUrl ? ['--bridge-url', bridgeUrl] : [])];
  const entry: McpServerEntry = { command: 'npx', args };
  const dryRun = Boolean(options.dryRun);

  const { configPath, format, scope } = resolveAgentConfigLocation(options);
  const existed = existsSync(configPath);
  const existingRaw = existed ? await readFile(configPath, 'utf8') : null;

  const { nextContent, unchanged } =
    format === 'toml'
      ? mergeCodexTomlConfig(existingRaw, entry)
      : mergeJsonMcpConfig(existingRaw, entry, configPath);

  const action: 'create' | 'update' | 'unchanged' = !existed
    ? 'create'
    : unchanged
      ? 'unchanged'
      : 'update';

  let applied = false;
  if (!dryRun && action !== 'unchanged') {
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, nextContent, 'utf8');
    applied = true;
  }

  return {
    ok: true,
    target: options.target,
    format,
    scope,
    configPath,
    action,
    dryRun,
    applied,
    ...(bridgeUrl ? { bridgeUrl } : {}),
    entry,
    preview: nextContent,
  };
}

interface TokenSlice {
  kind: 'ident' | 'punct' | 'string' | 'arrow';
  value: string;
  start: number;
  end: number;
}

/**
 * Lightweight JS/TS tokenizer that skips line/block comments and string/template literals
 * so config inspection and insertion never match inside comments or strings.
 */
function scanCodeTokens(code: string): TokenSlice[] {
  const tokens: TokenSlice[] = [];
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i]!;
    const next = code[i + 1];

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    // Arrow operator `=>`
    if (ch === '=' && next === '>') {
      tokens.push({ kind: 'arrow', value: '=>', start: i, end: i + 2 });
      i += 2;
      continue;
    }

    // Strings & template literals
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: 'string', value: code.slice(start, i), start, end: i });
      continue;
    }

    // Identifiers
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[a-zA-Z0-9_$]/.test(code[i]!)) i++;
      tokens.push({ kind: 'ident', value: code.slice(start, i), start, end: i });
      continue;
    }

    // Single-character punctuation of interest
    if ('{}[]():,;'.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch, start: i, end: i + 1 });
    }
    i++;
  }

  return tokens;
}

function findMatchingBracket(tokens: TokenSlice[], openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct') {
      if (tok.value === openChar) depth++;
      else if (tok.value === closeChar) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function getLineIndent(code: string, offset: number): string {
  const lineStart = code.lastIndexOf('\n', offset - 1) + 1;
  const linePrefix = code.slice(lineStart, offset);
  const match = linePrefix.match(/^([ \t]*)/);
  return match ? match[1]! : '';
}

function insertImportStatement(code: string, importLine: string, isCjs: boolean, eol: string): string {
  const tokens = scanCodeTokens(code);
  let insertOffset = 0;

  if (isCjs) {
    // Only scan top-level `const/let/var ... = require(...)` statements before executable body
    let i = 0;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok.kind === 'ident' && (tok.value === 'const' || tok.value === 'let' || tok.value === 'var')) {
        // Look ahead for `require(...)` at same top-level statement
        let j = i + 1;
        let foundRequire = false;
        let endIdx = -1;
        while (j < tokens.length) {
          if (tokens[j]!.kind === 'ident' && tokens[j]!.value === 'require' && tokens[j + 1]?.value === '(') {
            const closeP = findMatchingBracket(tokens, j + 1, '(', ')');
            if (closeP > j + 1) {
              foundRequire = true;
              endIdx = closeP;
              break;
            }
          }
          if (tokens[j]!.value === ';') break;
          j++;
        }
        if (foundRequire && endIdx >= 0) {
          let afterEnd = tokens[endIdx]!.end;
          if (tokens[endIdx + 1]?.value === ';') {
            afterEnd = tokens[endIdx + 1]!.end;
            i = endIdx + 2;
          } else {
            i = endIdx + 1;
          }
          const lineEnd = code.indexOf('\n', afterEnd);
          insertOffset = lineEnd >= 0 ? lineEnd + 1 : code.length;
          continue;
        }
      }
      break;
    }
  } else {
    // Only scan top-level static `import ...` declarations (never dynamic `import(...)` or inside comments)
    let i = 0;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok.kind !== 'ident' || tok.value !== 'import' || tokens[i + 1]?.value === '(') {
        break;
      }
      // Side-effect import: `import 'pkg'`
      if (tokens[i + 1]?.kind === 'string') {
        let endTok = tokens[i + 1]!;
        let nextIdx = i + 2;
        if (tokens[nextIdx]?.value === ';') {
          endTok = tokens[nextIdx]!;
          nextIdx++;
        }
        const lineEnd = code.indexOf('\n', endTok.end);
        insertOffset = lineEnd >= 0 ? lineEnd + 1 : code.length;
        i = nextIdx;
        continue;
      }
      // Static import with `from '...'`
      let j = i + 1;
      let braceDepth = 0;
      let foundFrom = -1;
      while (j < tokens.length) {
        const cur = tokens[j]!;
        if (cur.value === '{') braceDepth++;
        else if (cur.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && cur.kind === 'ident' && cur.value === 'from' && tokens[j + 1]?.kind === 'string') {
          foundFrom = j + 1;
          break;
        }
        j++;
      }
      if (foundFrom < 0) break;
      let endTok = tokens[foundFrom]!;
      let nextIdx = foundFrom + 1;
      if (tokens[nextIdx]?.value === ';') {
        endTok = tokens[nextIdx]!;
        nextIdx++;
      }
      const lineEnd = code.indexOf('\n', endTok.end);
      insertOffset = lineEnd >= 0 ? lineEnd + 1 : code.length;
      i = nextIdx;
    }
  }

  if (insertOffset === 0) {
    return `${importLine}${eol}${code}`;
  }
  const prefix = code.slice(0, insertOffset);
  const suffix = code.slice(insertOffset);
  const needsLeadingEol = !prefix.endsWith('\n');
  return `${prefix}${needsLeadingEol ? eol : ''}${importLine}${eol}${suffix}`;
}

function hasExistingAxtapeReference(tokens: TokenSlice[]): boolean {
  for (const tok of tokens) {
    if (tok.kind === 'ident' && tok.value === 'axtapeVitePlugin') return true;
    if (tok.kind === 'string' && tok.value.includes('@axtape/core/vite')) return true;
  }
  return false;
}

function tryPatchViteConfig(
  code: string,
  pluginCall: string,
  isCjs: boolean,
): { ok: true; content: string } | { ok: false; reason: string } {
  const eol = code.includes('\r\n') ? '\r\n' : '\n';
  const importLine = isCjs
    ? `const { axtapeVitePlugin } = require('@axtape/core/vite');`
    : `import { axtapeVitePlugin } from '@axtape/core/vite';`;

  const tokens = scanCodeTokens(code);

  // Locate the main config object literal (`defineConfig({ ... })`, `defineConfig((...) => ({ ... }))`,
  // `export default { ... }`, or `module.exports = { ... }`).
  let configObjOpenIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'ident' && tok.value === 'defineConfig') {
      const parenIdx = tokens[i + 1]?.value === '(' ? i + 1 : -1;
      if (parenIdx >= 0) {
        const closeParen = findMatchingBracket(tokens, parenIdx, '(', ')');
        if (closeParen > parenIdx) {
          // Case 1: defineConfig({ ... })
          if (tokens[parenIdx + 1]?.value === '{') {
            const closeBrace = findMatchingBracket(tokens, parenIdx + 1, '{', '}');
            if (closeBrace === closeParen - 1) {
              configObjOpenIdx = parenIdx + 1;
              break;
            }
          }
          // Case 2: defineConfig((...) => ({ ... })) — strictly require top-level `=> ({ ... })`
          let depth = 0;
          for (let j = parenIdx + 1; j < closeParen; j++) {
            const cur = tokens[j]!;
            if (cur.kind === 'punct') {
              if (cur.value === '(' || cur.value === '{' || cur.value === '[') depth++;
              else if (cur.value === ')' || cur.value === '}' || cur.value === ']') depth--;
            } else if (depth === 0 && cur.kind === 'arrow') {
              if (tokens[j + 1]?.value === '(' && tokens[j + 2]?.value === '{') {
                const bodyParenClose = findMatchingBracket(tokens, j + 1, '(', ')');
                const bodyBraceClose = findMatchingBracket(tokens, j + 2, '{', '}');
                if (bodyBraceClose === bodyParenClose - 1 && bodyParenClose === closeParen - 1) {
                  configObjOpenIdx = j + 2;
                }
              }
              // Block-body arrow factory `defineConfig(({ mode }) => { return ... })` falls through to manual_required
              break;
            }
          }
          if (configObjOpenIdx >= 0) break;
        }
      }
    }
  }

  if (configObjOpenIdx < 0) {
    for (let i = 0; i < tokens.length - 2; i++) {
      if (
        tokens[i]?.kind === 'ident' &&
        tokens[i]?.value === 'export' &&
        tokens[i + 1]?.kind === 'ident' &&
        tokens[i + 1]?.value === 'default' &&
        tokens[i + 2]?.value === '{'
      ) {
        configObjOpenIdx = i + 2;
        break;
      }
    }
  }

  if (configObjOpenIdx < 0 && isCjs) {
    for (let i = 0; i < tokens.length - 2; i++) {
      if (
        tokens[i]?.kind === 'ident' &&
        tokens[i]?.value === 'exports' &&
        tokens[i + 1]?.value === '{'
      ) {
        configObjOpenIdx = i + 1;
        break;
      }
    }
  }

  if (configObjOpenIdx < 0) {
    return {
      ok: false,
      reason: 'Could not locate a static Vite config object literal (e.g., defineConfig({ ... })).',
    };
  }

  const configObjCloseIdx = findMatchingBracket(tokens, configObjOpenIdx, '{', '}');
  if (configObjCloseIdx < 0) {
    return { ok: false, reason: 'Unbalanced braces in Vite config.' };
  }

  // Scan top-level properties of the config object (depth === 0 inside the object)
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let pluginsKeyIdx = -1;

  for (let i = configObjOpenIdx + 1; i < configObjCloseIdx; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct') {
      if (tok.value === '{') braceDepth++;
      else if (tok.value === '}') braceDepth--;
      else if (tok.value === '[') bracketDepth++;
      else if (tok.value === ']') bracketDepth--;
      else if (tok.value === '(') parenDepth++;
      else if (tok.value === ')') parenDepth--;
    }
    if (
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0 &&
      tok.kind === 'ident' &&
      tok.value === 'plugins' &&
      tokens[i + 1]?.value === ':'
    ) {
      pluginsKeyIdx = i;
      break;
    }
  }

  let patched: string;

  if (pluginsKeyIdx >= 0) {
    const valueTok = tokens[pluginsKeyIdx + 2];
    if (!valueTok || valueTok.value !== '[') {
      return {
        ok: false,
        reason: 'Vite config "plugins" property is not an inline array literal; refusing to rewrite dynamically.',
      };
    }
    const openBracketIdx = pluginsKeyIdx + 2;
    const closeBracketIdx = findMatchingBracket(tokens, openBracketIdx, '[', ']');
    if (closeBracketIdx < 0) {
      return { ok: false, reason: 'Unbalanced brackets in Vite plugins array.' };
    }

    const openPos = tokens[openBracketIdx]!.end;
    const closePos = tokens[closeBracketIdx]!.start;
    const inner = code.slice(openPos, closePos);

    if (closeBracketIdx === openBracketIdx + 1) {
      // Empty array (or comments-only array like `[ /* comment */ ]`): insert cleanly without leading comma
      if (inner.includes('\n')) {
        const closingIndent = getLineIndent(code, closePos);
        const itemIndent = `${closingIndent}  `;
        const beforeClose = code.slice(0, closePos).trimEnd();
        patched = `${beforeClose}${eol}${itemIndent}${pluginCall},${eol}${closingIndent}${code.slice(closePos)}`;
      } else {
        const prefix = inner.trim().length > 0 ? `${inner.trimEnd()} ` : '';
        patched = `${code.slice(0, openPos)}${prefix}${pluginCall}${code.slice(closePos)}`;
      }
    } else {
      // Non-empty array: place comma immediately after the last real code token (never inside trailing comments)
      const lastToken = tokens[closeBracketIdx - 1]!;
      const hasTrailingComma = lastToken.kind === 'punct' && lastToken.value === ',';

      if (inner.includes('\n')) {
        const closingIndent = getLineIndent(code, closePos);
        const itemIndent = `${closingIndent}  `;
        const prefixWithComma = hasTrailingComma
          ? code.slice(0, closePos)
          : `${code.slice(0, lastToken.end)},${code.slice(lastToken.end, closePos)}`;
        const trimmedBeforeClose = prefixWithComma.trimEnd();
        patched = `${trimmedBeforeClose}${eol}${itemIndent}${pluginCall},${eol}${closingIndent}${code.slice(closePos)}`;
      } else {
        const prefixWithComma = hasTrailingComma
          ? `${code.slice(0, closePos).trimEnd()} `
          : `${code.slice(0, lastToken.end)},${code.slice(lastToken.end, closePos).trimEnd()} `;
        patched = `${prefixWithComma}${pluginCall}${code.slice(closePos)}`;
      }
    }
  } else {
    // Config object has no `plugins` property yet: insert `plugins: [axtapeVitePlugin()],` right after `{`
    const openBraceEnd = tokens[configObjOpenIdx]!.end;
    const closeBraceStart = tokens[configObjCloseIdx]!.start;
    const inner = code.slice(openBraceEnd, closeBraceStart);
    if (inner.trim().length === 0) {
      patched = `${code.slice(0, openBraceEnd)}${eol}  plugins: [${pluginCall}],${eol}${code.slice(closeBraceStart)}`;
    } else if (inner.includes('\n')) {
      const nextLineMatch = inner.match(/\r?\n([ \t]*)/);
      const indent = nextLineMatch ? nextLineMatch[1]! : '  ';
      patched = `${code.slice(0, openBraceEnd)}${eol}${indent}plugins: [${pluginCall}],${code.slice(openBraceEnd)}`;
    } else {
      patched = `${code.slice(0, openBraceEnd)} plugins: [${pluginCall}],${code.slice(openBraceEnd)}`;
    }
  }

  patched = insertImportStatement(patched, importLine, isCjs, eol);
  return { ok: true, content: patched };
}

export async function initViteProject(options: InitViteOptions = {}): Promise<InitViteResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const dryRun = Boolean(options.dryRun);
  const remote = Boolean(options.remote);
  const pluginCall = remote ? 'axtapeVitePlugin({ remote: true })' : 'axtapeVitePlugin()';

  const packageJsonPath = path.join(cwd, 'package.json');
  const hasPkg = existsSync(packageJsonPath);
  let hasAxtapeDep = false;
  let hasViteDep = false;

  if (hasPkg) {
    try {
      const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      hasAxtapeDep = Boolean(allDeps['@axtape/core']);
      hasViteDep = Boolean(allDeps.vite);
    } catch {
      // ignore malformed package.json during detection
    }
  }

  let viteConfigPath: string | null = null;
  for (const name of VITE_CONFIG_CANDIDATES) {
    const candidate = path.join(cwd, name);
    if (existsSync(candidate)) {
      viteConfigPath = candidate;
      break;
    }
  }

  const installCommand = 'npm install -D @axtape/core';
  const defaultSnippet = [
    `import { axtapeVitePlugin } from '@axtape/core/vite';`,
    `// Add to plugins: [ ..., ${pluginCall} ]`,
  ].join('\n');

  if (!viteConfigPath) {
    return {
      ok: true,
      status: 'no_vite_config',
      applied: false,
      dryRun,
      cwd,
      viteConfigPath: null,
      packageJsonPath: hasPkg ? packageJsonPath : null,
      hasAxtapeDep,
      hasViteDep,
      installCommand,
      snippet: defaultSnippet,
      reason: 'No vite.config.{ts,mts,js,mjs,cjs} found in this directory.',
    };
  }

  const raw = await readFile(viteConfigPath, 'utf8');
  const isCjs =
    viteConfigPath.endsWith('.cjs') ||
    (/\bmodule\.exports\b/.test(raw) && !/\bexport\s+default\b/.test(raw));
  const snippet = isCjs
    ? [
        `const { axtapeVitePlugin } = require('@axtape/core/vite');`,
        `// Add to plugins: [ ..., ${pluginCall} ]`,
      ].join('\n')
    : defaultSnippet;

  const tokens = scanCodeTokens(raw);
  if (hasExistingAxtapeReference(tokens)) {
    return {
      ok: true,
      status: 'already_configured',
      applied: false,
      dryRun,
      cwd,
      viteConfigPath,
      packageJsonPath: hasPkg ? packageJsonPath : null,
      hasAxtapeDep,
      hasViteDep,
      installCommand,
      snippet,
    };
  }

  const patched = tryPatchViteConfig(raw, pluginCall, isCjs);
  if (!patched.ok) {
    return {
      ok: true,
      status: 'manual_required',
      applied: false,
      dryRun,
      cwd,
      viteConfigPath,
      packageJsonPath: hasPkg ? packageJsonPath : null,
      hasAxtapeDep,
      hasViteDep,
      installCommand,
      snippet,
      reason: patched.reason,
    };
  }

  if (!dryRun) {
    await writeFile(viteConfigPath, patched.content, 'utf8');
  }

  return {
    ok: true,
    status: dryRun ? 'would_update' : 'updated',
    applied: !dryRun,
    dryRun,
    cwd,
    viteConfigPath,
    packageJsonPath: hasPkg ? packageJsonPath : null,
    hasAxtapeDep,
    hasViteDep,
    installCommand,
    snippet,
    preview: patched.content,
  };
}
