// How a save and the stored settings are read. STA-18, STA-19 and STA-20 record what the code does, because the game's
// own rule is not known.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ei, fuelTankSizes, MissionType, shipLevelLaunchPointThresholds } from 'lib';

import { normalizeProblem } from 'lib/mission-optimizer/solver/types';
import { finalizeSolutions } from 'lib/mission-optimizer';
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
  store.overrides.value.tankLevel = false;
});

function backupWith(opts: {
  ftl?: number;
  missions?: Array<{ ship: number; status?: number; durationType?: number }>;
  tankLevel?: number;
  craftingXp?: number;
  tankFuels?: number[];
  artifactStatus?: ei.ArtifactsDB.ICraftableArtifact[];
  virtueArtifactStatus?: ei.ArtifactsDB.ICraftableArtifact[];
  virtueAfx?: Partial<ei.Backup.IArtifacts>;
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

// STA-17: 25 LONG missions at 1.4 points each added up to 34.99999999999999 and missed a threshold of 35.
describe('STA-17 launch points', () => {
  it('25 LONG Millennium Chicken missions reach level 2 (threshold 35)', () => {
    expect(shipLevelLaunchPointThresholds(Spaceship.MILLENIUM_CHICKEN)[2]).toBe(35);
    const missions = Array.from({ length: 25 }, () => ({
      ship: Spaceship.MILLENIUM_CHICKEN,
      status: Status.COMPLETE,
      durationType: DurationType.LONG,
    }));
    store.setPlayerData(backupWith({ missions }));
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
    expect(store.playerShipsConfig.value!.shipLevels[Spaceship.CHICKEN_HEAVY]).toBe(3);
  });
});

// STA-14: a tank level outside 0 to 7 has no tank size, which left the fuel capacity undefined.
describe('STA-14 tank level out of range', () => {
  it('replaces a stored level of 9 or -1', async () => {
    for (const bad of [9, -1]) {
      ls['/artifact-explorer/_extras'] = JSON.stringify({ craftingLevel: 30, previousCrafts: 0, tankLevel: bad });
      const loaded = store.loadExtras();
      expect(fuelTankSizes[loaded.tankLevel]).toBeDefined();
    }
  });
  it('reads a level above 7 in a save as the largest tank', () => {
    store.setPlayerData(backupWith({ tankLevel: 9 }));
    expect(store.effectiveFuelTankCapacity.value).toBe(fuelTankSizes[7]);
  });
});

describe('STA-18 aborted missions', () => {
  it('counts a ship whose only mission was aborted as launched', () => {
    const missions = [{ ship: Spaceship.HENERPRISE, status: Status.ABORTED, durationType: DurationType.SHORT }];
    store.setPlayerData(backupWith({ missions }));
    expect(store.playerShipsConfig.value!.shipVisibility[Spaceship.HENERPRISE]).toBe(true);
  });
});

describe('STA-19 virtue crafted counts', () => {
  const spec = { name: ei.ArtifactSpec.Name.PUZZLE_CUBE, level: ei.ArtifactSpec.Level.INFERIOR };
  it('sums the standard and virtue counts', () => {
    store.setPlayerData(
      backupWith({
        artifactStatus: [{ spec, count: 3 }],
        virtueArtifactStatus: [{ spec, count: 4 }],
      })
    );
    const crafted = store.playerInventory.value!.getItem(spec).crafted;
    expect(crafted).toBe(7);
  });
});

describe('STA-20 tank level and crafting xp source', () => {
  it('reads both off the standard artifacts data, not virtue.afx', () => {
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

// STA-22: a tank array too short to hold the virtue eggs (indices 20 to 24) read as an empty tank.
describe('STA-22 short virtue tank arrays', () => {
  it('fall back to the tank capacity as the fuel budget', () => {
    for (const len of [5, 24]) {
      store.setPlayerData(backupWith({ tankFuels: new Array(len).fill(1e9) }));
      expect(store.playerTankFuels.value).toBeNull();
    }
    store.setPlayerData(backupWith({ tankFuels: new Array(25).fill(1e9) }));
    expect(store.playerTankFuels.value).not.toBeNull();
    store.missionFilters.value.fuelFromTankContents = true;
    store.setPlayerData(backupWith({ tankFuels: new Array(24).fill(1e9) }));
    expect(store.effectiveFuelByEggCapacity.value).toBeNull();
  });
});

// STA-24: the two totals of fuel burned were added up in different orders and could differ in the last bit.
describe('STA-24 fuelByEgg total', () => {
  it('is the same double from finalizeSolutions as from optimizeFull', () => {
    const data = [
      { s: Spaceship.VOYEGGER, rate: 131457.38571428572, k: 7 },
      { s: Spaceship.BCR, rate: 55843.24285714285, k: 9 },
      { s: Spaceship.ATREGGIES, rate: 46546.24285714285, k: 7 },
      { s: Spaceship.CORELLIHEN_CORVETTE, rate: 19136.52857142857, k: 4 },
    ];
    // As `optimizeFull` adds it up: count times rate, in allocation order.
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
    const [sol] = finalizeSolutions([makeSolution({ choiceHistory })], new Map());
    const finalized = sol.fuelByEgg.get(ei.Egg.CURIOSITY)!;
    expect(finalized).toBe(core);
  });
});

// STA-28: a craft budget that was not a valid number read as no cap.
describe('STA-28 craft budget capacities', () => {
  it('rejects a NaN, negative or infinite capacity', () => {
    for (const capacity of [NaN, -1, Infinity]) {
      expect(() =>
        normalizeProblem({ craftBudget: { capacity, unitPrices: new Map() }, fuelCapacity: 1 } as never)
      ).toThrow();
    }
  });
});

// STA-29: settings stored by an older version. A budget without its amount read as 0, and the old limit per ship must
// not be read as a budget for the plan.
describe('STA-29 stored gem budget', () => {
  const stored = (filters: object) => {
    ls['/artifact-explorer/_mission_filters'] = JSON.stringify(filters);
    store.missionFilters.value = store.loadMissionFilters();
  };
  it('gives an enabled budget without an amount a positive one', () => {
    stored({ gemBudgetEnabled: true });
    expect(store.gemBudget.effective).toBeGreaterThan(0);
  });
  it('ignores a price limit per ship from an older version', () => {
    stored({ maxGemCostEnabled: true, maxGemCost: 1e24, waitTimeDays: '12d' });
    expect(store.missionFilters.value.gemBudgetEnabled).toBe(false);
    expect(store.gemBudget.effective).toBeUndefined();
    expect(store.missionFilters.value).not.toHaveProperty('maxGemCost');
    expect(store.missionFilters.value.waitTimeDays).toBe('12d');
  });
});

// The save is decoded with `toObject`, which leaves out unset fields, so research stored without a level arrives as
// `undefined` where protobuf's default is 0.
describe('epic research entry with no level', () => {
  function backupWithLevellessResearch(eiUserId?: string): ei.IBackup {
    const b = backupWith({});
    b.game!.epicResearch = [{ id: 'afx_mission_time' }, { id: 'afx_mission_capacity' }];
    if (eiUserId) b.eiUserId = eiUserId;
    return b;
  }

  it('reads as level 0 in the effective config', () => {
    store.setPlayerData(backupWithLevellessResearch());
    expect(store.effectiveConfig.value.epicResearchFTLLevel).toBe(0);
    expect(store.effectiveConfig.value.epicResearchZerogLevel).toBe(0);
  });

  it('sets level 0 in the manual config on a first load', () => {
    store.setPlayerData(backupWithLevellessResearch('EI1111111111111111'));
    expect(store.config.value.epicResearchFTLLevel).toBe(0);
    expect(store.config.value.epicResearchZerogLevel).toBe(0);
  });
});

describe('damaged stored settings', () => {
  const reload = async (key: string, stored: string) => {
    vi.resetModules();
    ls[`/artifact-explorer/_${key}`] = stored;
    return import('@/store');
  };

  it.each([
    ['config', 'config'],
    ['overrides', 'overrides'],
    ['extras', 'extras'],
    ['mission_filters', 'missionFilters'],
  ] as const)('%s falls back to the defaults', async (key, name) => {
    const defaults = JSON.stringify(store[name].value);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const stored of ['{', 'null', '[]', '"text"', '{"targets":null,"shipLevels":null}']) {
      expect(JSON.stringify((await reload(key, stored))[name].value), stored).toBe(defaults);
    }
  });

  it('config falls back to the defaults when only its targets are missing', async () => {
    const defaults = JSON.stringify(store.config.value);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stored = JSON.stringify({ ...store.config.value, targets: null });
    expect(JSON.stringify((await reload('config', stored)).config.value)).toBe(defaults);
  });
});
