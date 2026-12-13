// Lentera Saring — entrypoint for the make.fun pumpfun-replay/v2 harness.
// The grader runs `node /bot/main.ts`; strategy logic lives in strategy.ts and the
// protocol shim is vendored byte-for-byte from the kit SDK (vendor/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
