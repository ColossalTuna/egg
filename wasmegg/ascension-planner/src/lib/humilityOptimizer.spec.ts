import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { ei, fuelTankSizes } from 'lib';

import type { Action } from '@/types';
import {
  currentHumilityVisit,
  DamagedPlanError,
  durationSeconds,
  gemBudgetFor,
  gemBudgetToAsk,
  type HumilityVisit,
} from './humilityOptimizer';
import { humilitySourceTag } from './humilityMissionsStage';

const FIXTURES = new URL('./fixtures/', import.meta.url).pathname;
const plan = () =>
  (JSON.parse(readFileSync(FIXTURES + 'ascension-plan.json', 'utf8')) as { actions: Action[] }).actions;

const EPIC_RESEARCH = { afx_mission_time: 55, afx_mission_capacity: 8 };

const read = (actions: Action[], insertBefore = actions.length) =>
  currentHumilityVisit(actions, actions.slice(0, insertBefore), EPIC_RESEARCH);

// The fixture's two visits, each read as the one the planner is on.
const firstVisit = (actions = plan()) => read(actions, 3)!.visit;
const secondVisit = (actions = plan()) => read(actions)!.visit;

// The plan with one action changed, possibly to something the types rule out.
function planWith(actionId: string, patch: { totalTimeSeconds?: unknown; endState?: Record<string, unknown> }) {
  return plan().map(action =>
    action.id === actionId ? { ...action, ...patch, endState: { ...action.endState, ...patch.endState } } : action
  ) as Action[];
}

// The plan with a launch at the end of its first visit that burns 100T of Curiosity and has a higher earnings rate.
function withLaunch(sourceTag?: string): Action[] {
  const actions = plan();
  const before = actions[2];
  const launch = {
    ...before,
    id: 'launch_f6f6f6f',
    type: 'launch_missions',
    totalTimeSeconds: 7200,
    payload: { missions: [], totalTimeSeconds: 7200, totalMissions: 0, fuelConsumed: { curiosity: 100e12 } },
    endState: {
      ...before.endState,
      fuelTankAmounts: { ...before.endState.fuelTankAmounts, curiosity: 350e12 },
      onlineEarnings: 8e33,
    },
    sourceTag,
  } as unknown as Action;
  return [...actions.slice(0, 3), launch, ...actions.slice(3)];
}

