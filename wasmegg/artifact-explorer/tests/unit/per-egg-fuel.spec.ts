// The per-egg fuel budget: a plan limited by what the tank holds of each egg now, instead of by the size of the tank.

import { describe, it, expect } from 'vitest';
import { ei, perfectShipsConfig } from 'lib';
import { buildRecipeDag } from '@/lib';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import { optimize } from './spec-helpers';

const TARGET = 'puzzle-cube-4';
const TANK = 500e12;
const HUGE = 1e18; // more than any plan burns

// Every egg a mission can burn except Humility, whose fuel is free.
const EGGS = [ei.Egg.CURIOSITY, ei.Egg.INTEGRITY, ei.Egg.RESILIENCE, ei.Egg.KINDNESS];

const DAG = buildRecipeDag([TARGET], 30);
const MENU = enumerateLaunchOptions(perfectShipsConfig, DAG);

function problemOf(fuelAxes?: { egg: ei.Egg | null; capacity: number }[]) {
  return {
    options: MENU,
    dag: DAG,
    targets: [TARGET],
    fuelCapacity: TANK,
    fuelAxes,
    timeCapacityPerSlot: 30 * 86400,
    slots: 3,
    ownedStock: new Map<string, number>(),
  };
}

// One axis per capacity, in the order of `EGGS`.
const axes = (...capacities: number[]) => capacities.map((capacity, i) => ({ egg: EGGS[i], capacity }));

// A tank with the same amount of every egg.
const stockOf = (amount: number) => new Map<ei.Egg, number>(EGGS.map(egg => [egg, amount]));

describe('fuel axes', () => {
  it('defaults to one budget for the whole tank', () => {
    const model = buildModel(problemOf());
    expect(model.fuelAxes).toEqual([{ egg: null, capacity: TANK }]);
    for (const group of model.groups) {
      expect(group.fuelFractions).toHaveLength(1);
      expect(group.fuelFractions[0]).toBeGreaterThanOrEqual(0);
    }
  });

  it('reads an unusable capacity as empty on every axis', () => {
    // No numeric value means "unlimited", Infinity included.
    const model = buildModel(problemOf(axes(NaN, Infinity, -1, 5e12)));
    expect(model.fuelAxes.map(axis => axis.capacity)).toEqual([0, 0, 0, 5e12]);
  });

  it('reads an empty list of axes as an empty tank', () => {
    // A visit that arrives with no fuel has an empty list, and a model with no axes would have no fuel limit.
    const model = buildModel(problemOf([]));
    expect(model.fuelAxes).toEqual([{ egg: null, capacity: 0 }]);
    for (const group of model.groups) {
      expect(group.fuelFractions[0]).toBe(0);
    }
  });

  it('separates options that cost the same in total but draw on different eggs', () => {
    const perEgg = buildModel(problemOf(axes(HUGE, HUGE, HUGE, HUGE)));
    for (const group of perEgg.groups) {
      expect(group.fuelFractions).toHaveLength(4);
    }
    // These budgets drop no option, and grouping by each egg can only split the groups of the one-budget model.
    const aggregate = buildModel(problemOf());
    expect(perEgg.groups.length).toBeGreaterThanOrEqual(aggregate.groups.length);
  });

  it('drops options needing more of one egg than the player has', () => {
    const generous = buildModel(problemOf(axes(HUGE, HUGE)));
    const starved = buildModel(problemOf(axes(HUGE, 1)));
    expect(starved.groups.length).toBeLessThan(generous.groups.length);
    // Axis 1 is integrity.
    for (const group of starved.groups) {
      expect(group.fuelFractions[1]).toBeLessThanOrEqual(1);
    }
  });
});

describe('optimizeFull with a per-egg budget', () => {
  const config = {
    desiredArtifactNodeIds: [TARGET],
    fuelTankCapacity: TANK,
    timeBudgetSeconds: 30 * 86400,
    includeNotEnoughData: false,
  };

  // Chicken One, Nine and Heavy burn only Humility, which is never budgeted, so they still fly.
  it('flies only missions that burn no budgeted egg on an empty tank', async () => {
    const solution = await optimize(config, perfectShipsConfig, DAG, new Map(), { fuelByEggCapacity: stockOf(0) });
    expect(solution.fuelUsed).toBe(0);
    expect(solution.fuelByEgg.size).toBe(0);
    for (const choice of solution.choiceHistory) {
      expect(choice.actualFuelByEgg.size).toBe(0);
    }
  });

  it('burns no more of any egg than is stocked', async () => {
    const stock = stockOf(20e12);
    const solution = await optimize(config, perfectShipsConfig, DAG, new Map(), { fuelByEggCapacity: stock });
    expect(solution.choiceHistory.length).toBeGreaterThan(0);
    for (const [egg, used] of solution.fuelByEgg) {
      expect(used).toBeLessThanOrEqual(stock.get(egg)! * (1 + 1e-9));
    }
  });

  it('does at least as well with a huge stock of every egg as with a 500T tank', async () => {
    const tank = await optimize(config, perfectShipsConfig, DAG, new Map());
    const perEgg = await optimize({ ...config, fuelTankCapacity: HUGE }, perfectShipsConfig, DAG, new Map(), {
      fuelByEggCapacity: stockOf(HUGE),
    });
    expect(perEgg.bestProbability).toBeGreaterThanOrEqual(tank.bestProbability - 1e-9);
  });
});
