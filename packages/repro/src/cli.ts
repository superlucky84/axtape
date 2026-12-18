#!/usr/bin/env node
import { replayTape } from './index.js';

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const tapePath = process.argv[2];
if (!tapePath || tapePath.startsWith('-')) {
  console.error(
    'Usage: bugtape-repro <tape.json> [--url http://localhost:5173] [--screenshot out.png] [--export-test tests/repro.spec.ts]',
  );
  process.exit(1);
}

const result = await replayTape(tapePath, {
  url: getArg('--url'),
  screenshotPath: getArg('--screenshot'),
  exportTestPath: getArg('--export-test'),
});

console.log(JSON.stringify(result, null, 2));
if (result.status === 'DIVERGED') {
  process.exit(2);
}
