import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import { useRocketsStore } from 'lib/planners/stores/rockets';
import { useFuelTankStore } from './fuelTank';
import { DurationType, Spaceship, FUEL_REQUIREMENTS } from '@/lib/missions';

const atreggiesEpicFuel = (egg: 'curiosity' | 'kindness' | 'resilience') =>
  FUEL_REQUIREMENTS[Spaceship.ATREGGIES][DurationType.EPIC].find(r => r.egg === egg)!.amount;

beforeEach(() => {
  setActivePinia(createPinia());
});

function fillTank(multiplesOfAtreggiesEpic: number) {
  const tank = useFuelTankStore();
  for (const egg of ['curiosity', 'kindness', 'resilience'] as const) {
    tank.setFuelAmount(egg, atreggiesEpicFuel(egg) * multiplesOfAtreggiesEpic);
  }
}

describe('the mission queue', () => {
  it('charges every queued launch to one fuel budget', () => {
    const rockets = useRocketsStore();
    fillTank(10);
    rockets.setCount(Spaceship.ATREGGIES, DurationType.EPIC, 9);

    expect(rockets.totalFuelCost.curiosity).toBe(atreggiesEpicFuel('curiosity') * 9);
    expect(rockets.isOverBudget).toBe(false);

    rockets.setCount(Spaceship.ATREGGIES, DurationType.EPIC, 12);
    expect(rockets.isOverBudget).toBe(true);
  });

  it('counts the fuel an entry already uses as available to that entry', () => {
    const rockets = useRocketsStore();
    fillTank(10);
    expect(rockets.maxForMission(Spaceship.ATREGGIES, DurationType.EPIC)).toBe(10);

    rockets.setCount(Spaceship.ATREGGIES, DurationType.EPIC, 4);
    expect(rockets.maxForMission(Spaceship.ATREGGIES, DurationType.EPIC)).toBe(10);
  });

  it('exempts Humility from the over-budget check while still costing it', () => {
    // A launch takes Humility from the tank, but the budget check skips it. One of the two is wrong, and this test only
    // records the current behavior.
    const rockets = useRocketsStore();
    const tank = useFuelTankStore();
    fillTank(10);
    tank.setFuelAmount('humility', 0);
    rockets.setCount(Spaceship.ATREGGIES, DurationType.EPIC, 1);
    expect(rockets.totalFuelCost.humility).toBeGreaterThan(0);
    expect(rockets.isOverBudget).toBe(false);
  });
});
