// Second Wind — deterministic entrypoint for the make.fun Pump.fun 6H Paper Sprint (Dec 15).
// All strategy logic lives in strategy.ts; this file only wires it to the SDK shim.
import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch: (_state, batch) => onBatch(batch) });
