// Message shapes shared by the optimizer worker and its main-thread client. Structured clone drops prototypes, and
// `ship` is a `MissionType` whose API is all getters and methods, so it is sent as its two ids and rebuilt on arrival.
// Everything else in the messages is plain data.

import { ei, MissionType } from '../index';
import type { OptimizeArgs } from './optimizer-core';
import type { LaunchOption, LaunchSolution, OptimizerSolution } from './types';

export interface WireShip {
  shipType: ei.MissionInfo.Spaceship;
  durationType: ei.MissionInfo.DurationType;
}

export type WireLaunchOption = Omit<LaunchOption, 'ship'> & { ship: WireShip };
export type WireLaunchSolution = Omit<LaunchSolution, 'ship'> & { ship: WireShip };
export type WireSolution = Omit<OptimizerSolution, 'choiceHistory'> & { choiceHistory: WireLaunchSolution[] };

export type WireOptimizeArgs = Omit<OptimizeArgs, 'options'> & { options: WireLaunchOption[] };

export interface OptimizerRequest {
  id: number;
  args: WireOptimizeArgs;
}

export type OptimizerResponse =
  | { id: number; ok: true; solutions: WireSolution[] }
  | { id: number; ok: false; error: string };

const toWireShip = (ship: MissionType): WireShip => ({
  shipType: ship.shipType,
  durationType: ship.durationType,
});

const fromWireShip = (ship: WireShip): MissionType => new MissionType(ship.shipType, ship.durationType);

export function optionsToWire(options: LaunchOption[]): WireLaunchOption[] {
  return options.map(o => ({ ...o, ship: toWireShip(o.ship) }));
}

export function optionsFromWire(options: WireLaunchOption[]): LaunchOption[] {
  return options.map(o => ({ ...o, ship: fromWireShip(o.ship) }));
}

export function solutionsToWire(solutions: OptimizerSolution[]): WireSolution[] {
  return solutions.map(s => ({
    ...s,
    choiceHistory: s.choiceHistory.map(c => ({ ...c, ship: toWireShip(c.ship) })),
  }));
}

export function solutionsFromWire(solutions: WireSolution[]): OptimizerSolution[] {
  return solutions.map(s => ({
    ...s,
    choiceHistory: s.choiceHistory.map(c => ({ ...c, ship: fromWireShip(c.ship) })),
  }));
}
