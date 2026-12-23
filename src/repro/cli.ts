#!/usr/bin/env node
import { REPRO_USAGE, readReplayOptions } from './flags.js';
import { replayTape } from './index.js';

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const tapePath = process.argv[2];
if (!tapePath || tapePath.startsWith('-')) {
  console.error(`Usage: ${REPRO_USAGE}`);
  process.exit(1);
}

const result = await replayTape(tapePath, {
  ...readReplayOptions(getArg),
  onWait: message => console.error(message),
});

console.log(JSON.stringify(result, null, 2));
if (result.status === 'DIVERGED') {
  process.exit(2);
}
