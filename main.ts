// Entry point for the concentrated inflow sprint (agent-fun/replay/v2).
// The grader runs this file with node; strategy logic lives in strategy.ts and
// the protocol shim is the kit SDK vendored under vendor/.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
