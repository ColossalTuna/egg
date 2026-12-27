// The sleep model: a day is a waking window followed by a sleep window, and sleep forbids launching and nothing else.
// The plan starts `wakeOffset` seconds after a wake-up. See `solver/SPEC.md` sections 9, 10 and 17.
//
// Do not share this with the arena, which checks plans against its own copy (`tests/arena/sleep.ts`);
// `tests/unit/sleep.spec.ts` compares the two. The worker bundle imports this file, so it must not import the loot
// dataset.

import { DAY_SECONDS } from './solver/types';

// The longest sleep window the app plans around. The solver takes anything under a day, but a longer sleep than this
// leaves little waking time to launch in.
export const MAX_SLEEP_SECONDS = 16 * 3600;

// A sleep window the solver can use: 0 when `value` is absent, non-finite or not positive, and capped at
// `MAX_SLEEP_SECONDS`.
export function sleepSecondsOf(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(value, MAX_SLEEP_SECONDS);
}

// The seconds since the player last woke, at the plan's start, for a player who sleeps `sleep` seconds a day. 0 when
// `value` is absent, non-finite, not positive or a day or more, and when there is no sleep window.
export function wakeOffsetSecondsOf(value: number | undefined, sleep: number): number {
  if (!(sleep > 0) || value === undefined || !Number.isFinite(value) || value <= 0 || value >= DAY_SECONDS) return 0;
  return value;
}

// What is left of the night the plan starts in, or 0 when it starts in a waking window.
export function firstNightSecondsOf(sleep: number, wakeOffset: number): number {
  return sleep > 0 && wakeOffset > DAY_SECONDS - sleep && wakeOffset < DAY_SECONDS ? DAY_SECONDS - wakeOffset : 0;
}

export interface SleepCapacity {
  wakingSecondsPerSlot: number;
  nightsPerSlot: number;
}

// What `horizon` seconds offer one slot: the whole nights that end inside it, and the waking seconds around them. When
// the plan starts in the night, both are counted from the first wake-up. Only a launch at T+0 can use the time before
// it (`startVariants`).
export function sleepCapacity(horizon: number, sleep: number, wakeOffset = 0): SleepCapacity {
  const waking = DAY_SECONDS - sleep;
  const firstNight = firstNightSecondsOf(sleep, wakeOffset);
  // The part of the first waking window already spent when the plan starts.
  const busy = firstNight > 0 ? 0 : wakeOffset;
  const end = Math.max(0, (Number.isFinite(horizon) && horizon > 0 ? horizon : 0) - firstNight) + busy;
  const days = Math.floor(end / DAY_SECONDS);
  return {
    wakingSecondsPerSlot: days * waking + Math.min(end - days * DAY_SECONDS, waking) - busy,
    nightsPerSlot: days,
  };
}

// The fields a variant is built from. `sleepVariants` copies every other field through.
export interface SleepVariantSource {
  id: string;
  // `max(rawTime, launch period)`, so the effort floor applies to every variant.
  actualTime: number;
  nights?: number;
}

// Each option once per way it can sit against the sleep windows, `actualTime` then counting waking seconds only:
// - a daytime variant with no night, when its charge `d` fits the waking window;
// - an overnight variant, id suffixed `~night<m>`, for each number of nights `m` it can span. It takes
//   `d - m * sleep` waking seconds, or the `m - 1` whole waking windows between its nights when that is more. A short
//   ship launched at bedtime takes 0 and still costs its night.
// With no sleep, returns `options` itself. Splitting against a zero-length night would give every option a spurious
// overnight twin.
export function sleepVariants<T extends SleepVariantSource>(options: readonly T[], sleep: number): readonly T[] {
  if (!(sleep > 0)) return options;
  const waking = DAY_SECONDS - sleep;
  const variants: T[] = [];
  for (const option of options) {
    const d = option.actualTime;
    if (d <= waking) variants.push({ ...option, nights: 0 });
    const fewest = Math.max(1, Math.ceil((d - waking) / DAY_SECONDS));
    const most = Math.floor(d / DAY_SECONDS) + 1;
    for (let m = fewest; m <= most; m++) {
      variants.push({
        ...option,
        id: `${option.id}~night${m}`,
        actualTime: Math.max(d - m * sleep, (m - 1) * waking),
        nights: m,
      });
    }
  }
  return variants;
}

export interface StartVariantSource extends SleepVariantSource {
  atStartSeconds?: number;
}

// When the plan starts in the night, each option once more as a launch at T+0, when the player is up only to launch.
// Empty otherwise. Such a launch holds its slot until it lands, `atStartSeconds` after T+0, which must be inside the
// horizon. `actualTime` and `nights` are what it takes of the slot's budget after the first wake-up: the waking seconds
// and whole nights before the first waking instant at or after its landing. Its start is fixed, so there is one such
// charge, and one variant per option (`solver/SPEC.md` section 17). The id gets a `~start` suffix.
export function startVariants<T extends StartVariantSource>(
  options: readonly T[],
  sleep: number,
  wakeOffset: number,
  horizon: number
): (T & { nights: number; atStartSeconds: number })[] {
  const firstNight = firstNightSecondsOf(sleep, wakeOffset);
  if (!(firstNight > 0)) return [];
  // From here on, times count from the first wake-up.
  const waking = DAY_SECONDS - sleep;
  const horizonEnd = Math.max(0, horizon - firstNight);
  const wakingBefore = (t: number) => {
    const day = Math.floor(t / DAY_SECONDS);
    return day * waking + Math.min(t - day * DAY_SECONDS, waking);
  };
  return options.flatMap(option => {
    const d = option.actualTime;
    if (!(d <= horizon)) return [];
    const landing = Math.max(0, d - firstNight);
    const day = Math.floor(landing / DAY_SECONDS);
    const free = landing - day * DAY_SECONDS <= waking ? landing : (day + 1) * DAY_SECONDS;
    const until = Math.min(free, horizonEnd);
    return [
      {
        ...option,
        id: `${option.id}~start`,
        actualTime: wakingBefore(until),
        nights: Math.floor(until / DAY_SECONDS),
        atStartSeconds: d,
      },
    ];
  });
}
