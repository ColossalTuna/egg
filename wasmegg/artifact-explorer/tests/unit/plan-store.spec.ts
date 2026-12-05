import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fuelTankSizes } from 'lib';
import { normalizeBudgetInput, parseBudgetInput } from '@/store/budget-input';

let store: typeof import('@/store');
beforeEach(async () => {
  vi.stubGlobal('window', { location: { pathname: '/artifact-explorer/' } });
  vi.stubGlobal('localStorage', {});
  store = await import('@/store');
  store.clearPlayerData();
  store.setOverrideTankLevel(false);
  store.setGemCostMode('unlimited');
  store.setMaxGoldenEggCostEnabled(false);
});

describe('optimizer budget and scope regressions', () => {
  it('uses the manual tank level without a save, and respects save overrides', () => {
    for (const level of [0, 2, 7]) {
      store.setTankLevel(level);
      expect(store.effectiveFuelTankCapacity.value).toBe(fuelTankSizes[level]);
    }
    store.playerTankLevel.value = 3;
    expect(store.effectiveTankLevel.value).toBe(3);
    store.setOverrideTankLevel(true);
    store.setTankLevel(1);
    expect(store.effectiveTankLevel.value).toBe(1);
  });

  it('keeps the price draft across price-mode switches', () => {
    store.setGemCostMode('custom');
    store.setGemCostInput('10S');
    expect(store.effectiveMaxGemCost.value).toBe(parseBudgetInput('10S'));
    store.setGemCostMode('unlimited');
    expect(store.effectiveMaxGemCost.value).toBeUndefined();
    store.setGemCostMode('custom');
    expect(store.effectiveMaxGemCost.value).toBe(parseBudgetInput('10S'));
  });

  it('invalid drafts block active budgets and never reuse their previous numeric values', () => {
    store.setGemCostMode('custom');
    store.setGemCostInput('10M');
    store.setMaxGoldenEggCostEnabled(true);
    store.setCraftingCostInput('2M');
    for (const raw of ['', 'oops', '-1', 'Infinity', '1e999']) {
      store.setGemCostInput(raw);
      store.setCraftingCostInput(raw);
      expect(store.effectiveMaxGemCost.value).toBeNaN();
      expect(store.effectiveCraftingBudget.value).toBeNaN();
      expect(store.costBudgetsValid.value).toBe(false);
      expect(store.gemCostInput.value).toBe(raw);
    }
    store.setGemCostMode('unlimited');
    store.setMaxGoldenEggCostEnabled(false);
    expect(store.costBudgetsValid.value).toBe(true);
    store.setGemCostMode('custom');
    store.setGemCostInput('0');
    expect(store.effectiveMaxGemCost.value).toBe(0);
  });

  it('shows a stored cap in OoM units while still enforcing it to the digit', () => {
    store.setMaxGoldenEggCostEnabled(true);
    store.setMaxGoldenEggCost(1234567);
    expect(store.craftingCostInput.value).toBe('1.235M');
    expect(store.effectiveCraftingBudget.value).toBe(1234567);
    store.setCraftingCostInput('1.235M');
    expect(store.effectiveCraftingBudget.value).toBe(1235000);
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
