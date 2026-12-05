// Batch 5 breakage tests that drive the REAL ArtifactMissionOptimizer.vue (headless renderer, real solver).
// Only the worker transport, the three presentational children and the network are stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeBackup, makeStubComponents, memoryStorage, mountOptimizer, sleep, unmountAll } from './batch-5.harness';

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

describe('STA-03 / STA-21: player data replaced', () => {
  it('STA-21: a save without artifactsDb must not leave player 1 data behind a new player id', async () => {
    store.setPlayerData(makeBackup('EI1111111111111111'));
    const inv1 = store.playerInventory.value;
    expect(inv1).not.toBeNull();
    const m = mountOptimizer(Comp, [T]);
    (globalThis as any).__b5rfc = async () => ({ backup: { eiUserId: 'EI2222222222222222', game: { epicResearch: [] } } });
    await m.inst.value.submitPlayerId('EI2222222222222222');
    await sleep(200);
    const shownId = m.inst.value.playerId;
    console.log('STA-21 playerId shown:', shownId, 'inventory is still player 1:', store.playerInventory.value === inv1);
    expect(shownId).toBe('EI2222222222222222');
    // BREAKAGE STA-21: new id shown but player 1 inventory still in place
    expect(store.playerInventory.value).not.toBe(inv1);
    m.unmount();
  }, 120000);
});
