// The inline optimizer's request, and the panel settings the store keeps across a reload.

// The store reads localStorage under a key with the page's path as soon as it is created, and node has neither. A plain
// object is enough, because `lib/utils.ts` indexes localStorage instead of calling its methods.
const storage: Record<string, string> = {};
const STORED = '/_humility_optimizer';
Object.assign(globalThis, { window: { location: { pathname: '/' } }, localStorage: storage });

import { readFileSync } from 'node:fs';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { beforeEach, describe, expect, it } from 'vitest';

import { Inventory, newShipsConfig } from 'lib';
import { MAX_DOUBLE_CAPACITY_SECONDS } from 'lib/mission-optimizer/capacity';
import type { PlayerData } from 'lib/mission-optimizer/player-data';
import { gemBudgetFor, sliceHumilityVisits } from 'lib/mission-optimizer/plan/read';
import type { PlanSave } from 'lib/mission-optimizer/plan/schema';

import { newVisitSettings, type OptimizerVisitSettings } from './humilityOptimizer';
import { buildRequest } from './humilityOptimizerEngine';
import { useHumilityOptimizerStore } from '@/stores/humilityOptimizer';

const FIXTURES = new URL('../../../artifact-explorer/tests/fixtures/', import.meta.url).pathname;
const [visit] = sliceHumilityVisits(JSON.parse(readFileSync(FIXTURES + 'ascension-plan.json', 'utf8')) as PlanSave);

const player: PlayerData = {
  shipsConfig: newShipsConfig(),
  inventory: new Inventory({ inventoryItems: [] }),
  totalCraftingXp: 0,
  tankLevel: null,
  tankFuels: null,
  goldenEggs: 0,
};

const asked = (patch: Partial<OptimizerVisitSettings>): OptimizerVisitSettings => ({
  ...newVisitSettings(),
  targetIds: ['puzzle-cube-4'],
  duration: '3d',
  ...patch,
});

describe('the request the panel sends', () => {
  it('has no sleep or event field by default', () => {
    const { input } = buildRequest(visit, asked({}), player)!;
    expect('sleepSeconds' in input).toBe(false);
    expect('eventWindowSeconds' in input).toBe(false);
  });

  it('passes on the sleep and event windows, with the event capped', () => {
    const { input } = buildRequest(
      visit,
      asked({ sleepEnabled: true, sleepHours: 8, doubleCapacityEnabled: true, doubleCapacityRemaining: '3d' }),
      player
    )!;
    expect(input.sleepSeconds).toBe(8 * 3600);
    expect(input.eventWindowSeconds).toBe(MAX_DOUBLE_CAPACITY_SECONDS);
  });

  it('passes the time since waking as the wake offset, only with sleep on', () => {
    const on = buildRequest(visit, asked({ sleepEnabled: true, sleepHours: 8, hoursSinceWake: 3.5 }), player)!;
    expect(on.input.wakeOffsetSeconds).toBe(3.5 * 3600);
    const off = buildRequest(visit, asked({ sleepEnabled: false, sleepHours: 8, hoursSinceWake: 3.5 }), player)!;
    expect('wakeOffsetSeconds' in off.input).toBe(false);
    const woke = buildRequest(visit, asked({ sleepEnabled: true, sleepHours: 8 }), player)!;
    expect('wakeOffsetSeconds' in woke.input).toBe(false);
  });

  it('has no sleep field while sleep is off, whatever hours are stored', () => {
    const { input } = buildRequest(visit, asked({ sleepEnabled: false, sleepHours: 8 }), player)!;
    expect('sleepSeconds' in input).toBe(false);
  });

  it('caps what all the ships cost together at what the visit earns, unless told not to', () => {
    const earned = gemBudgetFor(visit, 3 * 86400);
    const limited = buildRequest(visit, asked({}), player)!;
    expect(limited.input.gemBudget).toBe(earned);
    expect(limited.gemBudget).toBe(earned);
    // The panel can pass a budget other than the current earnings.
    expect(buildRequest(visit, asked({}), player, 5e30)!.input.gemBudget).toBe(5e30);
    const unlimited = buildRequest(visit, asked({ gemLimit: 'unlimited' }), player)!;
    expect(unlimited.input.gemBudget).toBeUndefined();
    expect(unlimited.gemBudget).toBe(earned);
  });

  it('is null while the event is on without a valid time left', () => {
    expect(buildRequest(visit, asked({ doubleCapacityEnabled: true, doubleCapacityRemaining: 'soon' }), player)).toBe(
      null
    );
  });
});

describe("the panel's stored settings", () => {
  beforeEach(() => {
    for (const key of Object.keys(storage)) delete storage[key];
    setActivePinia(createPinia());
  });

  it('loads a visit stored without schedule settings with sleep and the event off', () => {
    const stored: Partial<OptimizerVisitSettings> = asked({});
    delete stored.sleepEnabled;
    delete stored.hoursSinceWake;
    delete stored.sleepHours;
    delete stored.doubleCapacityEnabled;
    delete stored.doubleCapacityRemaining;
    storage[STORED] = JSON.stringify({ version: 1, template: stored, visits: { [visit.visitId]: stored } });
    const settings = useHumilityOptimizerStore().settingsFor(visit);
    expect(settings).toMatchObject({
      sleepEnabled: false,
      sleepHours: 0,
      hoursSinceWake: 0,
      doubleCapacityEnabled: false,
      doubleCapacityRemaining: '48h',
    });
    expect(settings.targetIds).toEqual(['puzzle-cube-4']);
  });

  it('turns sleep on for a visit stored with sleep hours but no switch', () => {
    const asleep = { ...asked({}), sleepHours: 7 } as Partial<OptimizerVisitSettings>;
    delete asleep.sleepEnabled;
    storage[STORED] = JSON.stringify({ version: 1, template: asleep, visits: { [visit.visitId]: asleep } });
    expect(useHumilityOptimizerStore().settingsFor(visit)).toMatchObject({ sleepEnabled: true, sleepHours: 7 });
  });

  it('keeps the settings of a visit, starts the next visit from them, and clamps them on reload', async () => {
    const store = useHumilityOptimizerStore();
    store.update(visit, {
      sleepEnabled: true,
      sleepHours: 30,
      hoursSinceWake: 5.5,
      doubleCapacityEnabled: true,
      doubleCapacityRemaining: '5h',
    });
    expect(store.settingsFor({ ...visit, visitId: 'another' })).toMatchObject({
      sleepEnabled: true,
      doubleCapacityEnabled: true,
      doubleCapacityRemaining: '5h',
    });
    // A reload builds the store again from what was stored.
    await nextTick();
    setActivePinia(createPinia());
    expect(useHumilityOptimizerStore().settingsFor(visit)).toMatchObject({
      sleepEnabled: true,
      sleepHours: 16,
      hoursSinceWake: 5.5,
      doubleCapacityEnabled: true,
    });
  });
});
