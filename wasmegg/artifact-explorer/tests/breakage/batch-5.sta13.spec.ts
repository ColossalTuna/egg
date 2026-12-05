// Batch 5 breakage tests that drive the REAL ArtifactMissionOptimizer.vue (headless renderer, real solver).
// Only the worker transport, the three presentational children and the network are stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeStubComponents, memoryStorage, mountOptimizer, settle, unmountAll } from './batch-5.harness';

vi.mock('lib', async importOriginal => {
  const orig: any = await importOriginal();
  return {
    ...orig,
    requestFirstContact: (id: string) => (globalThis as any).__b5rfc(id),
    getSavedPlayerID: () => (globalThis as any).__b5saved,
    savePlayerID: () => {},
  };
});
vi.mock('@/components/optimizer/OptimizerSidebar.vue', async () => ({ default: makeStubComponents().Sidebar }));
vi.mock('@/components/optimizer/OptimizerSolutionCard.vue', async () => ({ default: makeStubComponents().Card }));
vi.mock('@/components/optimizer/OptimizerInventoryPanel.vue', async () => ({ default: makeStubComponents().Panel }));
// Fault injection: the wasm solver throws out of Highs_run ("HiGHS error -1"), the case highs.ts:34-38 catches.
vi.mock('highs', () => ({
  default: async () => ({
    solve: () => {
      throw new Error('HiGHS error -1');
    },
  }),
}));
vi.mock('@/lib/optimizer-client', async () => {
  const core = await import('@/lib/optimizer-core');
  return {
    createOptimizerClient: () => ({
      run: async (input: any) => [await core.optimizeFull(input)],
      terminate() {},
    }),
  };
});

const T = 'lunar-totem-4';
// `loadConfig()` hands out lib's shared `perfectShipsConfig` object and `setPlayerData` mutates it through the
// ref, so a snapshot taken before any test keeps one test's save from leaking ship levels into the next.
const PRISTINE_CONFIG = JSON.parse(JSON.stringify((await import('lib')).perfectShipsConfig));
let store: typeof import('@/store');
let Comp: any;

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('window', { location: { pathname: '/artifact-explorer/', search: '' } });
  vi.stubGlobal('localStorage', memoryStorage());
  (globalThis as any).__b5saved = undefined;
  (globalThis as any).__b5rfc = async () => ({});
  store = await import('@/store');
  store.config.value = JSON.parse(JSON.stringify(PRISTINE_CONFIG));
  Comp = (await import('@/components/ArtifactMissionOptimizer.vue')).default;
});

afterEach(() => unmountAll());


describe('STA-13: a HiGHS exception silently shows an empty plan', () => {
  it('a solver throw surfaces as an error, not as a zero-launch answer', async () => {
    store.setWaitTimeDays('2d');
    const m = mountOptimizer(Comp, [T]);
    await settle(m.inst);
    const views = m.inst.value.solutionViews as { solution: { choiceHistory: { numShipsLaunched: number }[] } }[];
    const launches = views[0]?.solution.choiceHistory.reduce((n, run) => n + run.numShipsLaunched, 0);
    console.log(
      'STA-13 computeError',
      JSON.stringify(m.inst.value.computeError),
      'shown',
      views.length,
      'launches',
      launches
    );
    // BREAKAGE STA-13
    expect(m.inst.value.computeError !== '' || (launches ?? 0) > 0).toBe(true);
    m.unmount();
  }, 120000);
});
