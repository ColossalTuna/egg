// Instance generation for the arena: uniform draws over what a player can configure in the UI.
//
// Seeds are data, because recorded results name them. The draws, their order and the lists they pick from must not
// change, and a new field is drawn after all the others.

import { ei, fuelTankSizes, newShipsConfig, shipMaxLevel, spaceshipList, type ShipsConfig } from 'lib';
import { EFFORT_LEVELS, type EffortLevel } from 'lib/mission-optimizer/effort';
import { candidateTargets, mulberry32, pick, randInt } from '../oracle/generate';
import { DAY_SECONDS, assertSleepSeconds } from './sleep';

export interface ArenaInstance {
  label: string;
  seed: number;
  targets: string[];
  config: ShipsConfig;
  craftingLevel: number;
  previousCrafts: number;
  fuelCapacity: number;
  timeCapacityPerSlot: number;
  effort: EffortLevel;
  // Seconds of sleep a day; 0 without a sleep window.
  sleepSeconds: number;
  // Seconds of 2x capacity window left from the plan's start; 0 without one.
  eventWindowSeconds: number;
  // Seconds since the player last woke up, at the plan's start. Read only with sleep. Absent: the plan starts at
  // wake-up.
  wakeOffsetSeconds?: number;
  // Eggs a second the one fueling pad moves. Absent: fueling is instant.
  fuelingRate?: number;
}

const HOUR = 3600;

// The sleep windows a seed draws from, in hours.
const SLEEP_HOURS = [0, 4, 6, 8, 10, 12];

// Each `ARENA_*` override below is off when its variable is unset or empty. They are read on every call, so that a
// spec can set them.
const setting = (name: string): string | undefined => process.env[name] || undefined;

// `ARENA_SLEEP`: hours of sleep on every instance, or `draw` for the window each seed drew.
function sleepOverride(drawn: number): number {
  const raw = setting('ARENA_SLEEP');
  if (raw === undefined) return 0;
  if (raw === 'draw') return drawn;
  const hours = Number(raw);
  const seconds = hours * HOUR;
  if (!Number.isFinite(hours) || hours < 0 || hours >= 24) {
    throw new Error(`ARENA_SLEEP must be "draw" or a number of hours in [0, 24), got ${JSON.stringify(raw)}`);
  }
  assertSleepSeconds(seconds);
  return seconds;
}

// `ARENA_WAKE`: hours since the player woke, at the start of every plan.
function wakeOverride(): number {
  const raw = setting('ARENA_WAKE');
  if (raw === undefined) return 0;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < 0 || hours * HOUR >= DAY_SECONDS) {
    throw new Error(`ARENA_WAKE must be a number of hours in [0, 24), got ${JSON.stringify(raw)}`);
  }
  return hours * HOUR;
}

// Eggs a minute the game's fueling pad moves at each tank level, parallel to `fuelTankSizes`. The arena's own copy: a
// table shared with the planner would hide an error in it.
export const PAD_EGGS_PER_MINUTE = [3e8, 1.2e10, 1.8e11, 3e12, 4.5e12, 6e12, 7.5e12, 9e12];

// `ARENA_PAD`: `tank` for the pad of each instance's own tank, or a tank level 0 to 7 to put that tank and its pad on
// every instance.
function padOverride(drawnTank: number): { fuelCapacity: number; fuelingRate?: number } {
  const raw = setting('ARENA_PAD');
  if (raw === undefined) return { fuelCapacity: drawnTank };
  const level = raw === 'tank' ? fuelTankSizes.indexOf(drawnTank) : Number(raw);
  if (!Number.isInteger(level) || level < 0 || level >= PAD_EGGS_PER_MINUTE.length) {
    throw new Error(`ARENA_PAD must be "tank" or a tank level 0 to 7, got ${JSON.stringify(raw)}`);
  }
  return { fuelCapacity: fuelTankSizes[level], fuelingRate: PAD_EGGS_PER_MINUTE[level] / 60 };
}

// How long the 2x capacity window is, against the horizon.
export const EVENT_REGIMES = {
  none: () => 0,
  // A whole event, on a horizon usually far longer.
  inside: () => 48 * HOUR,
  // Shorter than nearly every mission, so doubled launches are `overhang` ones.
  sliver: () => HOUR,
  // Under the horizon, where the window still binds, and over it, where it binds on nothing.
  'straddle-under': (inst: { timeCapacityPerSlot: number }) =>
    Math.max(HOUR, Math.floor(inst.timeCapacityPerSlot * 0.75)),
  'straddle-over': (inst: { timeCapacityPerSlot: number }) => Math.ceil(inst.timeCapacityPerSlot * 1.25),
} satisfies Record<string, (inst: { timeCapacityPerSlot: number }) => number>;

