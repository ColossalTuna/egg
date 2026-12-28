// The day structure of a problem with a sleep window, and the coefficients of the MILP rows that read it. See SPEC.md
// sections 10, 14 and 17.

import { DAY_SECONDS, type SleepWindow } from './types';

// One slot's horizon as the layout and the fit rows see it: `nights` waking windows, each closed by a sleep window,
// then a partial day of `tailSeconds`. Times are on the player's regular day, from the wake-up at or before the plan's
// start, or from the first wake-up after it when the plan starts in the night (SPEC.md section 17).
export interface DaySchedule {
  sleepSeconds: number;
  wakingSeconds: number;
  // The end of the plan, on the regular day.
  horizonSeconds: number;
  // The plan's own horizon, `SleepWindow.horizonSeconds`, which the verifier reads.
  planHorizonSeconds: number;
  // The busy block: the seconds of the first waking window that passed before the plan started, which no launch can
  // use. 0 when the plan starts at a wake-up or in the night.
  wakeOffsetSeconds: number;
  // What is left of the night the plan starts in. 0 when it starts in a waking window.
  firstNightSeconds: number;
  nights: number;
  // Waking windows the horizon touches, a partial last one included.
  windows: number;
  // Waking seconds of the partial last day; 0 for a horizon of whole days.
  tailSeconds: number;
}

// `wakingCapacity` and `nightsPerSlot` are the problem's `timeCapacityPerSlot` and `nightsPerSlot`, which the caller
// derives from the same horizon. When the three disagree, the schedule is no larger than any of them says.
export function daySchedule(sleep: SleepWindow, wakingCapacity: number, nightsPerSlot: number): DaySchedule {
  const wakingSeconds = DAY_SECONDS - sleep.sleepSeconds;
  const wake = sleep.wakeOffsetSeconds ?? 0;
  const firstNightSeconds = wake > wakingSeconds ? DAY_SECONDS - wake : 0;
  const offset = firstNightSeconds > 0 ? 0 : wake;
  const horizonSeconds =
    firstNightSeconds > 0 ? Math.max(0, sleep.horizonSeconds - firstNightSeconds) : sleep.horizonSeconds + offset;
  const nights = Math.max(0, Math.min(nightsPerSlot, Math.floor(horizonSeconds / DAY_SECONDS)));
  const tail = Math.min(
    wakingCapacity + offset - nights * wakingSeconds,
    horizonSeconds - nights * DAY_SECONDS,
    wakingSeconds
  );
  return {
    sleepSeconds: sleep.sleepSeconds,
    wakingSeconds,
    horizonSeconds,
    planHorizonSeconds: sleep.horizonSeconds,
    wakeOffsetSeconds: offset,
    firstNightSeconds,
    nights,
    windows: Math.ceil(horizonSeconds / DAY_SECONDS),
    tailSeconds: Math.max(0, tail),
  };
}

// The largest `q` a fit row is written for. A class that fits a window more often still gets a row, at this `q`: the
// row is valid for every `q`, and only weaker for a smaller one.
export const FIT_Q_CAP = 96;

// `(q + 1) * x` within this of a whole number counts as whole. `x` is a float quotient, and a launch exactly
// `W / (q + 1)` long must take the whole-number branch of `fitCoefficient`.
export const FIT_INTEGER_TOL = 1e-9;

// The `q` values the fit rows are written for, ascending: one per distinct `floor(W / seconds)` among daytime classes
// with a duration, capped at `FIT_Q_CAP`. A class too long for a waking window gives no row.
export function fitQs(
  classSeconds: readonly number[],
  classNights: readonly number[],
  wakingSeconds: number
): number[] {
  const qs = new Set<number>();
  for (let c = 0; c < classSeconds.length; c++) {
    if (classNights[c] !== 0 || !(classSeconds[c] > 0)) continue;
    const q = Math.min(Math.floor(wakingSeconds / classSeconds[c] + FIT_INTEGER_TOL), FIT_Q_CAP);
    if (q >= 1) qs.add(q);
  }
  return [...qs].sort((a, b) => a - b);
}

