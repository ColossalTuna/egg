import { ei } from 'lib';
import {
  createEmptyFuelAmounts,
  createSimAction,
  generateActionId,
  type Action,
  type ActionPayloadMap,
  type ActionType,
  type CalculationsSnapshot,
  type LaunchMissionsPayload,
  type VirtueEgg,
} from '@/types';
import { simulate } from 'lib/planners/engine/simulate';
import { applyAction, getActionDuration } from '@/engine/apply';
import { createBaseEngineState } from 'lib/planners/engine/adapter';
import { computeSnapshot } from 'lib/planners/engine/compute';
import type { EngineState, SimulationContext } from '@/engine/types';
import { formatNumber } from '@/lib/format';
import { TANK_CAPACITIES } from '@/stores/fuelTank';
import { fuelForLaunches, launchCost } from 'lib/planners/rockets/launches';
import {
  fuelShortfalls,
  humilityVisitInsertIndex,
  humilityVisitRuns,
  HumilityMissionsError,
  launchSchedule,
  resolveLaunches,
  type HumilityMissionsVisit,
  type ResolvedLaunch,
} from './humilityMissions';

/**
 * Marks the actions staged for a visit, so that restaging replaces them. Player saves store the tag: keep its format.
 */
export function humilitySourceTag(visitId: string): string {
  return `humility-plan:${visitId}`;
}

function totalFuel(amounts: Record<VirtueEgg, number>): number {
  return Object.values(amounts).reduce((sum, amount) => sum + amount, 0);
}

/** How far rounding may take a fuel total past the tank's capacity, relative to that capacity. */
const TANK_ROUNDING = 1e-12;

function validateTank(amounts: Record<VirtueEgg, number>, level: number): void {
  const capacity = TANK_CAPACITIES[level];
  const total = totalFuel(amounts);
  if (capacity === undefined || !Number.isFinite(total) || total > capacity + capacity * TANK_ROUNDING) {
    throw new HumilityMissionsError(
      `These missions would overflow the fuel tank: ${formatNumber(total)} eggs in a ${formatNumber(capacity ?? 0, 0)} tank.`
    );
  }
}

/** Tags of the visits after `visitId` in the plan. */
export function laterVisitTags(actions: readonly Action[], visitId: string): Set<string> {
  const ids = humilityVisitRuns(actions).map(run => run.visitId);
  const at = ids.indexOf(visitId);
  return new Set(at < 0 ? [] : ids.slice(at + 1).map(humilitySourceTag));
}

/** Fuel that `actions` store under `tags`. It is in the tank, but reserved for those visits' launches. */
export function fuelStoredFor(tags: ReadonlySet<string>, actions: readonly Action[]): Record<VirtueEgg, number> {
  const held = createEmptyFuelAmounts();
  for (const action of actions) {
    if (action.type === 'store_fuel' && action.sourceTag !== undefined && tags.has(action.sourceTag)) {
      held[action.payload.egg] += action.payload.amount;
    }
  }
  return held;
}

/** What the tank holds just before `actions[index]`, less the fuel stored for later visits. */
function tankBefore(
  actions: readonly Action[],
  index: number,
  laterTags: ReadonlySet<string>
): Record<VirtueEgg, number> {
  const tank = { ...actions[index - 1].endState.fuelTankAmounts };
  const held = fuelStoredFor(laterTags, actions.slice(0, index));
  for (const egg of Object.keys(held) as VirtueEgg[]) tank[egg] = Math.max(0, (tank[egg] ?? 0) - held[egg]);
  return tank;
}

/**
 * How much `egg` to store at `insertIndex` for the tank to hold `required` at `launchIndex`. The amounts between the
 * two come from the actions' payloads: where the tank was short, the snapshots hide part of what an action uses.
 */
function fuelToStore(
  actions: Action[],
  egg: VirtueEgg,
  required: number,
  insertIndex: number,
  launchIndex: number,
  laterTags: ReadonlySet<string>
): number {
  let needed = required;
  for (let i = launchIndex - 1; i >= insertIndex && needed > 0; i--) {
    const action = actions[i];
    const held = action.sourceTag !== undefined && laterTags.has(action.sourceTag);
    if (action.type === 'store_fuel' && action.payload.egg === egg && !held)
      needed = Math.max(0, needed - action.payload.amount);
    if (action.type === 'remove_fuel' && action.payload.egg === egg) needed += action.payload.amount;
    if (action.type === 'launch_missions') needed += action.payload.fuelConsumed[egg] ?? 0;
  }
  return Math.max(0, needed - tankBefore(actions, insertIndex, laterTags)[egg]);
}

/** Eggs the tank is short of. Humility is left out: the farm produces it right up to the launch. */
function eggsToStore(required: Record<VirtueEgg, number>, tank: Record<VirtueEgg, number>): VirtueEgg[] {
  return fuelShortfalls(required, tank)
    .map(({ egg }) => egg)
    .filter(egg => egg !== 'humility');
}

/**
 * Hands out the tank's free space. A claim gets as much of `wanted` as fits after every action from `from` up to but
 * not including `until`, given the claims before it.
 */
