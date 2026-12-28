// The arena's own model of the 2x mission capacity event: a mission launched inside a window starting at the plan's
// t = 0 brings home twice its drops. Imports nothing, so that a wrong rule in `lib/mission-optimizer` cannot be wrong
// here too. See ARENA.md, "The 2x capacity window".

export type ArenaCapacityVariant = 'normal' | 'event' | 'overhang';

// The fields a variant is built from.
export interface CapacityVariantSource {
  id: string;
  actualTime: number;
  variant?: ArenaCapacityVariant;
  supplyVector: Map<string, number>;
  yieldVector: Map<string, number>;
  legendaryYieldVector: Map<string, number>;
}

function times2(vector: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [key, qty] of vector) out.set(key, qty * 2);
  return out;
}

// Splits every option by the capacity it can fly at, with `w` seconds of window left:
// - `normal`: as given, same `id`;
// - `event`: every drop vector doubled, id suffixed `::event`, only when `actualTime <= w`;
// - `overhang`: every drop vector doubled, id suffixed `::overhang`, always.
// Without a window (`w <= 0`) it returns `options` itself.
export function capacityVariants<T extends CapacityVariantSource>(options: readonly T[], w: number): readonly T[] {
  if (!(w > 0)) return options;
  const out: T[] = [];
  for (const o of options) {
    const twice = {
      supplyVector: times2(o.supplyVector),
      yieldVector: times2(o.yieldVector),
      legendaryYieldVector: times2(o.legendaryYieldVector),
    };
    out.push({ ...o, variant: 'normal' });
    if (o.actualTime <= w) out.push({ ...o, ...twice, id: `${o.id}::event`, variant: 'event' });
    out.push({ ...o, ...twice, id: `${o.id}::overhang`, variant: 'overhang' });
  }
  return out;
}

export function isDoubled(option: { variant?: string }): boolean {
  return option.variant === 'event' || option.variant === 'overhang';
}
