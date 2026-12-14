// Batch 6 state scenarios: STA-14, 17, 18, 19, 20, 22, 24, 28, 29.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ei, fuelTankSizes, MissionType, shipLevelLaunchPointThresholds } from 'lib';

import { normalizeProblem } from '@/lib/solver/types';
import { finalizeSolutions } from '@/lib';
import { makeSolution } from '../unit/spec-helpers';

const Spaceship = ei.MissionInfo.Spaceship;
const DurationType = ei.MissionInfo.DurationType;
const Status = ei.MissionInfo.Status;

let store: typeof import('@/store');
let ls: Record<string, string>;

beforeEach(async () => {
  vi.resetModules();
  ls = {};
  vi.stubGlobal('window', { location: { pathname: '/artifact-explorer/' } });
  vi.stubGlobal('localStorage', ls);
  store = await import('@/store');
  store.clearPlayerData();
  store.setOverrideTankLevel(false);
});

function backupWith(opts: {
  ftl?: number;
  missions?: Array<{ ship: number; status?: number; durationType?: number }>;
  tankLevel?: number;
  craftingXp?: number;
  tankFuels?: number[];
  artifactStatus?: ei.ICraftableArtifact[];
  virtueArtifactStatus?: ei.ICraftableArtifact[];
  virtueAfx?: any;
}): ei.IBackup {
  return {
    game: {
      epicResearch: opts.ftl === undefined ? [] : [{ id: 'afx_mission_time', level: opts.ftl }],
    },
    artifacts: { tankLevel: opts.tankLevel ?? 7, craftingXp: opts.craftingXp ?? 0 },
    virtue: { afx: { tankFuels: opts.tankFuels, ...(opts.virtueAfx ?? {}) } },
    artifactsDb: {
      missionArchive: opts.missions ?? [],
      artifactStatus: opts.artifactStatus ?? [],
      virtueAfxDb: { artifactStatus: opts.virtueArtifactStatus ?? [] },
    },
  } as unknown as ei.IBackup;
}

describe('STA-17 launch-point rounding', () => {
  it('25 LONG Millennium Chicken missions reach level 2 (threshold 35)', () => {
    expect(shipLevelLaunchPointThresholds(Spaceship.MILLENIUM_CHICKEN)[2]).toBe(35);
    const missions = Array.from({ length: 25 }, () => ({
      ship: Spaceship.MILLENIUM_CHICKEN,
      status: Status.COMPLETE,
      durationType: DurationType.LONG,
    }));
    store.setPlayerData(backupWith({ missions }));
    // BREAKAGE STA-17: 25 * 1.4 = 35 launch points, expected level 2
    expect(store.playerShipsConfig.value!.shipLevels[Spaceship.MILLENIUM_CHICKEN]).toBe(2);
  });
  it('25 EPIC Chicken Heavy missions reach level 3 (threshold 45)', () => {
    expect(shipLevelLaunchPointThresholds(Spaceship.CHICKEN_HEAVY)[3]).toBe(45);
    const missions = Array.from({ length: 25 }, () => ({
      ship: Spaceship.CHICKEN_HEAVY,
      status: Status.COMPLETE,
      durationType: DurationType.EPIC,
    }));
    store.setPlayerData(backupWith({ missions }));
    // BREAKAGE STA-17: 25 * 1.8 = 45 launch points, expected level 3
    expect(store.playerShipsConfig.value!.shipLevels[Spaceship.CHICKEN_HEAVY]).toBe(3);
  });
});

describe('STA-14 tank level out of range', () => {
  it('the solver would see capacity 0 (not an error) for that undefined value', () => {
    const norm = normalizeProblem({ fuelCapacity: fuelTankSizes[8] } as never);
    // BREAKAGE STA-14: silently becomes 0
    expect(norm.fuelCapacity).toBeGreaterThan(0);
  });
  it('a stored extras.tankLevel of 9 or -1 is not accepted as-is', async () => {
    for (const bad of [9, -1]) {
      ls['/artifact-explorer/_extras'] = JSON.stringify({ craftingLevel: 30, previousCrafts: 0, tankLevel: bad });
      const loaded = store.loadExtras();
      // BREAKAGE STA-14: loaded.tankLevel is passed straight through
      expect(fuelTankSizes[loaded.tankLevel]).toBeDefined();
    }
  });
  it('a save tankLevel above 7 gives a usable capacity', () => {
    store.setPlayerData(backupWith({ tankLevel: 9 }));
    // BREAKAGE STA-14
    expect(Number.isFinite(store.effectiveFuelTankCapacity.value)).toBe(true);
  });
});

describe('STA-18 aborted missions (characterization; game rule undecided)', () => {
  it('records what the code does with an ABORTED-only ship', () => {
    const missions = [{ ship: Spaceship.HENERPRISE, status: Status.ABORTED, durationType: DurationType.SHORT }];
    store.setPlayerData(backupWith({ missions }));
    // Observation only: ABORTED (30) >= EXPLORING (10), so the ship counts as launched.
    expect(store.playerShipsConfig.value!.shipVisibility[Spaceship.HENERPRISE]).toBe(true);
  });
});

describe('STA-19 virtue crafted counts', () => {
  const spec = { name: ei.ArtifactSpec.Name.PUZZLE_CUBE, level: ei.ArtifactSpec.Level.INFERIOR };
  it('characterizes: standard 3 + virtue 4 are summed (game rule undecided)', () => {
    store.setPlayerData(
      backupWith({
        artifactStatus: [{ spec, count: 3 }] as any,
        virtueArtifactStatus: [{ spec, count: 4 }] as any,
      })
    );
    const crafted = store.playerInventory.value!.getItem(spec).crafted;
    // Observation only.
    expect(crafted).toBe(7);
  });
});

