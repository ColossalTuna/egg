// The calendar verifier: checks a plan's launch times against the sleep rule, the 2x window and the fueling pad. It
// reads only the times and the menu, never how the layout chose them, so a layout bug cannot pass its own check. The
// arena keeps a separate copy of these rules (`tests/arena/calendar.ts`). See SPEC.md sections 10, 12, 16 and 18.

import type { LaunchOption } from '../types';
import { DAY_SECONDS, type SleepWindow } from './types';

// Slack on every comparison, in seconds. Launch times are sums of a few hundred durations over up to a few million
// seconds, and drift by well under a microsecond.
export const VERIFY_TOL_SECONDS = 1e-6;

export interface TimedLaunch {
  launchAt: number;
  wakingSeconds: number;
  nights: number;
  doubled?: boolean;
  // Set on a T+0 variant (SPEC.md section 17): how long it holds its slot from its launch, in place of the usual block.
  atStartSeconds?: number;
  // For a 1x launch, whether the menu holds the same flight as an `event` and as an `overhang` copy
  // (`doubledCopiesOnMenu`). Absent: false, which leaves a 1x launch unchecked against the window.
  eventCopy?: boolean;
  overhangCopy?: boolean;
  // Whether the launch is in the plan's start chain (`startChain`). Absent: it is when it goes up at T+0, which is what
  // the chain comes to without the pad.
  startChain?: boolean;
}

// Per `normal` option, whether the menu also holds the same flight at 2x as an `event` and as an `overhang` option: the
// same seconds, nights and fuel (in total and per egg), and exactly twice every drop. It compares the numbers, since a
// menu may use any ids. False for a doubled option.
export function doubledCopiesOnMenu(options: readonly LaunchOption[]): { event: boolean; overhang: boolean }[] {
  const entries = (m: ReadonlyMap<unknown, number>, f: number) =>
    [...m]
      .filter(([, q]) => q !== 0)
      .map(([k, q]) => `${String(k)}=${q * f}`)
      .sort()
      .join(',');
  const keyOf = (o: LaunchOption, f: number) =>
    [
      o.actualTime,
      o.nights ?? 0,
      o.actualFuel,
      o.atStartSeconds ?? '',
      entries(o.fuelByEgg, 1),
      entries(o.yieldVector, f),
      entries(o.legendaryYieldVector, f),
    ].join('|');
  const onMenu = { event: new Set<string>(), overhang: new Set<string>() };
  for (const o of options) {
    if (o.variant === 'event' || o.variant === 'overhang') onMenu[o.variant].add(keyOf(o, 1));
  }
  return options.map(o => {
    if ((o.variant ?? 'normal') !== 'normal') return { event: false, overhang: false };
    const key = keyOf(o, 2);
    return { event: onMenu.event.has(key), overhang: onMenu.overhang.has(key) };
  });
}

