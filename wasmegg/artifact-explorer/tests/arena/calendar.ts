// The arena's calendar verifier, which is C1 for any plan that comes with a calendar. It checks when each slot's
// launches go up against the sleep window, the 2x window, the fueling pad and the plan's allocation. Imports nothing,
// so that a wrong rule in `lib/mission-optimizer` cannot be wrong here too. See ARENA.md, "Feasibility".

const DAY_SECONDS = 86400;

// Slack on every time comparison, in seconds. Far below any launch a player could act on, and far above the float drift
// of summing a few hundred durations over a few million seconds.
const TIME_TOL = 1e-6;

// What the verifier reads off the harness's own menu.
export interface CalendarMenuEntry {
  id: string;
  actualTime: number;
  nights?: number;
  variant?: string;
  // Set on a launch at T+0 in the night the plan starts in (`startVariants`): the seconds it holds its slot.
  atStartSeconds?: number;
  // Eggs the pad has to move into the ship, all types together.
  actualFuel?: number;
}

// The day the harness stated the instance with. Without a sleep window `sleepSeconds` is 0 and the horizon is the slot.
export interface CalendarDay {
  sleepSeconds: number;
  horizonSeconds: number;
  slots: number;
  // Absent or 0: no 2x window.
  eventWindowSeconds?: number;
  // Seconds since the player woke up, at the plan's start. Absent or 0: the plan starts at wake-up.
  wakeOffsetSeconds?: number;
  // Eggs a second the one fueling pad moves. Absent: fueling is instant.
  fuelingRate?: number;
}

// The pad's rule (ARENA.md, "The fueling pad"). In launch order over all the slots, a launch goes up no sooner than its
// own fueling after the launch before it, or after t = 0 for the first. Launches at one instant are read longest
// fueling first, the only order the pad could have served them in, if any.
//
// Returns the faults, and in `upFor` the start chain as `slot/launch` keys: the launches from t = 0 that the pad served
// back to back, which the player stays up for. Without a rate every fueling is instant, so the chain is the launches at
// t = 0.
function padRule(
  calendar: readonly unknown[],
  menu: readonly CalendarMenuEntry[],
  rate: number | undefined
): { faults: string[]; upFor: Set<string> } {
  const timed: { k: number; i: number; at: number; fuelingSeconds: number }[] = [];
  calendar.forEach((slot: unknown, k: number) => {
    if (!Array.isArray(slot)) return;
    slot.forEach((launch: { option?: unknown; launchAt?: unknown }, i: number) => {
      const index = launch?.option;
      const at = launch?.launchAt;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= menu.length) return;
      if (typeof at !== 'number' || !Number.isFinite(at)) return;
      const eggs = menu[index].actualFuel ?? 0;
      timed.push({ k, i, at, fuelingSeconds: rate !== undefined && rate > 0 ? eggs / rate : 0 });
    });
  });
  timed.sort((a, b) => a.at - b.at || b.fuelingSeconds - a.fuelingSeconds || a.k - b.k || a.i - b.i);
  const faults: string[] = [];
  const upFor = new Set<string>();
  let last = 0;
  // When the chain's latest launch goes up: the fuelings summed from t = 0.
  let chained = 0;
  let unbroken = true;
  for (const t of timed) {
    if (rate !== undefined && t.at < last + t.fuelingSeconds - TIME_TOL) {
      faults.push(
        `slot ${t.k} launch ${t.i} at ${t.at}s goes up before the fueling pad could fuel it: ${t.fuelingSeconds}s after the ` +
          `launch before it at ${last}s`
      );
    }
    chained += t.fuelingSeconds;
    unbroken = unbroken && Math.abs(t.at - chained) <= TIME_TOL;
    if (unbroken) upFor.add(`${t.k}/${t.i}`);
    last = t.at;
  }
  return { faults, upFor };
}

