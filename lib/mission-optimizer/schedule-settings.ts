// The player's schedule settings: when they sleep, and how much of a 2x mission capacity event is left. Both apps edit
// them through `ui/components/mission-optimizer/OptimizerScheduleSettings.vue`, and every rule about what a stored or
// typed value means is here. The bounds come from `sleep.ts` and `capacity.ts`.
//
// Stores import this file, so it must not import the loot dataset.

import { formatDuration, parseDurationDays } from '../time';
import { MAX_DOUBLE_CAPACITY_SECONDS } from './capacity';
import { MAX_SLEEP_SECONDS } from './sleep';

const HOUR = 3600;
const DAY_HOURS = 24;

// Hours of sleep a day.
export const MAX_SLEEP_HOURS = MAX_SLEEP_SECONDS / HOUR;
// The control's step. Sleep that is on is held to at least this, because the solver reads 0 as no sleep.
export const MIN_SLEEP_HOURS = 0.5;
// What switching sleep on starts from when no hours are kept.
export const DEFAULT_SLEEP_HOURS = 8;

// The most "since you woke" the control accepts: one step short of a day, because the solver reads a whole day as no
// offset. Past `24 - sleepHours` the player is up in the night only to launch (`solver/SPEC.md` section 17).
export const MAX_HOURS_SINCE_WAKE = 23.5;

function clampHours(hours: unknown, max: number): number {
  if (typeof hours !== 'number' || !Number.isFinite(hours)) return 0;
  return Math.min(max, Math.max(0, hours));
}

// A typed or stored "since you woke" the control accepts; 0 for anything that is not a number.
export function clampHoursSinceWake(hours: unknown): number {
  return clampHours(hours, MAX_HOURS_SINCE_WAKE);
}

// Typed or stored sleep hours the control offers; 0 for anything that is not a number.
export function clampSleepHours(hours: unknown): number {
  return clampHours(hours, MAX_SLEEP_HOURS);
}

// A whole event's "time left".
export const DEFAULT_DOUBLE_CAPACITY_REMAINING = formatDuration(MAX_DOUBLE_CAPACITY_SECONDS, true, { max: 'h' });

export interface ScheduleSettings {
  // Off, the plan runs around the clock and `sleepHours` is kept for when sleep is switched back on.
  sleepEnabled: boolean;
  // Hours a day the player sleeps and cannot launch; ships still fly and land. At least `MIN_SLEEP_HOURS` while
  // `sleepEnabled`.
  sleepHours: number;
  // Hours since the player last woke, at the plan's start; 0 is just woken up. Ignored with sleep off.
  hoursSinceWake: number;
  // Whether a 2x mission capacity event is running, and how much of it is left, as typed (e.g. '48h', '3h30m'). The time
  // left does not count down between visits.
  doubleCapacityEnabled: boolean;
  doubleCapacityRemaining: string;
}

export function newScheduleSettings(): ScheduleSettings {
  return {
    sleepEnabled: false,
    sleepHours: 0,
    hoursSinceWake: 0,
    doubleCapacityEnabled: false,
    doubleCapacityRemaining: DEFAULT_DOUBLE_CAPACITY_REMAINING,
  };
}

// The settings with sleep switched on or off. Switching it on keeps the hours there are, or starts at
// `DEFAULT_SLEEP_HOURS`.
export function withSleepEnabled(settings: ScheduleSettings, enabled: boolean): ScheduleSettings {
  const hours = clampSleepHours(settings.sleepHours);
  return normalizeScheduleSettings({
    ...settings,
    sleepEnabled: enabled,
    sleepHours: enabled && !(hours > 0) ? DEFAULT_SLEEP_HOURS : hours,
  });
}

// The event's "time left" in seconds, not capped; NaN for anything that is not a positive duration. A bare number is
// hours here, where the time budget reads it as days.
export function parseEventRemaining(input: string): number {
  const trimmed = input.trim();
  const seconds = /^\d+(\.\d+)?$/.test(trimmed) ? parseFloat(trimmed) * HOUR : parseDurationDays(trimmed);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : NaN;
}

export interface EventWindowInput {
  // The typed window, capped at `MAX_DOUBLE_CAPACITY_SECONDS`; NaN when `invalid`.
  seconds: number;
  invalid: boolean;
  // Longer than an event can have left, so the plan uses the cap.
  truncated: boolean;
}

export function eventWindowInput(input: string): EventWindowInput {
  const typed = parseEventRemaining(input);
  if (Number.isNaN(typed)) return { seconds: NaN, invalid: true, truncated: false };
  return {
    seconds: Math.min(typed, MAX_DOUBLE_CAPACITY_SECONDS),
    invalid: false,
    truncated: typed > MAX_DOUBLE_CAPACITY_SECONDS,
  };
}

// What a valid entry is rewritten to once the player leaves the field: hours and minutes, capped. Null for an invalid
// entry, which stays on screen as typed.
export function normalizeEventRemaining(input: string): string | null {
  const { seconds, invalid } = eventWindowInput(input);
  if (invalid) return null;
  return formatDuration(seconds, true, { max: 'h', min: seconds < 60 ? 's' : 'm' });
}

// The settings as `OptimizeArgs` fields. Each is absent when off or 0, and `wakeOffsetSeconds` also when sleep is off.
export interface ScheduleArgs {
  sleepSeconds?: number;
  wakeOffsetSeconds?: number;
  eventWindowSeconds?: number;
}

