// How often the player is willing to relaunch, shared by the artifact explorer and the ascension planner.

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'max'] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

// The launch period of each effort level: a mission counts as at least this long, so a slot makes at most one launch per
// period.
export const EFFORT_LAUNCH_PERIOD_SECONDS: Record<EffortLevel, number> = {
  low: 86400,
  medium: 43200,
  high: 3600,
  max: 0,
};

export function isEffortLevel(x: unknown): x is EffortLevel {
  return (EFFORT_LEVELS as readonly unknown[]).includes(x);
}

export const EFFORT_META: Record<EffortLevel, { short: string; label: string; hint: string }> = {
  low: {
    short: 'Low',
    label: 'Low',
    hint: 'One launch per slot per day. Favors long missions that need little attention.',
  },
  medium: {
    short: 'Med',
    label: 'Medium',
    hint: 'Two launches per slot per day.',
  },
  high: {
    short: 'High',
    label: 'High',
    hint: 'One launch per slot per hour.',
  },
  max: {
    short: 'Max',
    label: 'Max',
    hint: 'No launch limit. Relaunch as soon as a mission lands.',
  },
};
