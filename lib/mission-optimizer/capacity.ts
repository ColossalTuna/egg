// The 2x mission capacity event: every mission launched inside a window that starts now brings home twice its drops,
// whenever it lands. See `solver/SPEC.md` section 11.
//
// Do not share this with the arena, which checks plans against its own copy (`tests/arena/capacity.ts`);
// `tests/unit/capacity.spec.ts` compares the two. The worker bundle imports this file, so it must not import the loot
// dataset.

import type { CapacityVariant } from './types';

// The game's events run 48 hours, so no more than that can be left.
export const MAX_DOUBLE_CAPACITY_SECONDS = 48 * 3600;

// A window the solver can use: 0 when `value` is absent, non-finite or not positive, and capped at
// `MAX_DOUBLE_CAPACITY_SECONDS`.
export function eventWindowSecondsOf(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(value, MAX_DOUBLE_CAPACITY_SECONDS);
}

// The fields a variant is built from. `capacityVariants` copies every other field through.
export interface CapacityVariantSource {
  id: string;
  actualTime: number;
  variant?: CapacityVariant;
  supplyVector: Map<string, number>;
  yieldVector: Map<string, number>;
  legendaryYieldVector: Map<string, number>;
}

// Each option once per way it can fly with `window` seconds of the event left (`CapacityVariant` says what each means):
// `normal` and `overhang` always, `event` only when `actualTime <= window`. The doubled variants carry twice the drops
// and the option's own fuel, duration and cost, under an id suffixed `::event` or `::overhang`. The drops are doubled
// exactly, although the game floors a ship's capacity to a whole number. With no window, returns `options` itself.
export function capacityVariants<T extends CapacityVariantSource>(options: readonly T[], window: number): readonly T[] {
  if (!(window > 0)) return options;
  const twice = (vector: Map<string, number>) => new Map([...vector].map(([k, q]) => [k, 2 * q]));
  const doubled = (option: T, variant: CapacityVariant): T => ({
    ...option,
    id: `${option.id}::${variant}`,
    variant,
    supplyVector: twice(option.supplyVector),
    yieldVector: twice(option.yieldVector),
    legendaryYieldVector: twice(option.legendaryYieldVector),
  });
  const variants: T[] = [];
  for (const option of options) {
    variants.push({ ...option, variant: 'normal' });
    if (option.actualTime <= window) variants.push(doubled(option, 'event'));
    variants.push(doubled(option, 'overhang'));
  }
  return variants;
}