// A class's coefficient in fit row `q` (SPEC.md section 10). A daytime class gets Fekete and Schepers' dual feasible
// function of `x = seconds / W`, under which the launches flown inside any one waking window sum to at most 1. An
// overnight class gets the waking windows it flies straight through, which no daytime launch can use.
export function fitCoefficient(seconds: number, nights: number, wakingSeconds: number, q: number): number {
  if (nights > 0) return nights - 1;
  if (!(seconds > 0)) return 0;
  const x = seconds / wakingSeconds;
  const y = (q + 1) * x;
  return Math.abs(y - Math.round(y)) <= FIT_INTEGER_TOL ? x : Math.floor(y) / q;
}

// The latest moment at or before `t` at which the player is awake: `t` itself in a waking window, and in a night the
// bedtime before it. `t` is on the regular day, as are all times below unless they say otherwise.
export function lastWakingInstant(t: number, wakingSeconds: number): number {
  const day = Math.floor(t / DAY_SECONDS);
  return day * DAY_SECONDS + Math.min(t - day * DAY_SECONDS, wakingSeconds);
}

// The waking seconds in `[0, t]`.
export function wakingSecondsBefore(t: number, wakingSeconds: number): number {
  const day = Math.floor(t / DAY_SECONDS);
  return day * wakingSeconds + Math.min(t - day * DAY_SECONDS, wakingSeconds);
}

// The 2x window as the window rows read it under a sleep window (SPEC.md section 14). No launch goes up asleep, so what
// counts is the last waking instant at or before the close.
export interface WindowShape {
  // That instant.
  latest: number;
  // Nights that fall wholly before it.
  nights: number;
  // The plan's own waking seconds before it: the busy block of a wake offset is left out.
  waking: number;
  // How much of the waking window it falls in lies before it. On the first day this counts the busy block, which is
  // how the window's fit rows read it (SPEC.md section 17).
  partial: number;
}

// `eventWindowSeconds` counts from the plan's start, or from the first wake-up when the plan starts in the night.
// `wakeOffset` is where that instant falls on the regular day.
export function windowShape(eventWindowSeconds: number, wakingSeconds: number, wakeOffset = 0): WindowShape {
  const latest = lastWakingInstant(eventWindowSeconds + wakeOffset, wakingSeconds);
  const nights = Math.floor(latest / DAY_SECONDS);
  return {
    latest,
    nights,
    waking: wakingSecondsBefore(latest, wakingSeconds) - wakeOffset,
    partial: latest - nights * DAY_SECONDS,
  };
}

// The fewest waking seconds a block of `block` seconds can hold when it starts awake between `earliest` and `latest`:
// the least a doubled launch, which must go up inside the window, takes out of its slot (SPEC.md section 14). The
// waking seconds held are piecewise linear in the start, so the least is at an end or a breakpoint: `earliest`,
// `latest`, a wake-up, a bedtime, or a start that puts the block's end on a wake-up or a bedtime.
export function leastWakingIn(block: number, latest: number, wakingSeconds: number, earliest = 0): number {
  const D = DAY_SECONDS;
  const held = (t: number) => wakingSecondsBefore(t + block, wakingSeconds) - wakingSecondsBefore(t, wakingSeconds);
  const starts = [earliest, latest];
  for (let day = 0; day * D <= latest; day++) starts.push(day * D, day * D + wakingSeconds);
  for (let day = Math.max(0, Math.floor(block / D) - 1); day * D <= latest + block; day++) {
    starts.push(day * D - block, day * D + wakingSeconds - block);
  }
  let least = Infinity;
  for (const raw of starts) {
    // The slack keeps a start that float arithmetic puts a hair outside the window or past bedtime.
    if (!(raw >= earliest - WINDOW_TOL && raw <= latest + WINDOW_TOL)) continue;
    const t = Math.min(Math.max(raw, earliest), latest);
    if (t - Math.floor(t / D) * D > wakingSeconds + WINDOW_TOL) continue;
    least = Math.min(least, held(t));
  }
  return least;
}

// Slack on `leastWakingIn`'s starts, in seconds, and what `slotCharge` (`milp.ts`) rounds a doubled launch's charge
// down by so that float error never takes it past that least. The same as the verifier's tolerance.
export const WINDOW_TOL = 1e-6;
