// Main-thread client for the optimizer worker. See OPTIMIZER.md.

import {
  optionsToWire,
  solutionsFromWire,
  type OptimizerRequest,
  type OptimizerResponse,
} from './optimizer-worker-protocol';
import type { OptimizeArgs } from './optimizer-core';
import type { OptimizerSolution } from './types';

export type OptimizerRequestInput = OptimizeArgs;

export interface OptimizerClient {
  // Resolves with null when a newer request supersedes this one or the client is terminated: no result is coming, and
  // the caller should leave its state alone.
  run(input: OptimizerRequestInput): Promise<OptimizerSolution[] | null>;
  terminate(): void;
}

export function createOptimizerClient(): OptimizerClient {
  // Ids keep counting when a worker is replaced, so no two requests of a client share one.
  let nextId = 1;
  let latestId = 0;
  const pending = new Map<number, { resolve(v: OptimizerSolution[] | null): void; reject(e: Error): void }>();

  let worker: Worker | null = null;
  let terminated = false;

  function spawn(): Worker {
    const w = new Worker(new URL('./optimizer.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<OptimizerResponse>) => {
      // A discarded worker can still have a message queued.
      if (w !== worker) return;
      const res = e.data;
      const entry = pending.get(res.id);
      if (!entry) return;
      pending.delete(res.id);
      if (res.id !== latestId) {
        entry.resolve(null); // superseded
        return;
      }
      if (res.ok) entry.resolve(solutionsFromWire(res.solutions));
      else entry.reject(new Error(res.error));
    };
    w.onerror = e => {
      if (w !== worker) return;
      // A dead worker silently ignores messages, which would strand every later request. The next `run` spawns another.
      const err = new Error(e.message || 'optimizer worker failed');
      worker = null;
      w.terminate();
      for (const [, entry] of pending) entry.reject(err);
      pending.clear();
    };
    return w;
  }

  return {
    run(input: OptimizerRequestInput): Promise<OptimizerSolution[] | null> {
      // Spawning after teardown would leak a worker past unmount.
      if (terminated) return Promise.resolve(null);
      const w = (worker ??= spawn());
      const id = nextId++;
      latestId = id;
      const request: OptimizerRequest = { id, args: { ...input, options: optionsToWire(input.options) } };
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        // `postMessage` throws on an argument structured clone cannot copy. No reply will come for this entry, so it is
        // removed here.
        try {
          w.postMessage(request);
        } catch (e) {
          pending.delete(id);
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
    terminate() {
      terminated = true;
      worker?.terminate();
      worker = null;
      // Clearing an entry without settling it would leave its caller awaiting forever.
      for (const [, entry] of pending) entry.resolve(null);
      pending.clear();
    },
  };
}