// Every way the calendar breaks the rules or misstates the plan; empty when it verifies. The rules are in ARENA.md,
// "Feasibility". Every duration, night and variant comes from the menu, never from the candidate's entry.
export function calendarFaults(
  calendar: unknown,
  menu: readonly CalendarMenuEntry[],
  allocation: readonly number[],
  day: CalendarDay
): string[] {
  const faults: string[] = [];
  if (!Array.isArray(calendar)) return ['calendar is not an array'];
  if (calendar.length !== day.slots) return [`calendar has ${calendar.length} slot(s), the problem has ${day.slots}`];
  const waking = DAY_SECONDS - day.sleepSeconds;
  const awakeFor = day.wakeOffsetSeconds ?? 0;
  const flown = new Array<number>(menu.length).fill(0);
  const window = day.eventWindowSeconds ?? 0;
  const ids = new Set(menu.map(entry => entry.id));
  const pad = padRule(calendar, menu, day.fuelingRate);
  faults.push(...pad.faults);
  calendar.forEach((slot: unknown, k: number) => {
    if (!Array.isArray(slot)) {
      faults.push(`slot ${k} is not an array`);
      return;
    }
    let free = 0;
    // The last launch inside the window, which is the one that could have flown as the slot's overhang.
    let lastInside = -1;
    slot.forEach((launch: { launchAt?: unknown }, i: number) => {
      if (window > 0 && typeof launch?.launchAt === 'number' && launch.launchAt <= window + TIME_TOL) lastInside = i;
    });
    slot.forEach((launch: { option?: unknown; optionId?: unknown; launchAt?: unknown }, i: number) => {
      const where = `slot ${k} launch ${i}`;
      const index = launch?.option;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= menu.length) {
        faults.push(`${where} names option ${String(index)}, not on the menu`);
        return;
      }
      const entry = menu[index];
      if (launch.optionId !== entry.id) {
        faults.push(`${where} names option ${index} as ${String(launch.optionId)}, but its id is ${entry.id}`);
        return;
      }
      const at = launch.launchAt;
      if (typeof at !== 'number' || !Number.isFinite(at)) {
        faults.push(`${where} has launch time ${String(at)}`);
        return;
      }
      flown[index]++;
      if (at < free - TIME_TOL) {
        faults.push(`${where} (${entry.id}) at ${at}s starts before the slot is free at ${free}s`);
      }
      // On the player's own day, which started `awakeFor` before the plan did. A launch of the start chain (`padRule`)
      // may go up in the night. A T+0 launch may go up only there, in a plan that starts in the night.
      const sinceWake = awakeFor + at;
      const dayIndex = Math.floor((sinceWake + TIME_TOL) / DAY_SECONDS);
      const timeOfDay = sinceWake - dayIndex * DAY_SECONDS;
      const upFor = pad.upFor.has(`${k}/${i}`);
      const upToLaunch = awakeFor > waking && upFor;
      if (entry.atStartSeconds !== undefined && !upToLaunch) {
        faults.push(`${where} (${entry.id}) at ${at}s is a T+0 launch, flown elsewhere`);
      }
      if (timeOfDay > waking + TIME_TOL && !upFor) {
        faults.push(
          `${where} (${entry.id}) at ${at}s launches ${timeOfDay}s into day ${dayIndex}, asleep after ${waking}s`
        );
      }
      const doubled = entry.variant === 'event' || entry.variant === 'overhang';
      if (doubled && !(window > 0)) faults.push(`${where} (${entry.id}) flies doubled with no 2x window`);
      else if (doubled && at > window + TIME_TOL) {
        faults.push(`${where} (${entry.id}) at ${at}s flies doubled, past the 2x window at ${window}s`);
      } else if (!doubled && window > 0 && at < window - TIME_TOL) {
        const copy = `${entry.id}::${i === lastInside ? 'overhang' : 'event'}`;
        if (ids.has(copy))
          faults.push(`${where} (${entry.id}) at ${at}s flies 1x inside the 2x window, as ${copy} could`);
      }
      free = Math.max(free, at) + (entry.atStartSeconds ?? entry.actualTime + (entry.nights ?? 0) * day.sleepSeconds);
    });
    if (free > day.horizonSeconds + TIME_TOL) {
      faults.push(`slot ${k} is busy until ${free}s, past the ${day.horizonSeconds}s horizon`);
    }
  });
  for (let i = 0; i < menu.length; i++) {
    const allocated = allocation[i] ?? 0;
    if (flown[i] !== allocated)
      faults.push(`option ${i} (${menu[i].id}) is allocated ${allocated} but flown ${flown[i]} time(s)`);
  }
  return faults;
}