// The first rule the slot breaks, or null. A problem without a sleep window is checked with `sleepSeconds` 0 and its
// slot as the horizon. The rules, every time being the plan's own, from t = 0:
//   - A launch goes up no sooner than t = 0 and the end of the block before it. The last block ends by the horizon.
//   - A launch goes up while the player is awake, or in the start chain (`startChain`), which they stay up for.
//   - A T+0 variant goes up only in the start chain, in the night the plan starts in.
//   - A launch is doubled if and only if it goes up inside the 2x window (SPEC.md section 16). A 1x launch there breaks
//     the rule only when the menu holds its doubled copy: `overhang` for the slot's last launch inside, `event` for the
//     ones before it.
// The pad's own rule spans every slot, and `padFault` checks it.
export function slotFault(launches: readonly TimedLaunch[], sleep: SleepWindow, eventWindowSeconds = 0): string | null {
  const waking = DAY_SECONDS - sleep.sleepSeconds;
  const offset = sleep.wakeOffsetSeconds ?? 0;
  const startsInNight = offset > waking;
  // The last launch that may be doubled, which is the one that could be the overhang.
  let lastInside = -1;
  launches.forEach((l, i) => {
    if (l.launchAt <= eventWindowSeconds + VERIFY_TOL_SECONDS) lastInside = i;
  });
  let free = 0;
  for (let i = 0; i < launches.length; i++) {
    const { launchAt, wakingSeconds, nights, doubled, atStartSeconds, eventCopy, overhangCopy } = launches[i];
    if (!Number.isFinite(launchAt) || !(wakingSeconds >= 0) || !Number.isInteger(nights) || nights < 0) {
      return `launch ${i} is malformed (at ${launchAt}, ${wakingSeconds}s waking, ${nights} night(s))`;
    }
    if (launchAt < free - VERIFY_TOL_SECONDS) {
      return i === 0
        ? `launch 0 at ${launchAt}s is before the plan starts`
        : `launch ${i} at ${launchAt}s overlaps the previous block, which ends at ${free}s`;
    }
    const chained = launches[i].startChain ?? Math.abs(launchAt) <= VERIFY_TOL_SECONDS;
    // The time of day is read on the player's regular day, `offset` ahead of the plan's clock. The slack makes a time a
    // hair before a wake-up count as that wake-up, not as the end of the night before it.
    const sinceWake = launchAt + offset;
    const day = Math.floor((sinceWake + VERIFY_TOL_SECONDS) / DAY_SECONDS);
    const timeOfDay = sinceWake - day * DAY_SECONDS;
    if (timeOfDay > waking + VERIFY_TOL_SECONDS && !chained) {
      return `launch ${i} at ${launchAt}s is ${timeOfDay}s into day ${day}, after bedtime at ${waking}s`;
    }
    if (atStartSeconds !== undefined && !(startsInNight && chained)) {
      return `launch ${i} at ${launchAt}s is a T+0 launch, flown ${startsInNight ? 'later' : 'with no night at the start'}`;
    }
    if (doubled) {
      if (!(eventWindowSeconds > 0)) return `launch ${i} at ${launchAt}s is doubled with no 2x window`;
      if (launchAt > eventWindowSeconds + VERIFY_TOL_SECONDS) {
        return `launch ${i} at ${launchAt}s is doubled, but the 2x window closes at ${eventWindowSeconds}s`;
      }
    } else if (
      // The slack is on this side of the close here and past it above, so a launch at the close may fly either way.
      eventWindowSeconds > 0 &&
      launchAt < eventWindowSeconds - VERIFY_TOL_SECONDS &&
      (i === lastInside ? overhangCopy : eventCopy)
    ) {
      return `launch ${i} at ${launchAt}s is flown at 1x inside the 2x window, which closes at ${eventWindowSeconds}s`;
    }
    free = launchAt + (atStartSeconds ?? wakingSeconds + nights * sleep.sleepSeconds);
  }
  if (free > sleep.horizonSeconds + VERIFY_TOL_SECONDS) {
    return `the last block ends at ${free}s, past the ${sleep.horizonSeconds}s horizon`;
  }
  return null;
}

// One launch as the fueling pad sees it.
export interface PadLaunch {
  launchAt: number;
  padSeconds: number; // `padSecondsOf`
}

// Every launch of the plan in the order the pad serves them, which is launch order. Launches at one instant are taken
// longest fueling first: all but the first at that instant must fuel in no time, so no other order can work if this one
// does not.
function padOrder(slots: readonly (readonly PadLaunch[])[]): { k: number; i: number; launch: PadLaunch }[] {
  return slots
    .flatMap((launches, k) => launches.map((launch, i) => ({ k, i, launch })))
    .sort(
      (a, b) =>
        a.launch.launchAt - b.launch.launchAt || b.launch.padSeconds - a.launch.padSeconds || a.k - b.k || a.i - b.i
    );
}

// Per slot, per launch, whether it is in the plan's start chain: the launches that go up back to back on the pad from
// t = 0, the pad never idle, so that each goes up at the sum of the fueling times so far. The player stays up for
// exactly those (SPEC.md section 18). Without the pad they are the launches at t = 0.
export function startChain(slots: readonly (readonly PadLaunch[])[]): boolean[][] {
  const out = slots.map(launches => launches.map(() => false));
  let chained = 0;
  for (const { k, i, launch } of padOrder(slots)) {
    chained += launch.padSeconds;
    if (Math.abs(launch.launchAt - chained) > VERIFY_TOL_SECONDS) break;
    out[k][i] = true;
  }
  return out;
}

// The first launch the fueling pad could not have fueled in time, or null. One pad serves every slot, one ship at a
// time, starting each ship when the one before it goes up. So in launch order each launch goes up at least its own
// fueling time after the launch before it, or after t = 0 for the first (SPEC.md section 18).
export function padFault(slots: readonly (readonly PadLaunch[])[]): string | null {
  let previous = 0;
  for (const { k, i, launch } of padOrder(slots)) {
    const { launchAt, padSeconds } = launch;
    if (!Number.isFinite(launchAt) || !(padSeconds >= 0) || !Number.isFinite(padSeconds)) {
      return `slot ${k} launch ${i} is malformed for the pad (at ${launchAt}, ${padSeconds}s fueling)`;
    }
    if (launchAt < previous + padSeconds - VERIFY_TOL_SECONDS) {
      return (
        `slot ${k} launch ${i} at ${launchAt}s needs ${padSeconds}s on the fueling pad, ` +
        `which is not free until the launch before it at ${previous}s`
      );
    }
    previous = launchAt;
  }
  return null;
}
