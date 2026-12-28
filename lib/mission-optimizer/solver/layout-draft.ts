// The plan while it is being laid out: its launches per group, and the changes the layout makes to them. Whenever a
// launch has to be dropped or flown as another group, the judge picks the group whose launch the plan misses least.

import type { LaunchOption } from '../types';
import type { Layout } from './milp';
import type { DoubledVariant, Model } from './model';
import type { LayoutStats } from './types';
import { doubledCopiesOnMenu } from './verify';

// Scores a vector of group counts; higher is better.
export type Judge = (counts: readonly number[]) => number;

export interface SavedPlan {
  counts: number[];
  stats: LayoutStats;
}

export class DraftPlan {
  // Launches still in the plan, per group.
  readonly counts: number[];
  readonly stats: LayoutStats;
  // The groups of each duration class.
  readonly groupsOf: readonly (readonly number[])[];
  // Per group, whether the menu holds its flight at 2x as an `event` and as an `overhang` option. The verifier rejects
  // a 1x launch inside the 2x window when it does (SPEC.md section 16).
  readonly doubledOnMenu: readonly Readonly<Record<DoubledVariant, boolean>>[];
  private readonly model: Model;
  private readonly classOf: readonly number[];
  private readonly judge: Judge;

  constructor(
    model: Model,
    layout: Layout,
    counts: readonly number[],
    options: readonly LaunchOption[],
    judge: Judge,
    stats: LayoutStats
  ) {
    this.model = model;
    this.classOf = layout.classOf;
    this.judge = judge;
    this.counts = counts.slice();
    this.stats = stats;
    const groupsOf: number[][] = Array.from({ length: layout.classes }, () => []);
    layout.classOf.forEach((c, g) => groupsOf[c].push(g));
    this.groupsOf = groupsOf;
    const onMenu = doubledCopiesOnMenu(options);
    this.doubledOnMenu = model.groups.map(grp => onMenu[grp.members[0]]);
  }

  // The judge's value of the plan. A plan it throws on ranks below every other.
  value(): number {
    try {
      return this.judge(this.counts);
    } catch {
      return -Infinity;
    }
  }

  // The value with one launch of group `g` gone or, when `to` names a group, flown as that one.
  valueWithout(g: number, to = -1): number {
    this.counts[g]--;
    if (to >= 0) this.counts[to]++;
    const value = this.value();
    if (to >= 0) this.counts[to]--;
    this.counts[g]++;
    return value;
  }

  // Which of `groups` should give up a launch, which `becomes` moves to another group, or drops when it returns -1: the
  // one that leaves the highest value, ties to the first. -1 when there are no groups.
  leastMissed(groups: readonly number[], becomes: (g: number) => number = () => -1): number {
    if (groups.length <= 1) return groups[0] ?? -1;
    let least = -1;
    let best = -Infinity;
    for (const g of groups) {
      const value = this.valueWithout(g, becomes(g));
      if (least < 0 || value > best) [least, best] = [g, value];
    }
    return least;
  }

  // The groups of `classes` that still have a launch.
  private flying(classes: readonly number[]): number[] {
    return classes.flatMap(c => this.groupsOf[c].filter(g => this.counts[g] > 0));
  }

  // Drops one launch of group `g`.
  dropGroup(g: number): void {
    this.counts[g]--;
    this.stats.launchesTrimmed++;
  }

  // Drops one launch of one of `classes` and returns its class.
  drop(classes: readonly number[]): number {
    const g = this.leastMissed(this.flying(classes));
    if (g < 0) throw new Error(`layout: no launch left to drop in class(es) ${classes.join(', ')}`);
    this.dropGroup(g);
    return this.classOf[g];
  }

  // What `drop` would do for each of `steps` in turn, without doing it: the classes that lose a launch, and the plan's
  // value after them all.
  previewDrops(steps: readonly (readonly number[])[]): { value: number; classes: number[] } {
    const before = this.counts.slice();
    const classes: number[] = [];
    for (const step of steps) {
      const g = this.leastMissed(this.flying(step));
      if (g < 0) break;
      this.counts[g]--;
      classes.push(this.classOf[g]);
    }
    const value = this.value();
    before.forEach((n, g) => (this.counts[g] = n));
    return { value, classes };
  }

  // Flies one launch of group `from` as group `to`, and counts a change of capacity as a demotion or a promotion.
  flyAs(from: number, to: number): void {
    this.counts[from]--;
    this.counts[to]++;
    const wasDoubled = this.model.groups[from].variant !== 'normal';
    const isDoubled = this.model.groups[to].variant !== 'normal';
    if (wasDoubled && !isDoubled) this.stats.launchesDemoted = (this.stats.launchesDemoted ?? 0) + 1;
    if (!wasDoubled && isDoubled) this.stats.launchesPromoted = (this.stats.launchesPromoted ?? 0) + 1;
  }

  // Flies one launch of the doubled `classes` at 1x, as its group's `twin`. A group without a twin can only lose the
  // launch, which competes on the same terms. Returns the class given up and the class flown instead, null for none.
  demote(classes: readonly number[]): { from: number; to: number | null } {
    const twinOf = (g: number) => this.model.groups[g].twin;
    const g = this.leastMissed(this.flying(classes), twinOf);
    if (g < 0) throw new Error(`layout: no doubled launch left to demote in class(es) ${classes.join(', ')}`);
    const twin = twinOf(g);
    if (twin >= 0) this.flyAs(g, twin);
    else this.dropGroup(g);
    return { from: this.classOf[g], to: twin >= 0 ? this.classOf[twin] : null };
  }

  save(): SavedPlan {
    return { counts: this.counts.slice(), stats: { ...this.stats } };
  }

  // Puts back a saved plan and the statistics that describe it. The two that count solves keep counting.
  restore(saved: SavedPlan): void {
    const { layoutSolves, marginResolves } = this.stats;
    saved.counts.forEach((n, g) => (this.counts[g] = n));
    Object.assign(this.stats, saved.stats, { layoutSolves, marginResolves });
  }
}

// The highest `value`, ties to the first.
export function bestOf<T extends { value: number }>(tried: readonly T[]): T {
  return tried.reduce((best, next) => (next.value > best.value ? next : best));
}

// Labels a slot's launches inside the 2x window as the window rows count them: the last one is the `overhang`, the
// earlier ones are `event` launches (SPEC.md section 16). `inside` lists their positions, and `relabel` flies the
// launch at one as `want`, or returns false when it cannot. When an earlier `overhang` cannot be relabelled, the last
// launch becomes an `event` launch if it can, so the slot keeps one `overhang`.
export function labelInsideWindow(
  inside: readonly number[],
  isOverhang: (i: number) => boolean,
  relabel: (i: number, want: DoubledVariant) => boolean
): void {
  const last = inside.at(-1);
  if (last === undefined) return;
  let overhangLeft = false;
  for (const i of inside.slice(0, -1)) {
    if (!relabel(i, 'event') && isOverhang(i)) overhangLeft = true;
  }
  if (!(overhangLeft && relabel(last, 'event'))) relabel(last, 'overhang');
}
