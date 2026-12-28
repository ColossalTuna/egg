// STA-23: requests that arrived during a solve were each solved in turn, although only the newest one mattered. This
// runs the real worker module with a stand-in solve that blocks the thread, as the real one does.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const solveLog: number[] = [];
vi.mock('lib/mission-optimizer/optimizer-core', () => ({
  optimizeFull: vi.fn(async (args: { tag: number }) => {
    solveLog.push(args.tag);
    const end = Date.now() + 100;
    while (Date.now() < end);
    return {} as never;
  }),
}));
vi.mock('lib/mission-optimizer/optimizer-worker-protocol', () => ({
  optionsFromWire: (x: unknown) => x,
  solutionsToWire: () => [],
}));

const posted: Array<{ id: number; solutions?: unknown[] }> = [];
let handler: (e: { data: unknown }) => Promise<void>;

beforeEach(async () => {
  solveLog.length = 0;
  posted.length = 0;
  vi.resetModules();
  const fakeSelf: Record<string, unknown> = {
    postMessage: (m: { id: number }) => posted.push(m),
  };
  vi.stubGlobal('self', fakeSelf);
  await import('lib/mission-optimizer/optimizer.worker');
  handler = fakeSelf.onmessage as typeof handler;
});

const req = (id: number) => ({ data: { id, args: { options: [], tag: id } } });

describe('STA-23 stale requests in the worker', () => {
  it('runs the solve in progress and then only the newest request', async () => {
    // The solve blocks the thread, so messages sent during it are delivered right after it, which is when 2, 3 and 4
    // are fired here.
    const p1 = handler(req(1));
    await new Promise(r => setTimeout(r, 0));
    const rest = [2, 3, 4].map(id => handler(req(id)));
    await Promise.all([p1, ...rest]);
    expect(solveLog).toEqual([1, 4]);
    // Every request is answered, or the client's promises would stay pending.
    expect(posted.map(m => m.id).sort()).toEqual([1, 2, 3, 4]);
  });

  it('finishes a solve that has started', async () => {
    const p1 = handler(req(1));
    await new Promise(r => setTimeout(r, 0));
    const p2 = handler(req(2));
    await Promise.all([p1, p2]);
    expect(solveLog).toEqual([1, 2]);
  });

  it('answers a first request with any id, as a worker does after a crash', async () => {
    const p = handler(req(7));
    await p;
    expect(solveLog).toEqual([7]);
  });
});
