// Worker entry point for the mission-plan search. It must not import the `lib/mission-optimizer` barrel, which would
// put the 84MB loot dataset in this bundle.

import { optimizeFull } from './optimizer-core';
import {
  optionsFromWire,
  solutionsToWire,
  type OptimizerRequest,
  type OptimizerResponse,
} from './optimizer-worker-protocol';

const ctx = self as unknown as Worker;

// Ids only increase, so a request below the newest one seen is superseded and is not solved. It is still answered:
// `optimizer-client` settles a request only on its reply.
let newestId = 0;

// Lets the `message` events already queued run, and raise `newestId`, before a request is checked for staleness. The
// solve is synchronous, so without this no request would ever look stale. It has to be a macrotask: microtasks run
// before the next `message` event is delivered.
const yieldToPendingMessages = () => new Promise<void>(resolve => setTimeout(resolve, 0));

ctx.onmessage = async (e: MessageEvent<OptimizerRequest>) => {
  const req = e.data;
  if (req.id > newestId) newestId = req.id;
  let response: OptimizerResponse;
  try {
    await yieldToPendingMessages();
    if (req.id < newestId) {
      ctx.postMessage({ id: req.id, ok: true, solutions: [] } satisfies OptimizerResponse);
      return;
    }
    const solution = await optimizeFull({ ...req.args, options: optionsFromWire(req.args.options) });
    response = { id: req.id, ok: true, solutions: solutionsToWire([solution]) };
  } catch (err) {
    response = { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  ctx.postMessage(response);
};
