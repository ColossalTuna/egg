// The sidebar's budgets as the solve sees them: the fuel tank, the total gem budget and the crafting cost cap.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ei, fuelTankSizes } from 'lib';
import { normalizeBudgetInput, parseBudgetInput } from '@/store/budget-input';

let store: typeof import('@/store');
beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('window', { location: { pathname: '/artifact-explorer/' } });
  vi.stubGlobal('localStorage', {});
  store = await import('@/store');
});

// The smallest save the store accepts, with `goldenEggs` to spend.
const save = (goldenEggs: number) =>
  ({
    game: { epicResearch: [], goldenEggsEarned: goldenEggs, goldenEggsSpent: 0 },
    artifactsDb: {},
  }) as unknown as ei.IBackup;

describe('optimizer budgets', () => {
  it('uses the manual tank level without a save, and the save level over it unless overridden', () => {
    for (const level of [0, 2, 7]) {
      store.setTankLevel(level);
      expect(store.effectiveFuelTankCapacity.value).toBe(fuelTankSizes[level]);
    }
    store.playerTankLevel.value = 3;
    expect(store.effectiveTankLevel.value).toBe(3);
    store.overrides.value.tankLevel = true;
    store.setTankLevel(1);
    expect(store.effectiveTankLevel.value).toBe(1);
  });

  it('sends no gem budget while unlimited, and keeps the typed one for when it is switched back on', () => {
    expect(store.missionFilters.value.gemBudgetEnabled).toBe(false);
    expect(store.gemBudget.effective).toBeUndefined();
    store.missionFilters.value.gemBudgetEnabled = true;
    store.gemBudget.input = '10S';
    expect(store.gemBudget.effective).toBe(parseBudgetInput('10S'));
    store.missionFilters.value.gemBudgetEnabled = false;
    expect(store.gemBudget.effective).toBeUndefined();
    store.missionFilters.value.gemBudgetEnabled = true;
    expect(store.gemBudget.effective).toBe(parseBudgetInput('10S'));
  });

  it('blocks the solve on an invalid draft rather than reusing the last number that parsed', () => {
    store.missionFilters.value.gemBudgetEnabled = true;
    store.gemBudget.input = '10M';
    store.setMaxGoldenEggCostEnabled(true);
    store.craftingBudget.input = '2M';
    for (const raw of ['', 'oops', '-1', 'Infinity', '1e999']) {
      store.gemBudget.input = raw;
      store.craftingBudget.input = raw;
      expect(store.gemBudget.effective).toBeNaN();
      expect(store.craftingBudget.effective).toBeNaN();
      expect(store.costBudgetsValid.value).toBe(false);
      expect(store.gemBudget.input).toBe(raw);
    }
    store.missionFilters.value.gemBudgetEnabled = false;
    store.setMaxGoldenEggCostEnabled(false);
    expect(store.costBudgetsValid.value).toBe(true);
    store.missionFilters.value.gemBudgetEnabled = true;
    store.gemBudget.input = '0';
    expect(store.gemBudget.effective).toBe(0);
  });

  it('shows a stored cap in OoM units while still enforcing it to the digit', () => {
    store.setPlayerData(save(1234567));
    store.setMaxGoldenEggCostEnabled(true);
    expect(store.craftingBudget.input).toBe('1.235M');
    expect(store.craftingBudget.effective).toBe(1234567);
    // Leaving the field untouched does not round the cap to what is shown.
    store.craftingBudget.normalize();
    expect(store.craftingBudget.effective).toBe(1234567);
    store.craftingBudget.input = '1.235M';
    expect(store.craftingBudget.effective).toBe(1235000);
  });

  it('re-spells a typed budget on leaving the field without changing it, and leaves an invalid one as typed', () => {
    store.missionFilters.value.gemBudgetEnabled = true;
    store.gemBudget.input = '10000000';
    store.gemBudget.normalize();
    expect(store.gemBudget.input).toBe('10M');
    expect(store.gemBudget.effective).toBe(10e6);
    store.gemBudget.input = 'bad';
    store.gemBudget.normalize();
    expect(store.gemBudget.input).toBe('bad');
    expect(store.costBudgetsValid.value).toBe(false);
  });

  it('drops a crafting cost draft with the cap it was typed for', () => {
    store.setMaxGoldenEggCostEnabled(true);
    store.craftingBudget.input = 'oops';
    store.setMaxGoldenEggCostEnabled(false);
    store.setMaxGoldenEggCostEnabled(true);
    expect(store.costBudgetsValid.value).toBe(true);
    store.craftingBudget.input = 'oops';
    store.setMaxGoldenEggCostEnabled(false);
    store.setPlayerData(save(5e6));
    store.setMaxGoldenEggCostEnabled(true);
    expect(store.craftingBudget.effective).toBe(5e6);
    expect(store.craftingBudget.input).toBe('5M');
  });
});

describe('cost input normalization', () => {
  it('normalizes only valid values without rounding their numeric meaning', () => {
    for (const raw of ['1000000', ' 2M ', '0', '123456789.12345', '10S']) {
      expect(parseBudgetInput(normalizeBudgetInput(raw))).toBe(parseBudgetInput(raw));
    }
    expect(normalizeBudgetInput('1000000')).toBe('1M');
    expect(normalizeBudgetInput('invalid')).toBe('invalid');
  });
});