describe('STA-20 tank level and crafting xp source (characterization)', () => {
  it('records that standard artifacts data wins over virtue.afx', () => {
    store.setPlayerData(
      backupWith({
        tankLevel: 7,
        craftingXp: 1000,
        virtueAfx: { tankLevel: 2, craftingXp: 5 },
      })
    );
    expect(store.playerTankLevel.value).toBe(7);
    expect(store.playerTotalCraftingXp.value).toBe(1000);
  });
});

describe('STA-22 short virtue tank arrays', () => {
  it('characterizes: length 24 and 5 give null (documented fallback); 25 gives a map', () => {
    for (const len of [5, 24]) {
      store.setPlayerData(backupWith({ tankFuels: new Array(len).fill(1e9) }));
      expect(store.playerTankFuels.value).toBeNull();
    }
    store.setPlayerData(backupWith({ tankFuels: new Array(25).fill(1e9) }));
    expect(store.playerTankFuels.value).not.toBeNull();
    // With the flag on and a short array, the solve falls back to the pooled tank.
    store.setFuelFromTankContents(true);
    store.setPlayerData(backupWith({ tankFuels: new Array(24).fill(1e9) }));
    expect(store.effectiveFuelByEggCapacity.value).toBeNull();
  });
});

describe('STA-24 fuelByEgg total summation order', () => {
  it('finalizeSolutions total equals the core order accumulation bit for bit', () => {
    const data = [
      { s: Spaceship.VOYEGGER, rate: 131457.38571428572, k: 7 },
      { s: Spaceship.BCR, rate: 55843.24285714285, k: 9 },
      { s: Spaceship.ATREGGIES, rate: 46546.24285714285, k: 7 },
      { s: Spaceship.CORELLIHEN_CORVETTE, rate: 19136.52857142857, k: 4 },
    ];
    // Core (optimizer-core.ts:219-221): accumulate k * rate in allocation order.
    let core = 0;
    for (const c of data) core += c.k * c.rate;
    const choiceHistory = data.map(c => ({
      ship: new MissionType(c.s, DurationType.EPIC),
      actualFuel: c.rate,
      actualFuelByEgg: new Map([[ei.Egg.CURIOSITY, c.rate]]),
      actualTime: 1,
      target: '',
      targetAfxId: ei.ArtifactSpec.Name.PUZZLE_CUBE,
      numShipsLaunched: c.k,
      supplyVector: new Map(),
      legendarySupplyVector: new Map(),
    }));
    const [sol] = finalizeSolutions([makeSolution({ choiceHistory: choiceHistory as any })], new Map());
    const finalized = sol.fuelByEgg.get(ei.Egg.CURIOSITY)!;
    // BREAKAGE STA-24 (harmless): differs in the last bits
    expect(finalized).toBe(core);
  });
});

describe('STA-28 craft cap comments no longer claim "no cap" for bad capacities', () => {
  // K5 rewrite (doc-only): the comments in store/schema.ts and store/index.ts now say what the code does.
  it('normalizeProblem rejects a NaN / -1 / Infinity craft capacity, and the store never produces one', () => {
    for (const capacity of [NaN, -1, Infinity]) {
      expect(() =>
        normalizeProblem({ craftBudget: { capacity, unitPrices: new Map() }, fuelCapacity: 1 } as never)
      ).toThrow();
    }
  });
});

describe('STA-29 stored mission filters without maxGemCost', () => {
  it('maxGemCostEnabled:true with no maxGemCost does not become a zero price cap', () => {
    ls['/artifact-explorer/_mission_filters'] = JSON.stringify({ maxGemCostEnabled: true });
    const loaded = store.loadMissionFilters();
    expect(loaded.maxGemCostEnabled).toBe(true);
    // BREAKAGE STA-29: expected the default (Atreggies price), actual 0
    expect(loaded.maxGemCost).toBeGreaterThan(0);
  });
  it('and the effective cap is then not zero', () => {
    ls['/artifact-explorer/_mission_filters'] = JSON.stringify({ maxGemCostEnabled: true });
    store.missionFilters.value = store.loadMissionFilters();
    // BREAKAGE STA-29
    expect(store.effectiveMaxGemCost.value).toBeGreaterThan(0);
  });
});

// `decodeMessage` returns `toObject(decoded)`, which omits unset fields, so an epic research entry the
// save stores without a level arrives with `level: undefined` rather than protobuf's default of 0.
describe('epic research entry with no level', () => {
  function backupWithLevellessResearch(eiUserId?: string): ei.IBackup {
    const b = backupWith({});
    b.game!.epicResearch = [{ id: 'afx_mission_time' }, { id: 'afx_mission_capacity' }];
    if (eiUserId) b.eiUserId = eiUserId;
    return b;
  }

  it('reads as level 0 in the effective config, not undefined', () => {
    store.setPlayerData(backupWithLevellessResearch());
    expect(store.effectiveConfig.value.epicResearchFTLLevel).toBe(0);
    expect(store.effectiveConfig.value.epicResearchZerogLevel).toBe(0);
  });

  it('seeds level 0 into the manual config on a first load', () => {
    store.setPlayerData(backupWithLevellessResearch('EI1111111111111111'));
    expect(store.config.value.epicResearchFTLLevel).toBe(0);
    expect(store.config.value.epicResearchZerogLevel).toBe(0);
  });
});
