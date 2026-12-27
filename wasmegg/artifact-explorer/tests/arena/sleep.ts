// The arena's own sleep model. A day `D` is a waking window `W` followed by a sleep window `S`, and the plan starts `x`
// seconds after a wake-up. Sleep only forbids launching, and a plan that starts in the night may still launch at T+0.
// Imports nothing, so that a wrong rule in `lib/mission-optimizer` cannot be wrong here too. See ARENA.md, "Sleep".

export const DAY_SECONDS = 86400;

// Waking seconds in the `t` seconds after a wake-up.
function wakingSecondsBefore(t: number, waking: number): number {
  const days = Math.floor(t / DAY_SECONDS);
  return days * waking + Math.min(t - days * DAY_SECONDS, waking);
}

// What one slot offers: whole sleep windows, and the waking seconds around them.
export interface SleepCapacity {
  wakingSecondsPerSlot: number;
  nightsPerSlot: number;
}

// The slot covers `[wake, wake + horizon]` of the player's day. When the plan starts in the night, only a launch at T+0
// can use the time before the wake-up at `D` (`startVariants`), so the budget starts there. A trailing partial night
// is not counted.
export function sleepCapacity(horizon: number, sleep: number, wake = 0): SleepCapacity {
  const waking = DAY_SECONDS - sleep;
  const end = wake + (Number.isFinite(horizon) && horizon > 0 ? horizon : 0);
  const startsInNight = wake > waking;
  const from = startsInNight ? DAY_SECONDS : wake;
  const nights = Math.floor(end / DAY_SECONDS) - (startsInNight ? 1 : 0);
  return {
    wakingSecondsPerSlot: Math.max(0, wakingSecondsBefore(end, waking) - wakingSecondsBefore(from, waking)),
    nightsPerSlot: Math.max(0, nights),
  };
}

// The wake offset an instance is stated with: seconds since the player last woke up, at the plan's start. Always 0
// without sleep.
export function wakeOffsetOf(wake: number, sleep: number): number {
  if (!(sleep > 0) || !(wake > 0)) return 0;
  if (!Number.isFinite(wake) || wake >= DAY_SECONDS) {
    throw new Error(`wake offset must be in [0, ${DAY_SECONDS}) seconds, got ${wake}`);
  }
  return wake;
}

// The launches at T+0 of a plan that starts in the night (`wake > W`), one per option that lands inside the horizon,
// id suffixed `~start`; none for any other plan. Such a launch holds its slot for its whole charge `d`, which is
// `atStartSeconds`. From the budget it takes the waking seconds (`actualTime`) and whole nights (`nights`) between the
// first wake-up at `D` and the first waking instant at or after its landing, up to the end of the horizon.
export function startVariants<T extends SleepVariantSource & { atStartSeconds?: number }>(
  options: readonly T[],
  sleep: number,
  wake: number,
  horizon: number
): (T & { nights: number; atStartSeconds: number })[] {
  const waking = DAY_SECONDS - sleep;
  if (!(sleep > 0) || !(wake > waking)) return [];
  const end = wake + horizon;
  return options
    .filter(o => o.actualTime <= horizon)
    .map(o => {
      const landing = Math.max(DAY_SECONDS, wake + o.actualTime);
      const day = Math.floor(landing / DAY_SECONDS);
      const landsAwake = landing - day * DAY_SECONDS <= waking;
      const usable = Math.min(landsAwake ? landing : (day + 1) * DAY_SECONDS, end);
      return {
        ...o,
        id: `${o.id}~start`,
        actualTime: Math.max(0, wakingSecondsBefore(usable, waking) - wakingSecondsBefore(DAY_SECONDS, waking)),
        nights: Math.max(0, Math.floor(usable / DAY_SECONDS) - 1),
        atStartSeconds: o.actualTime,
      };
    });
}

export function assertSleepSeconds(sleep: number): void {
  if (!Number.isFinite(sleep) || sleep < 0 || sleep >= DAY_SECONDS) {
    throw new Error(`sleep window must be in [0, ${DAY_SECONDS}) seconds, got ${sleep}`);
  }
}

// The fields a variant is built from.
export interface SleepVariantSource {
  id: string;
  // `max(rawTime, launch period)`: the effort level's floor is applied before splitting.
  actualTime: number;
  nights?: number;
}

// Splits every option into the ways it can sit against the sleep windows. With charge `d`:
// - a daytime variant when `d <= W`: `d` waking seconds, 0 nights;
// - an overnight variant for each `m` from `max(1, ceil((d - W) / D))` to `floor(d / D) + 1`, id suffixed `~night<m>`:
//   `max(d - m*S, (m - 1)*W)` waking seconds, `m` nights.
// A zero-second overnight variant is ordinary (a short ship launched at bedtime) and still costs its night.
// Without sleep it returns `options` itself.
export function sleepVariants<T extends SleepVariantSource>(options: readonly T[], sleep: number): readonly T[] {
  assertSleepSeconds(sleep);
  if (sleep === 0) return options;
  const waking = DAY_SECONDS - sleep;
  const out: T[] = [];
  for (const o of options) {
    const d = o.actualTime;
    if (d <= waking) out.push({ ...o, nights: 0 });
    const lo = Math.max(1, Math.ceil((d - waking) / DAY_SECONDS));
    const hi = Math.floor(d / DAY_SECONDS) + 1;
    for (let m = lo; m <= hi; m++) {
      out.push({
        ...o,
        id: `${o.id}~night${m}`,
        actualTime: Math.max(d - m * sleep, (m - 1) * waking),
        nights: m,
      });
    }
  }
  return out;
}