describe('the visit the planner is on', () => {
  it('is the last Humility run when the plan ends on Humility', () => {
    const current = read(plan());
    expect(current?.visit.visitId).toBe('shift_e5e5e5e');
    expect(current?.visit.visitIndex).toBe(1);
    expect(current?.visit.label).toBe('Humility #2');
    expect(current?.visitCount).toBe(2);
  });

  it('is the earlier visit while that group is being edited', () => {
    // Editing a past group inserts before the shift that leaves it.
    const current = read(plan(), 3);
    expect(current?.visit.visitId).toBe('shift_a1b2c3d');
    expect(current?.visit.visitIndex).toBe(0);
    expect(current?.visit.label).toBe('Humility #1');
    expect(current?.visitCount).toBe(2);
  });

  it('counts every egg in the tank against the room left, Humility included', () => {
    const actions = plan();
    const tank = { curiosity: 100e12, integrity: 0, humility: 50e12, resilience: 0, kindness: 0 };
    for (const action of actions.slice(1, 3)) action.endState = { ...action.endState, fuelTankAmounts: tank };
    expect(read(actions, 3)?.tankFree).toBe(fuelTankSizes[6] - 150e12);
    // The fixture's second visit holds more fuel than its tank level allows, so no room is left.
    expect(read(plan())?.tankFree).toBe(0);
  });

  it('is nothing while the insertion point is on another egg', () => {
    expect(read(plan(), 5)).toBeNull();
    expect(read(plan(), 1)).toBeNull();
  });

  it('budgets the tank as it stands after a launch made by hand', () => {
    const current = read(withLaunch(), 4);
    expect(current?.visit.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(350e12);
    expect(current?.visit.earningsPerSecond).toBe(8e33);
  });

  it('describes the visit without the missions the optimizer staged for it', () => {
    const current = read(withLaunch(humilitySourceTag('shift_a1b2c3d')), 4);
    // Restaging replaces the launch, so neither the fuel it burned nor its earnings rate counts.
    expect(current?.visit.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(450e12);
    expect(current?.visit.earningsPerSecond).toBe(5e33);
  });

  it("leaves another visit's staged missions alone", () => {
    const current = read(withLaunch(humilitySourceTag('shift_e5e5e5e')), 4);
    expect(current?.visit.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(350e12);
  });
});

describe('what the visit has to spend', () => {
  it('is read for each visit, because the tank and the bank change between them', () => {
    const [first, second] = [firstVisit(), secondVisit()];
    expect(first.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(450e12);
    expect(second.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(800e12);
    expect([first.tankLevel, second.tankLevel]).toEqual([6, 7]);
    expect([first.bankValue, second.bankValue]).toEqual([1.9e39, 9e39]);
  });

  it('leaves out Humility fuel, as the optimizer does', () => {
    for (const visit of [firstVisit(), secondVisit()]) {
      expect([...visit.fuelByEgg.keys()].sort()).toEqual(
        [ei.Egg.CURIOSITY, ei.Egg.INTEGRITY, ei.Egg.RESILIENCE, ei.Egg.KINDNESS].sort()
      );
    }
  });

  it("takes both epic research levels from the plan's own, and an absent one as zero", () => {
    const levels = ({ epicResearchFTLLevel, epicResearchZerogLevel }: HumilityVisit) => [
      epicResearchFTLLevel,
      epicResearchZerogLevel,
    ];
    expect(levels(firstVisit())).toEqual([55, 8]);
    expect(levels(secondVisit())).toEqual([55, 8]);
    expect(levels(currentHumilityVisit(plan(), plan(), {})!.visit)).toEqual([0, 0]);
  });

  it('ignores the one-chicken earnings rate recorded on the arriving shift', () => {
    // `shift` sets the population to 1, so in a real plan the arrival snapshot has a rate far below the farm's. The
    // fixture's rates are flat, so it is set here.
    const troughed = () =>
      plan().map(a =>
        a.endState.currentEgg === 'humility' && a.type === 'shift'
          ? { ...a, endState: { ...a.endState, onlineEarnings: 6e19, offlineEarnings: 4e19 } }
          : a
      );
    // The first visit has a later action, which records the real rate.
    expect(firstVisit(troughed()).earningsPerSecond).toBe(5e33);
    // The second is the shift alone, so the rate comes from the action before it.
    expect(secondVisit(troughed()).earningsPerSecond).toBe(7e33);
  });

  it('is read for a plan whose first action is already on Humility', () => {
    // There is no earlier action to take a rate from.
    const current = read(plan().slice(1, 3));
    expect(current?.visit.visitId).toBe('shift_a1b2c3d');
    expect(current?.visit.earningsPerSecond).toBe(5e33);
  });

  it('takes the better of the two earnings rates', () => {
    // In the fixture the online rate is always the higher one.
    const offlineWins = planWith('wait_b1b1b1b', { endState: { onlineEarnings: 1e30, offlineEarnings: 8e33 } });
    expect(firstVisit(offlineWins).earningsPerSecond).toBe(8e33);
  });
});

describe('a damaged plan', () => {
  const fuel = plan()[1].endState.fuelTankAmounts;

  // The planner always writes these fields as non-negative numbers. Reading anything else as zero would give the visit
  // an empty budget without telling the player.
  it.each([
    ['tankLevel', { endState: { tankLevel: undefined } }],
    ['bankValue', { endState: { bankValue: null } }],
    ['onlineEarnings', { endState: { onlineEarnings: 'a lot' } }],
    ['offlineEarnings', { endState: { offlineEarnings: Number.POSITIVE_INFINITY } }],
    ['fuelTankAmounts.curiosity', { endState: { fuelTankAmounts: null } }],
    ['fuelTankAmounts.curiosity', { endState: { fuelTankAmounts: { ...fuel, curiosity: -1 } } }],
    ['fuelTankAmounts.integrity', { endState: { fuelTankAmounts: { ...fuel, integrity: null } } }],
    ['fuelTankAmounts.resilience', { endState: { fuelTankAmounts: { ...fuel, resilience: Number.NaN } } }],
    ['fuelTankAmounts.kindness', { endState: { fuelTankAmounts: { ...fuel, kindness: '1' } } }],
    ['totalTimeSeconds', { totalTimeSeconds: -3600 }],
  ])('is rejected for an unreadable %s on arrival, whichever visit is being planned', (field, patch) => {
    for (const visitOf of [firstVisit, secondVisit]) {
      const reading = () => visitOf(planWith('shift_a1b2c3d', patch));
      expect(reading).toThrow(DamagedPlanError);
      expect(reading).toThrow(`Action "shift_a1b2c3d" has an invalid ${field}.`);
    }
  });

  it('is rejected for a bad duration on any action, and a bad rate during a visit or just before it', () => {
    const [time, rate] = [{ totalTimeSeconds: null }, { endState: { onlineEarnings: null } }];
    expect(() => firstVisit(planWith('wait_d4d4d4d', time))).toThrow('"wait_d4d4d4d" has an invalid totalTimeSeconds');
    expect(() => firstVisit(planWith('wait_b1b1b1b', rate))).toThrow('"wait_b1b1b1b" has an invalid onlineEarnings');
    expect(() => firstVisit(planWith('start_a0a0a0a', rate))).toThrow('"start_a0a0a0a" has an invalid onlineEarnings');
  });

  it('is accepted when the optimizer does not read the bad number', () => {
    expect(firstVisit(planWith('shift_c3c3c3c', { endState: { onlineEarnings: null } }))).toEqual(firstVisit());
    expect(firstVisit(planWith('wait_b1b1b1b', { endState: { bankValue: null } }))).toEqual(firstVisit());
  });
});

// A plan that arrives on Humility with 100T of Curiosity in a 400T tank.
function smallPlan(): Action[] {
  const actions = plan().slice(0, 3);
  const tank = { curiosity: 100e12, integrity: 0, humility: 0, resilience: 0, kindness: 0 };
  for (const action of actions) action.endState = { ...action.endState, tankLevel: 6, fuelTankAmounts: tank };
  return actions;
}
function after(previous: Action, id: string, type: string, fuel: Record<string, number>, sourceTag?: string): Action {
  return {
    ...previous,
    id,
    type,
    totalTimeSeconds: 0,
    payload: {},
    endState: { ...previous.endState, fuelTankAmounts: { ...previous.endState.fuelTankAmounts, ...fuel } },
    sourceTag,
  } as unknown as Action;
}

describe('what staging already did to the tank', () => {
  const tag = humilitySourceTag('shift_a1b2c3d');

  it('leaves the stores staged for this visit out of both the budget and the used room', () => {
    const [start, arrival, wait] = smallPlan();
    // 250T of Kindness staged before the arrival, which every later snapshot then holds.
    const store = after(start, 'store_staged', 'store_fuel', { kindness: 250e12 }, tag);
    for (const action of [arrival, wait]) {
      action.endState = {
        ...action.endState,
        fuelTankAmounts: { ...action.endState.fuelTankAmounts, kindness: 250e12 },
      };
    }
    const current = read([start, store, arrival, wait]);
    expect(current?.visit.fuelByEgg.get(ei.Egg.KINDNESS)).toBe(0);
    expect(current?.visit.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(100e12);
    expect(current?.tankFree).toBe(fuelTankSizes[6] - 100e12);
  });

  it('gives back what a staged launch burned, not what it asked for', () => {
    const [start, arrival, wait] = smallPlan();
    // The launch burned 60T of Curiosity. It also asked for 80T of Humility, but the tank had none.
    const launch = after(wait, 'launch_staged', 'launch_missions', { curiosity: 40e12 }, tag);
    (launch as unknown as { payload: unknown }).payload = { fuelConsumed: { curiosity: 60e12, humility: 80e12 } };
    const later = after(launch, 'wait_later', 'wait_for_time', {});
    const current = read([start, arrival, wait, launch, later]);
    expect(current?.visit.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(100e12);
    expect(current?.tankFree).toBe(fuelTankSizes[6] - 100e12);
  });
});

describe('fuel stored for a later visit', () => {
  it('is not this visit’s to burn, and still takes up room in the tank', () => {
    const actions = plan();
    // The second visit's staging stored 150T of Curiosity before the first one arrives.
    const store = after(actions[0], 'store_later', 'store_fuel', {}, humilitySourceTag('shift_e5e5e5e'));
    (store as unknown as { payload: unknown }).payload = { egg: 'curiosity', amount: 150e12, timeSeconds: 0 };
    const staged = [actions[0], store, ...actions.slice(1)];
    const before = read(actions, 3)!;
    const current = read(staged, 4)!;
    expect(before.visit.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(450e12);
    expect(current.visit.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(300e12);
    expect(current.tankFree).toBe(before.tankFree);
    // The later visit does count on it.
    expect(read(staged)?.visit.visitId).toBe('shift_e5e5e5e');
  });
});

describe('the gems a visit has for ships', () => {
  it('are the bank on arrival plus what the visit earns', () => {
    const visit = firstVisit();
    expect(gemBudgetFor(visit, 86400) / (1.9e39 + 5e33 * 86400)).toBeCloseTo(1, 12);
    expect(gemBudgetFor(visit, 0)).toBe(1.9e39);
  });

  it('are the bank alone when the duration is unusable', () => {
    const visit = firstVisit();
    expect(gemBudgetFor(visit, -86400)).toBe(visit.bankValue);
    expect(gemBudgetFor(visit, Number.NaN)).toBe(visit.bankValue);
    // A fraction of a second still earns.
    expect(gemBudgetFor(visit, 0.5)).toBe(visit.bankValue + visit.earningsPerSecond * 0.5);
  });
});

describe('the gem budget put to the optimizer', () => {
  const answered = { gemBudget: 100, gemCost: 60, earned: 100 };

  it('is what the visit earns when nothing has been answered', () => {
    expect(gemBudgetToAsk(80)).toBe(80);
  });

  it("stays at the answer's budget while the earnings move a little", () => {
    expect(gemBudgetToAsk(101, answered)).toBe(100);
    expect(gemBudgetToAsk(99, { ...answered, gemCost: 100 })).toBe(100);
  });

  it('stays while the visit still earns what the answer costs', () => {
    expect(gemBudgetToAsk(60, answered)).toBe(100);
    expect(gemBudgetToAsk(59, answered)).toBe(59);
  });

  it('follows earnings that have grown enough to buy more', () => {
    expect(gemBudgetToAsk(103, answered)).toBe(103);
  });

  it('stays when staging the answer changes the earnings, and follows later changes from there', () => {
    for (const earned of [200, 50]) {
      const staged = { ...answered, earned };
      expect(gemBudgetToAsk(earned, staged)).toBe(100);
      expect(gemBudgetToAsk(earned * 1.1, staged)).toBe(earned * 1.1);
    }
  });
});

describe('the time field', () => {
  it('reads units, and a bare number as days', () => {
    expect(durationSeconds('3d')).toBe(3 * 86400);
    expect(durationSeconds('36h')).toBe(36 * 3600);
    expect(durationSeconds('2')).toBe(2 * 86400);
  });

  it.each(['', '0', 'soon', '-1d'])('rejects %j', input => {
    expect(durationSeconds(input)).toBeNaN();
  });
});
