// STA-12: when posting a request to the worker threw, its entry stayed in the client's `pending` map for good. The
// request has to fail with the cause and leave no entry.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createOptimizerClient } from 'lib/mission-optimizer/optimizer-client';

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  posted: unknown[] = [];
  failNext = false;
  constructor() {
    FakeWorker.instances.push(this);
  }
  postMessage(msg: unknown) {
    if (this.failNext) {
      this.failNext = false;
      const err = new Error('Failed to execute postMessage: #<Map> could not be cloned.');
      err.name = 'DataCloneError';
      throw err;
    }
    this.posted.push(msg);
  }
  terminate() {}
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  FakeWorker.instances = [];
});

const input = {
  options: [],
  recipeDag: new Map(),
  desiredArtifactNodeIds: [],
  fuelCapacity: 1,
  ownedStock: new Map(),
} as never;

describe('STA-12 optimizer-client pending cleanup', () => {
  it('leaves no pending entry when postMessage throws', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    // Records the entries the client puts in its private `pending` map.
    const entries: Array<{ reject: (e: Error) => void }> = [];
    const realSet = Map.prototype.set;
    vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
      if (typeof k === 'number' && v && typeof (v as { reject?: unknown }).reject === 'function') {
        entries.push(v as { reject: (e: Error) => void });
      }
      return realSet.call(this, k, v);
    });

    const client = createOptimizerClient();
    // The first call starts the worker, so that the next post can be made to fail.
    const first = client.run(input);
    first.catch(() => {});
    const w = FakeWorker.instances[0];
    w.failNext = true;
    await expect(client.run(input)).rejects.toThrow(/could not be cloned/);
    vi.restoreAllMocks();

    expect(entries.length).toBe(2);
    const leaked = entries[1];
    const leakedReject = vi.fn();
    leaked.reject = leakedReject;
    // A worker crash rejects every entry that is still pending.
    w.onerror!({ message: 'worker crashed' });
    expect(leakedReject).not.toHaveBeenCalled();
    await expect(first).rejects.toThrow(/worker crashed/);
  });
});