function tankSpace(actions: readonly Action[]) {
  const free = actions.map(
    ({ endState }) => (TANK_CAPACITIES[endState.tankLevel] ?? 0) - totalFuel(endState.fuelTankAmounts)
  );
  return function claim(from: number, until: number, wanted: number): number {
    let amount = wanted;
    for (let i = from; i < until; i++) amount = Math.min(amount, free[i]);
    if (!(amount > 0)) return 0;
    for (let i = from; i < until; i++) free[i] -= amount;
    return amount;
  };
}

function launchPayload(
  launches: ResolvedLaunch[],
  visit: HumilityMissionsVisit,
  context: SimulationContext
): { payload: LaunchMissionsPayload; cost: number } {
  const schedule = launchSchedule(launches, context.epicResearchLevels['afx_mission_time'] ?? 0);
  return {
    payload: {
      missions: launches.map(launch => ({ ...launch })),
      // The optimizer's layout of the same launches can be shorter than the greedy schedule.
      totalTimeSeconds: Math.min(schedule.totalSeconds, visit.makespanSeconds),
      totalMissions: schedule.totalMissions,
      fuelConsumed: fuelForLaunches(launches),
      savesInFlight: true,
    },
    cost: launchCost(launches),
  };
}

/**
 * Whether the plan could save for the launch on the earnings set instead. Gems come in at the equipped set's rate, and
 * the elr set can earn thousands of times less offline, so a launch the earnings set can afford may take weeks on it.
 */
function canSwapToEarningsSet(previous: CalculationsSnapshot): boolean {
  return previous.activeArtifactSet === 'elr' && previous.artifactSets.earnings !== null;
}

export interface LaunchDurations {
  seconds: number;
  /** Absent when the plan cannot swap to the earnings set there. */
  withEarningsSet?: number;
}

/** How long the visit's launch would take where staging inserts it, on each set. Null if the plan has no such visit. */
export function previewLaunchDurations(
  actions: readonly Action[],
  visit: HumilityMissionsVisit,
  context: SimulationContext
): LaunchDurations | null {
  const tag = humilitySourceTag(visit.visitId);
  const untagged = actions.filter(action => action.sourceTag !== tag);
  const launchIndex = humilityVisitInsertIndex(untagged, visit.visitId);
  if (launchIndex === null || launchIndex === 0) return null;
  const previous = untagged[launchIndex - 1].endState;
  const { payload, cost } = launchPayload(resolveLaunches(visit), visit, context);
  const launch = createSimAction('launch_missions', payload, cost);
  const durations: LaunchDurations = { seconds: getActionDuration(launch, previous, context) };
  if (canSwapToEarningsSet(previous)) {
    const swapped = applyAction(
      createBaseEngineState(previous),
      createSimAction('equip_artifact_set', { setName: 'earnings' })
    );
    durations.withEarningsSet = getActionDuration(
      launch,
      computeSnapshot(swapped, context, { skipEpochConversion: true }),
      context
    );
  }
  return durations;
}

export interface StageOptions {
  /** Equip the earnings set for the launch and the elr set after it, where the plan can swap. */
  equipEarningsSet?: boolean;
}

/**
 * Opening actions for a plan that starts on Humility but has to store `egg` first. The shift to Humility takes over the
 * visit's id, so exports and restaging still find the visit.
 */
function openOnFuelEgg(start: Action<'start_ascension'>, egg: VirtueEgg, visitId: string): Action[] {
  const initialFarmState = start.payload.initialFarmState;
  const fuelStart: Action<'start_ascension'> = {
    ...start,
    id: generateActionId(),
    payload: {
      ...start.payload,
      initialEgg: egg,
      ...(initialFarmState && {
        initialFarmState: { ...initialFarmState, eggType: ei.Egg[egg.toUpperCase() as keyof typeof ei.Egg] },
      }),
    },
  };
  const arrival = {
    ...createSimAction('shift', { fromEgg: egg, toEgg: 'humility', newShiftCount: 0 }),
    id: visitId,
    timestamp: Date.now(),
  };
  return [fuelStart, arrival];
}

/**
 * The plan with the visit's launches, fuel and waiting time staged, replacing what was staged for it before. `original`
 * is not changed. `initialEgg` is set when the plan now opens on another egg. Throws `HumilityMissionsError` if the
 * visit cannot be staged.
 */