export type EventRegime = keyof typeof EVENT_REGIMES;

export const EVENT_REGIME_NAMES = Object.keys(EVENT_REGIMES) as EventRegime[];

export function isEventRegime(x: unknown): x is EventRegime {
  return typeof x === 'string' && (EVENT_REGIME_NAMES as readonly string[]).includes(x);
}

// `ARENA_WINDOW`: a regime name for every instance, or `draw` for the regime each seed drew.
function windowOverride(drawn: EventRegime, horizon: number): number {
  const raw = setting('ARENA_WINDOW');
  if (raw === undefined) return 0;
  const regime = raw === 'draw' ? drawn : raw;
  if (!isEventRegime(regime)) {
    throw new Error(
      `ARENA_WINDOW must be "draw" or one of ${EVENT_REGIME_NAMES.join(', ')}, got ${JSON.stringify(raw)}`
    );
  }
  return EVENT_REGIMES[regime]({ timeCapacityPerSlot: horizon });
}

export function generateInstance(seed: number): ArenaInstance {
  const rng = mulberry32(seed * 7919 + 13);

  const pool = candidateTargets();
  const targetCount = randInt(rng, 1, 4);
  const targets: string[] = [];
  while (targets.length < targetCount) {
    const t = pick(rng, pool);
    if (!targets.includes(t)) targets.push(t);
  }

  const config = newShipsConfig();
  config.epicResearchFTLLevel = randInt(rng, 0, 60);
  config.epicResearchZerogLevel = randInt(rng, 0, 10);
  config.showNodata = false;
  // At least one FTL ship stays visible, because only those can target an artifact.
  let anyFtl = false;
  for (const s of spaceshipList) {
    config.shipLevels[s] = randInt(rng, 0, shipMaxLevel(s));
    config.shipVisibility[s] = rng() < 0.75;
    if (config.shipVisibility[s] && s >= ei.MissionInfo.Spaceship.MILLENIUM_CHICKEN) anyFtl = true;
  }
  if (!anyFtl) {
    config.shipVisibility[ei.MissionInfo.Spaceship.HENERPRISE] = true;
    config.shipLevels[ei.MissionInfo.Spaceship.HENERPRISE] = shipMaxLevel(ei.MissionInfo.Spaceship.HENERPRISE);
  }

  const craftingLevel = randInt(rng, 1, 30);
  const previousCrafts = pick(rng, [0, 10, 50, 100, 300]);
  const fuelCapacity = fuelTankSizes[randInt(rng, 2, fuelTankSizes.length - 1)];
  const timeCapacityPerSlot = randInt(rng, 1, 30) * 86400;
  const effort = pick(rng, [...EFFORT_LEVELS]);
  const drawnSleep = pick(rng, SLEEP_HOURS) * HOUR;
  const drawnRegime = pick(rng, EVENT_REGIME_NAMES);

  const wakeOffsetSeconds = wakeOverride();
  const pad = padOverride(fuelCapacity);
  return {
    label: `arena:${seed}`,
    seed,
    targets,
    config,
    craftingLevel,
    previousCrafts,
    fuelCapacity: pad.fuelCapacity,
    timeCapacityPerSlot,
    effort,
    sleepSeconds: sleepOverride(drawnSleep),
    eventWindowSeconds: windowOverride(drawnRegime, timeCapacityPerSlot),
    ...(wakeOffsetSeconds > 0 && { wakeOffsetSeconds }),
    ...(pad.fuelingRate !== undefined && { fuelingRate: pad.fuelingRate }),
  };
}

export function describeInstance(inst: ArenaInstance): string {
  return (
    `${inst.label}: ${inst.targets.length} target(s) [${inst.targets.join(', ')}], ` +
    `effort=${inst.effort}, ${(inst.timeCapacityPerSlot / 86400).toFixed(0)}d, ` +
    `fuel=${inst.fuelCapacity.toExponential(1)}, craft=${inst.craftingLevel}, prev=${inst.previousCrafts}` +
    (inst.sleepSeconds > 0 ? `, sleep=${+(inst.sleepSeconds / 3600).toFixed(2)}h` : '') +
    ((inst.wakeOffsetSeconds ?? 0) > 0 ? `, awake ${+(inst.wakeOffsetSeconds! / HOUR).toFixed(2)}h` : '') +
    (inst.eventWindowSeconds > 0 ? `, 2x for ${+(inst.eventWindowSeconds / HOUR).toFixed(2)}h` : '') +
    (inst.fuelingRate !== undefined ? `, pad ${inst.fuelingRate.toExponential(2)} eggs/s` : '')
  );
}