// Null when the event is on and its "time left" is not a duration, because a plan without the event would answer a
// question the player did not ask.
export function scheduleArgsOf(settings: ScheduleSettings): ScheduleArgs | null {
  const sleepSeconds = settings.sleepEnabled ? Math.round(clampSleepHours(settings.sleepHours) * HOUR) : 0;
  let eventWindowSeconds = 0;
  if (settings.doubleCapacityEnabled) {
    const window = eventWindowInput(settings.doubleCapacityRemaining);
    if (window.invalid) return null;
    eventWindowSeconds = window.seconds;
  }
  const wakeOffsetSeconds = sleepSeconds > 0 ? Math.round(clampHoursSinceWake(settings.hoursSinceWake) * HOUR) : 0;
  return {
    ...(sleepSeconds > 0 && { sleepSeconds }),
    ...(wakeOffsetSeconds > 0 && { wakeOffsetSeconds }),
    ...(eventWindowSeconds > 0 && { eventWindowSeconds }),
  };
}

// Whether the fields a stored record has are of the right type. Absent fields pass, and `normalizeScheduleSettings`
// fills them in.
export function scheduleSettingsFieldsValid(x: Partial<Record<keyof ScheduleSettings, unknown>>): boolean {
  return (
    (x.sleepEnabled === undefined || typeof x.sleepEnabled === 'boolean') &&
    (x.sleepHours === undefined || typeof x.sleepHours === 'number') &&
    (x.hoursSinceWake === undefined || typeof x.hoursSinceWake === 'number') &&
    (x.doubleCapacityEnabled === undefined || typeof x.doubleCapacityEnabled === 'boolean') &&
    (x.doubleCapacityRemaining === undefined || typeof x.doubleCapacityRemaining === 'string')
  );
}

// A stored record as the controls can show it: missing or mistyped fields take their defaults, and hours are held to
// their ranges. Without `sleepEnabled`, sleep is on when the stored hours are above 0. A "time left" that does not parse
// is kept, for the field to flag.
export function normalizeScheduleSettings(stored: Partial<Record<keyof ScheduleSettings, unknown>>): ScheduleSettings {
  const base = newScheduleSettings();
  const hours = clampSleepHours(stored.sleepHours);
  const sleepEnabled = typeof stored.sleepEnabled === 'boolean' ? stored.sleepEnabled : hours > 0;
  return {
    sleepEnabled,
    sleepHours: sleepEnabled ? Math.max(MIN_SLEEP_HOURS, hours) : hours,
    hoursSinceWake: clampHoursSinceWake(stored.hoursSinceWake),
    doubleCapacityEnabled: stored.doubleCapacityEnabled === true,
    doubleCapacityRemaining:
      typeof stored.doubleCapacityRemaining === 'string'
        ? stored.doubleCapacityRemaining
        : base.doubleCapacityRemaining,
  };
}

// ---------------------------------------------------------------------------
// How the settings explain T+0
// ---------------------------------------------------------------------------

export interface Timing {
  // Hours a day of sleep the plan is made around; 0 for none.
  sleepHours: number;
  // Hours since the player woke, at T+0 (`ScheduleSettings.hoursSinceWake`); read only with sleep on.
  hoursSinceWake: number;
  // Whether a 2x capacity event is running at T+0.
  event: boolean;
}

// A time on the plan's clock as the timeline prints it. Rounded down to the minute, so a doubled launch just inside the
// event window is not shown after it closes.
export const formatPlanClock = (seconds: number): string =>
  seconds >= 60 ? `T+${formatDuration(seconds, true)}` : 'T+0';

const clockOfHours = (hours: number): string => formatPlanClock(Math.round(hours * HOUR));

// The line under the settings that says when the plan starts, or '' when neither sleep nor an event is on.
export function timingNote({ sleepHours, hoursSinceWake, event }: Timing): string {
  if (!(sleepHours > 0)) return event ? 'The plan starts now.' : '';
  const sinceWake = Math.round(Math.max(0, hoursSinceWake) * HOUR);
  const since = sinceWake >= 60 ? `${formatDuration(sinceWake, true)} after you woke` : 'as you wake up';
  return `The plan starts now, ${since}${event ? ', with the event already running' : ''}.`;
}

// The explanation behind the note, as plain text: what T+0 is, when the player sleeps, and how to read the plan.
export function timingTooltip({ sleepHours, hoursSinceWake, event }: Timing): string {
  const sleeping = sleepHours > 0;
  if (!sleeping && !event) return '';
  const parts = [`T+0 on the plan is now${event ? ', when the event has the time left that you entered' : ''}.`];
  if (sleeping) {
    const sinceWake = Math.max(0, hoursSinceWake);
    const bedtime = DAY_HOURS - sleepHours - sinceWake;
    const wakeUp = DAY_HOURS - sinceWake;
    parts.push(
      bedtime < 0
        ? `You're up past your usual bedtime: launch the first ships from T+0 as each finishes fueling, then sleep until ${clockOfHours(wakeUp)}, your usual wake-up.`
        : `You go to sleep at ${clockOfHours(bedtime)} and wake at ${clockOfHours(wakeUp)}, then keep the same hours.`,
      'No launches during your sleep hours, but ships still fly and land. A ship that lands while you sleep ' +
        'waits until you wake. A green dot marks a launch that is back before you go to sleep, and an indigo dot ' +
        'one that is still in the air.'
    );
  }
  if (event) parts.push('Launches with the 2× badge go up inside the event.');
  parts.push('One ship fuels at a time, starting now, so launches due together go up a few minutes apart.');
  return parts.join(' ');
}