export function stageHumilityVisit(
  original: Action[],
  visit: HumilityMissionsVisit,
  base: EngineState,
  context: SimulationContext,
  options: StageOptions = {}
): { actions: Action[]; initialEgg?: VirtueEgg } {
  const tag = humilitySourceTag(visit.visitId);
  let actions = simulate(
    original.filter(action => action.sourceTag !== tag),
    context,
    base
  );
  let launchIndex = humilityVisitInsertIndex(actions, visit.visitId);
  if (launchIndex === null) throw new HumilityMissionsError(`${visit.label} is no longer in this plan.`);
  let arrivalIndex = actions.findIndex(action => action.id === visit.visitId);
  const laterTags = laterVisitTags(actions, visit.visitId);
  const launches = resolveLaunches(visit);
  const required = fuelForLaunches(launches);
  // Checked before the schedule expands the launches one by one. Humility needs no tank space because the farm produces
  // it, and `isOverBudget` in lib/planners/stores/rockets.ts skips it too.
  validateTank({ ...required, humility: 0 }, actions[launchIndex - 1].endState.tankLevel);

  let initialEgg: VirtueEgg | undefined;
  if (arrivalIndex === 0 && actions[0].type === 'start_ascension') {
    initialEgg = eggsToStore(required, tankBefore(actions, launchIndex, laterTags))[0];
    if (initialEgg) {
      base = { ...base, currentEgg: initialEgg };
      actions = simulate([...openOnFuelEgg(actions[0], initialEgg, visit.visitId), ...actions.slice(1)], context, base);
      arrivalIndex = 1;
      launchIndex = humilityVisitInsertIndex(actions, visit.visitId)!;
    }
  }

  const timestamp = Date.now();
  function stagedAction<T extends ActionType>(type: T, payload: ActionPayloadMap[T], cost = 0): Action<T> {
    return { ...createSimAction(type, payload, cost), id: generateActionId(), timestamp, sourceTag: tag };
  }

  // Store each missing egg in the last earlier visit to it. A Humility launch in between keeps its own fuel in the tank
  // until it goes, so store only what fits all the way to this visit. The rest goes into a new visit below.
  const claim = tankSpace(actions);
  const storeAfter = new Map<number, Action>();
  for (const egg of eggsToStore(required, tankBefore(actions, launchIndex, laterTags))) {
    let eggIndex = arrivalIndex - 1;
    while (eggIndex >= 0 && actions[eggIndex].endState.currentEgg !== egg) eggIndex--;
    if (eggIndex < 0) continue;
    const wanted = fuelToStore(actions, egg, required[egg], eggIndex + 1, launchIndex, laterTags);
    const amount = claim(eggIndex, arrivalIndex, wanted);
    if (amount > 0) storeAfter.set(eggIndex, stagedAction('store_fuel', { egg, amount, timeSeconds: 0 }));
  }
  const withStores = actions.flatMap((step, index) => {
    const store = storeAfter.get(index);
    return store ? [step, store] : [step];
  });
  const filled = storeAfter.size > 0 ? simulate(withStores, context, base) : actions;
  arrivalIndex = filled.findIndex(step => step.id === visit.visitId);
  launchIndex = humilityVisitInsertIndex(filled, visit.visitId)!;
  const previous = filled[launchIndex - 1].endState;

  // Store the remaining fuel in new egg visits just before the arrival: shift, refill the habs, then store. The
  // simulation recalculates these payloads from the state after the shift.
  const newVisits: Action[] = [];
  for (const egg of eggsToStore(required, tankBefore(filled, launchIndex, laterTags))) {
    newVisits.push(
      stagedAction('shift', { fromEgg: previous.currentEgg, toEgg: egg, newShiftCount: 0 }),
      stagedAction('wait_for_full_habs', {
        habCapacity: previous.habCapacity,
        ihr: previous.offlineIHR,
        currentPopulation: 1,
        totalTimeSeconds: 0,
      }),
      stagedAction('store_fuel', {
        egg,
        amount: fuelToStore(filled, egg, required[egg], arrivalIndex, launchIndex, laterTags),
        timeSeconds: 0,
      })
    );
  }

  const { payload, cost } = launchPayload(launches, visit, context);
  const launch = stagedAction('launch_missions', payload, cost);
  const swap = options.equipEarningsSet && canSwapToEarningsSet(previous);
  const launchActions = swap
    ? [
        stagedAction('equip_artifact_set', { setName: 'earnings' }),
        launch,
        stagedAction('equip_artifact_set', { setName: 'elr' }),
      ]
    : [launch];

  const result = simulate(
    [
      ...filled.slice(0, arrivalIndex),
      ...newVisits,
      ...filled.slice(arrivalIndex, launchIndex),
      ...launchActions,
      ...filled.slice(launchIndex),
    ],
    context,
    base
  );
  for (const step of result) validateTank(step.endState.fuelTankAmounts, step.endState.tankLevel);

  // Wait out what is left of the makespan after the launch, whose own time includes any saving that outlasts the
  // flights. Less than a second is rounding.
  const launchedIndex = result.findIndex(step => step.id === launch.id);
  const remaining = visit.makespanSeconds - result[launchedIndex].totalTimeSeconds;
  if (remaining < 1) return { actions: result, initialEgg };
  // After a swap, the wait goes behind the action that puts the elr set back.
  const tailIndex = launchedIndex + (swap ? 2 : 1);
  const tail = simulate(
    [stagedAction('wait_for_time', { totalTimeSeconds: remaining }), ...result.slice(tailIndex)],
    context,
    result[tailIndex - 1].endState,
    tailIndex
  );
  return { actions: [...result.slice(0, tailIndex), ...tail], initialEgg };
}
