// Which stored settings the store accepts.

import { describe, it, expect } from 'vitest';

import { isMissionFilters, newMissionFilters } from '@/store/schema';

describe('MissionFilters', () => {
  it('rejects a maxGoldenEggCost that is negative or not finite', () => {
    for (const maxGoldenEggCost of [-1, NaN, Infinity, -Infinity]) {
      expect(isMissionFilters({ ...newMissionFilters(), maxGoldenEggCost })).toBe(false);
    }
  });

  it('accepts a maxGoldenEggCost of zero, which allows no crafting cost', () => {
    expect(isMissionFilters({ ...newMissionFilters(), maxGoldenEggCost: 0 })).toBe(true);
  });
});

// `schedule-settings.spec.ts` covers the rules for these fields. These tests check that the store applies them.
describe('MissionFilters schedule fields', () => {
  it('accepts a record without the 2x capacity event fields', () => {
    const withoutEvent: Record<string, unknown> = { ...newMissionFilters() };
    delete withoutEvent.doubleCapacityEnabled;
    delete withoutEvent.doubleCapacityRemaining;
    expect(isMissionFilters(withoutEvent)).toBe(true);
  });

  it('starts with the event off and 48h remaining', () => {
    expect(newMissionFilters()).toMatchObject({ doubleCapacityEnabled: false, doubleCapacityRemaining: '48h' });
  });

  it('rejects mistyped event fields', () => {
    expect(isMissionFilters({ ...newMissionFilters(), doubleCapacityRemaining: 48 })).toBe(false);
    expect(isMissionFilters({ ...newMissionFilters(), doubleCapacityEnabled: 'yes' })).toBe(false);
  });
});
