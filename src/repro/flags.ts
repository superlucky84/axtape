import type { ReplayTapeOptions } from './index.js';
import { parseExpectation } from './timeline.js';

export const REPRO_VALUE_FLAGS = ['--url', '--expect', '--ignore-request', '--screenshot', '--export-test'] as const;

export const REPRO_USAGE =
  "axtape repro <tape.json> [--url http://127.0.0.1:5173] [--expect '<selector>=<text>'] [--ignore-request <path,...>] " +
  '[--screenshot out.png] [--export-test tests/repro.spec.ts] [--json]';

/** Read the flags of `axtape repro`. Throws when `--expect` cannot be parsed. */
export function readReplayOptions(
  get: (flag: (typeof REPRO_VALUE_FLAGS)[number]) => string | undefined,
): ReplayTapeOptions {
  const expectation = get('--expect');
  return {
    url: get('--url'),
    expect: expectation === undefined ? undefined : parseExpectation(expectation),
    ignoreRequests: get('--ignore-request')
      ?.split(',')
      .map(part => part.trim())
      .filter(Boolean),
    screenshotPath: get('--screenshot'),
    exportTestPath: get('--export-test'),
  };
}
