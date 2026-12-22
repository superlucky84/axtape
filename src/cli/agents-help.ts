import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AgentsHelpStep {
  id: string;
  title: string;
  actor: 'agent' | 'human';
  required: boolean;
  commands?: string[];
  notes: string;
}

export interface AgentsHelpPayload {
  ok: true;
  command: 'agents help';
  package: '@axtape/core';
  version: string;
  summary: string;
  paths: {
    packageRoot: string;
    extensionPath: string;
    extensionExists: boolean;
    skillPath: string;
    skillExists: boolean;
    llmsPath: string;
    llmsExists: boolean;
  };
  agentTargets: {
    claude: string;
    codex: string;
    cursor: string;
    antigravity: string;
  };
  steps: AgentsHelpStep[];
  postSetupWorkflow: string[];
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildAgentsHelpPayload(version: string, baseDir?: string): AgentsHelpPayload {
  const cliDir = baseDir ?? path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(cliDir, '..');
  const packageRoot = path.resolve(distDir, '..');
  const extensionPath = path.join(distDir, 'extension');
  const skillPath = path.join(packageRoot, 'skills', 'axtape', 'SKILL.md');
  const llmsPath = path.join(packageRoot, 'llms.txt');

  return {
    ok: true,
    command: 'agents help',
    package: '@axtape/core',
    version,
    summary:
      'Self-onboarding runbook for AI coding agents (Claude Code, Codex CLI, Cursor, Antigravity) to install axtape MCP, skill, and zero-install Chrome extension cleanly.',
    paths: {
      packageRoot,
      extensionPath,
      extensionExists: existsSync(extensionPath),
      skillPath,
      skillExists: existsSync(skillPath),
      llmsPath,
      llmsExists: existsSync(llmsPath),
    },
    agentTargets: {
      claude: 'npx -y @axtape/core connect claude --global --json',
      codex: 'npx -y @axtape/core connect codex --json',
      cursor: 'npx -y @axtape/core connect cursor --global --json',
      antigravity: 'npx -y @axtape/core connect antigravity --json',
    },
    steps: [
      {
        id: 'register-mcp',
        title: 'Register axtape MCP server in the current coding agent',
        actor: 'agent',
        required: true,
        commands: [
          'npx -y @axtape/core connect <claude|codex|cursor|antigravity> --dry-run --json',
          'npx -y @axtape/core connect <claude|codex|cursor|antigravity> --json',
        ],
        notes:
          'Pick the target matching the current agent (pass --global for user-wide Claude/Cursor setup). Safe merge preserves existing MCP servers. Once registered, `axtape mcp` auto-starts/reuses the local loopback bridge on 127.0.0.1:4848.',
      },
      {
        id: 'install-skill',
        title: 'Install the axtape agent skill (SKILL.md)',
        actor: 'agent',
        required: true,
        commands: [
          'npx -y skills add superlucky84/axtape',
          `mkdir -p ~/.agents/skills/axtape && cp ${shellQuote(skillPath)} ~/.agents/skills/axtape/SKILL.md`,
        ],
        notes:
          'Run `npx -y skills add superlucky84/axtape` (preferred), or copy the bundled SKILL.md directly to `~/.agents/skills/axtape/SKILL.md` (and `~/.claude/skills/axtape/SKILL.md` if using Claude Code).',
      },
      {
        id: 'prepare-extension',
        title: 'Stage a stable local path for the Zero-Install Chrome Extension (MV3)',
        actor: 'agent',
        required: true,
        commands: [
          `mkdir -p ~/.axtape/extension && cp -R ${shellQuote(`${extensionPath}/.`)} ~/.axtape/extension/`,
          'npm i -g @axtape/core && axtape extension-path',
        ],
        notes:
          'Because `npx` cache paths can be pruned later, copy `dist/extension` to `~/.axtape/extension` (or install `@axtape/core` globally) before asking the human to load it in Chrome.',
      },
      {
        id: 'load-extension-chrome',
        title: 'Load the unpacked Chrome extension (1-time human step)',
        actor: 'human',
        required: true,
        notes:
          'Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select `~/.axtape/extension` (or the path printed by `axtape extension-path`). Restart or start a new agent session so the registered MCP tools load.',
      },
      {
        id: 'optional-vite-init',
        title: 'Optional: enable Vite dev plugin (0 B in prod, adds LAN QR mobile WebView pairing)',
        actor: 'agent',
        required: false,
        commands: [
          'npx -y @axtape/core init --dry-run --json',
          'npx -y @axtape/core init --json',
        ],
        notes:
          'Only needed inside a Vite repo when you want auto-injection without the Chrome extension or zero-USB iOS/Android WebView QR pairing.',
      },
    ],
    postSetupWorkflow: [
      'axtape runs cleanly alongside Claude in Chrome / Chrome DevTools MCP (never occupies chrome.debugger / CDP).',
      'Ask the user to click **Attach this tab** (or toggle **Auto-attach on reload** for dev origins), optionally **Pick** the broken element, scroll/reproduce, and click **Send to Agent** (or **Copy Pin**).',
      'Call `axtape_wait_for_tape` (hands-free) or `axtape_list_sessions` -> `axtape_get_latest_tape` to inspect `pinnedTarget` (CSS X-ray, HTML comments, local/CDN resources, `scrollTrace`), `anomalies`, and `events`.',
    ],
  };
}

export function formatAgentsHelpMarkdown(payload: AgentsHelpPayload): string {
  return `# axtape v${payload.version} — AI Agent Self-Onboarding Playbook

You are setting up **axtape** (\`@axtape/core\`) for the user. Execute the **Agent Steps** below cleanly (asking confirmation only if modifying user-global configs requires approval), then show the user the single **Human Step** at the end.

## Resolved Package Paths (Current Install)
- Extension bundle: \`${payload.paths.extensionPath}\`
- Agent skill file: \`${payload.paths.skillPath}\`
- Machine overview: \`${payload.paths.llmsPath}\`

---

## Step 1 (Agent) — Register the \`axtape\` MCP Server
Choose the command matching the agent you are running inside (safe merge — never clobbers existing MCP servers):

\`\`\`bash
# Antigravity (~/.gemini/antigravity/mcp_config.json)
npx -y @axtape/core connect antigravity --json

# Claude Code (project .mcp.json; add --global for ~/.claude.json)
npx -y @axtape/core connect claude --global --json

# Codex CLI (~/.codex/config.toml; add --project for <cwd>/.codex/config.toml)
npx -y @axtape/core connect codex --json

# Cursor (project .cursor/mcp.json; add --global for ~/.cursor/mcp.json)
npx -y @axtape/core connect cursor --global --json
\`\`\`

Preview first with \`--dry-run --json\` if desired. Once registered, \`axtape mcp\` automatically reuses or auto-starts the local bridge on \`127.0.0.1:4848\` (no extra terminal needed).

---

## Step 2 (Agent) — Install the \`axtape\` Skill (\`SKILL.md\`)
Install so you remember when to use \`axtape\` across all future sessions:

\`\`\`bash
# Option A (recommended — installs via skills CLI)
npx -y skills add superlucky84/axtape

# Option B (direct copy from this package — works offline / without skills CLI)
mkdir -p ~/.agents/skills/axtape && cp ${shellQuote(payload.paths.skillPath)} ~/.agents/skills/axtape/SKILL.md
\`\`\`
*(If using Claude Code with user-global skills, also copy to \`~/.claude/skills/axtape/SKILL.md\`.)*

---

## Step 3 (Agent) — Prepare a Stable Chrome Extension Folder
Copy the unpacked MV3 extension to a permanent directory (so \`npx\` cache cleanup never breaks Chrome):

\`\`\`bash
mkdir -p ~/.axtape/extension && cp -R ${shellQuote(`${payload.paths.extensionPath}/.`)} ~/.axtape/extension/
\`\`\`
*(Alternative: \`npm i -g @axtape/core && axtape extension-path\`.)*

---

## Step 4 (Human — 10 Seconds) — Load Extension in Chrome & Restart Session
Tell the user to do this once:
1. Open \`chrome://extensions\` in Chrome.
2. Enable **Developer mode** (top right) → click **Load unpacked** → select \`~/.axtape/extension\`.
3. Start a new chat/session (or reload MCP servers) so the \`axtape_*\` tools appear.

---

## Step 5 (Optional — Vite Projects Only)
Skip this if using the zero-install Chrome extension. Only run inside a Vite repo when the user wants zero-extension Vite dev injection or mobile QR WebView pairing:

\`\`\`bash
npx -y @axtape/core init --dry-run --json
npx -y @axtape/core init --json
\`\`\`

---

## How to Use \`axtape\` After Setup
- **Coexists with Claude in Chrome / DevTools MCP**: \`axtape\` does not use \`chrome.debugger\` (CDP).
- **Live pair-debugging**: Call \`axtape_wait_for_tape()\` and have the user click **Attach this tab** (or enable **Auto-attach on reload**), click **Pick** on the target element, scroll/reproduce, and click **Send to Agent**.
- **What you receive (~300–600 tokens)**: \`pinnedTarget\` (CSS X-ray, surrounding redacted \`<!-- ... -->\` HTML comments, loaded \`localhost\`/CDN scripts & stylesheets, and \`scrollTrace\` sticky/scroll keyframes), \`anomalies\` (\`CLICK_OCCLUDED\`, \`CLIPPED_INTERACTIVE\`, \`HANGING_REQUEST\`, \`HTTP_ERROR\`, \`UNCAUGHT_ERROR\`), and recent \`events\`.
- **Machine-readable output**: Pass \`--json\` to \`npx -y @axtape/core agents help --json\`.
`;
}
