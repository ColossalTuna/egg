// The fueling-pad stage of the layout (SPEC.md section 18). The slots are laid out as if fueling took no time. This
// re-times the whole plan on the one pad they share (`schedulePad`), each slot keeping its order, and settles what the
// new times break. A doubled launch carried past the 2x window's close is flown as its twin, a 1x launch brought inside
// the window is flown doubled, and a slot carried past the horizon loses launches, the judge choosing which.
//
// Indices: `g` is a group, `k` a slot, and `i` a position in a slot. Times are the plan's own seconds.

import type { LaunchOption } from '../types';
import { bestOf, labelInsideWindow, type DraftPlan } from './layout-draft';
import { LAYOUT_TOL } from './layout-slot';
import type { Group, Model } from './model';
import { schedulePad } from './pad';
import type { SleepWindow } from './types';
import { VERIFY_TOL_SECONDS, padFault, startChain, type TimedLaunch, type slotFault } from './verify';

// A launch, with the group it is flown as.
export interface GroupLaunch {
  g: number;
  at: number;
}

// Per slot, its launches in launch order.
type Slots = GroupLaunch[][];

export interface PadContext {
  model: Model;
  options: readonly LaunchOption[];
  plan: DraftPlan;
  sleep: SleepWindow;
  verify: typeof slotFault;
}

const groupOf = (l: GroupLaunch, ctx: PadContext): Group => ctx.model.groups[l.g];
const isDoubled = (l: GroupLaunch, ctx: PadContext) => groupOf(l, ctx).variant !== 'normal';

// The seconds a launch holds its slot, as the verifier times it.
function blockOf(l: GroupLaunch, ctx: PadContext): number {
  const option = ctx.options[groupOf(l, ctx).members[0]];
  return option.atStartSeconds ?? option.actualTime + (option.nights ?? 0) * ctx.sleep.sleepSeconds;
}

function overHorizon(slot: readonly GroupLaunch[], ctx: PadContext): boolean {
  const last = slot.at(-1);
  return last !== undefined && last.at + blockOf(last, ctx) > ctx.sleep.horizonSeconds + LAYOUT_TOL;
}

function dropLaunch(slot: GroupLaunch[], i: number, ctx: PadContext): void {
  ctx.plan.dropGroup(slot[i].g);
  slot.splice(i, 1);
}

const copyOf = (slots: Slots): Slots => slots.map(slot => slot.map(l => ({ ...l })));

// Re-times `slots` on the pad. Returns, per slot, the positions that went up too late for the slot to end by the
// horizon.
function retime(slots: Slots, ctx: PadContext): number[][] {
  const items = slots.map(slot =>
    slot.map(l => ({
      padSeconds: groupOf(l, ctx).padSeconds,
      block: blockOf(l, ctx),
      launchAt: l.at,
      doubled: isDoubled(l, ctx),
      startVariant: groupOf(l, ctx).atStart,
    }))
  );
  const times = schedulePad(items, ctx.sleep, ctx.model.eventWindowSeconds);
  slots.forEach((slot, k) => slot.forEach((l, i) => (l.at = times.launchAt[k][i])));
  return times.late;
}

// A re-timed copy of the plan without launch `i` of slot `k`, and that slot's late launches.
function retimedWithout(slots: Slots, k: number, i: number, ctx: PadContext): { slot: GroupLaunch[]; late: number[] } {
  const trial = copyOf(slots);
  trial[k].splice(i, 1);
  const late = retime(trial, ctx);
  return { slot: trial[k], late: late[k] };
}

// Settles a slot against the 2x window at its new times (SPEC.md section 16). Returns whether the plan has to be
// re-timed: a launch was dropped, or is now flown as a group that fuels for a different time.
function settleSlotWindow(slot: GroupLaunch[], ctx: PadContext): boolean {
  const { model, plan } = ctx;
  const window = model.eventWindowSeconds;
  const variantOf = (i: number) => groupOf(slot[i], ctx).variant;
  let retimeNeeded = false;
  const flyAs = (i: number, to: number) => {
    if (model.groups[to].padSeconds !== groupOf(slot[i], ctx).padSeconds) retimeNeeded = true;
    plan.flyAs(slot[i].g, to);
    slot[i].g = to;
  };
  const drop = (i: number) => {
    dropLaunch(slot, i, ctx);
    retimeNeeded = true;
  };

  // Doubled launches past the close.
  for (let i = 0; i < slot.length; i++) {
    if (!isDoubled(slot[i], ctx) || slot[i].at <= window + LAYOUT_TOL) continue;
    const { twin } = groupOf(slot[i], ctx);
    if (twin >= 0) flyAs(i, twin);
    else drop(i--);
  }

  // The verifier lets a 1x launch stay 1x within its tolerance of the close, so one the pad brought there is left
  // alone. Promoted, it could be a second `overhang` that the slot has no room for.
  const inside = slot.flatMap((l, i) =>
    (isDoubled(l, ctx) ? l.at <= window + LAYOUT_TOL : l.at < window - VERIFY_TOL_SECONDS) ? [i] : []
  );
  labelInsideWindow(
    inside,
    i => variantOf(i) === 'overhang',
    (i, want) => {
      const { g } = slot[i];
      if (variantOf(i) === want) return true;
      if (!isDoubled(slot[i], ctx) && !plan.doubledOnMenu[g][want]) return false;
      const copy = model.groups[g].copy[want];
      if (copy < 0) return false;
      flyAs(i, copy);
      return true;
    }
  );

  // A slot has at most one `overhang`. A later one with no `event` copy flies at 1x when it goes up at the close
  // itself, and is dropped otherwise.
  let overhangs = slot.filter((_, i) => variantOf(i) === 'overhang').length;
  for (let i = slot.length - 1; i >= 0 && overhangs > 1; i--) {
    if (variantOf(i) !== 'overhang') continue;
    overhangs--;
    const { twin } = groupOf(slot[i], ctx);
    if (twin >= 0 && slot[i].at >= window - VERIFY_TOL_SECONDS) flyAs(i, twin);
    else drop(i);
  }

  // A 1x launch still inside the window that the menu could double cannot fly there.
  const lastInside = slot.findLastIndex(l => l.at <= window + VERIFY_TOL_SECONDS);
  for (let i = slot.length - 1; i >= 0; i--) {
    if (isDoubled(slot[i], ctx) || !(slot[i].at < window - VERIFY_TOL_SECONDS)) continue;
    if (plan.doubledOnMenu[slot[i].g][i === lastInside ? 'overhang' : 'event']) drop(i);
  }
  return retimeNeeded;
}

function settleWindow(slots: Slots, ctx: PadContext): boolean {
  if (!(ctx.model.eventWindowSeconds > 0)) return false;
  let retimeNeeded = false;
  for (const slot of slots) if (settleSlotWindow(slot, ctx)) retimeNeeded = true;
  return retimeNeeded;
}

// Drops one launch of slot `k`, which ends past the horizon. The judge chooses among the last launch of each group
// whose drop brings the slot back, and when none does the slot's last launch goes.
function dropToHorizon(slots: Slots, k: number, ctx: PadContext): void {
  const groups = slots[k].map(l => l.g);
  const fixes = [...new Set(groups)]
    .map(g => groups.lastIndexOf(g))
    .filter(i => !overHorizon(retimedWithout(slots, k, i, ctx).slot, ctx))
    .map(i => ({ i, value: ctx.plan.valueWithout(groups[i]) }));
  dropLaunch(slots[k], fixes.length > 0 ? bestOf(fixes).i : groups.length - 1, ctx);
}

// Drops one launch of slot `k`, whose launch `late` the pad sent up too late for the slot to end by the horizon. Left
// alone, the delay runs on: a launch carried past bedtime waits for the next wake-up, and takes the rest of the slot a
// night later. A drop resolves the delay when the slot has no late launch left, or its first is a later one. The judge
// chooses among the drops that do, or among them all when none does.
//
// Each group in the slot offers its last launch up to the late one, or else its first after it. `nearFirst` tries the
// launches around the late one before those: the run that went up back to back into it, the late one itself, and the
// one after. A drop further off can resolve the delay by letting the rest of the slot slide a day, which costs it a
// night.
function dropForLate(slots: Slots, k: number, late: number, nearFirst: boolean, ctx: PadContext): void {
  const slot = slots[k];
  const lateAt = slot[late].at;
  const groups = slot.map(l => l.g);
  const choose = (positions: readonly number[]) => {
    const tried = new Set<number>();
    let best: { i: number; value: number; resolved: boolean } | null = null;
    for (const i of positions) {
      if (tried.has(groups[i])) continue;
      tried.add(groups[i]);
      const trial = retimedWithout(slots, k, i, ctx);
      const resolved = trial.late.length === 0 || trial.slot[trial.late[0]].at > lateAt + LAYOUT_TOL;
      const value = ctx.plan.valueWithout(groups[i]);
      const better =
        best === null || (resolved && !best.resolved) || (resolved === best.resolved && value > best.value);
      if (better) best = { i, value, resolved };
    }
    return best!;
  };

  if (nearFirst) {
    let first = late;
    while (first > 0 && slot[first - 1].at + blockOf(slot[first - 1], ctx) >= slot[first].at - LAYOUT_TOL) first--;
    // Latest first, so each group is tried where its drop is closest to the late launch.
    const near: number[] = [];
    for (let i = Math.min(late + 1, slot.length - 1); i >= first; i--) near.push(i);
    const best = choose(near);
    if (best.resolved) {
      dropLaunch(slot, best.i, ctx);
      return;
    }
  }
  const all = [...new Set(groups)].map(g => {
    const upToLate = groups.slice(0, late + 1).lastIndexOf(g);
    return upToLate >= 0 ? upToLate : groups.indexOf(g);
  });
  dropLaunch(slot, choose(all).i, ctx);
}

const totalLength = (lists: readonly (readonly unknown[])[]) => lists.reduce((total, list) => total + list.length, 0);

// A slot's first launch waits for its own fueling, which the MILP charges at the shortest of any class the slot flies
// (`padLossesOf` in `milp.ts`). So each slot sends its fastest-fueling launch first, of those doubled or not as its
// first is, unless that leaves more launches late across the plan. A T+0 launch stays first.
function sendFastestFirst(slots: Slots, ctx: PadContext): void {
  let lateBefore = totalLength(retime(slots, ctx));
  slots.forEach((slot, k) => {
    if (slot.length < 2 || groupOf(slot[0], ctx).atStart) return;
    let fastest = 0;
    slot.forEach((l, i) => {
      const alike = isDoubled(l, ctx) === isDoubled(slot[0], ctx);
      if (alike && groupOf(l, ctx).padSeconds < groupOf(slot[fastest], ctx).padSeconds) fastest = i;
    });
    if (fastest === 0) return;
    const trial = copyOf(slots);
    trial[k].unshift(...trial[k].splice(fastest, 1));
    const late = totalLength(retime(trial, ctx));
    if (late > lateBefore) return;
    slot.unshift(...slot.splice(fastest, 1));
    lateBefore = late;
  });
}

// Re-times the plan and settles one fault at a time, the earliest late launch first, until none is left or `maxRounds`
// have run.
function settleOnPad(slots: Slots, nearFirst: boolean, maxRounds: number, ctx: PadContext): void {
  for (let round = 0; round < maxRounds; round++) {
    const late = retime(slots, ctx);
    if (settleWindow(slots, ctx)) continue;
    let earliest = -1;
    late.forEach(([i], k) => {
      if (i === undefined) return;
      if (earliest < 0 || slots[k][i].at < slots[earliest][late[earliest][0]].at) earliest = k;
    });
    if (earliest >= 0) {
      dropForLate(slots, earliest, late[earliest][0], nearFirst, ctx);
      continue;
    }
    const over = slots.findIndex(slot => overHorizon(slot, ctx));
    if (over < 0) return;
    dropToHorizon(slots, over, ctx);
  }
}

// Verifies the plan at its times, and drops the first launch the verifier rejects until it passes. This is for a fault
// `settleOnPad` left when its rounds ran out. A drop never breaks the pad rule for the other launches.
function dropUnverified(slots: Slots, maxRounds: number, ctx: PadContext): void {
  const { model, options, plan, sleep, verify } = ctx;
  for (let round = 0; round < maxRounds; round++) {
    const pads = slots.map(slot => slot.map(l => ({ launchAt: l.at, padSeconds: groupOf(l, ctx).padSeconds })));
    const fault = padFault(pads);
    if (fault !== null) throw new Error(`layout: the pad schedule fails the pad rule: ${fault}`);
    const chained = startChain(pads);
    const timed = slots.map((slot, k) =>
      slot.map((l, i): TimedLaunch => {
        const { timeSeconds, nights, members } = groupOf(l, ctx);
        const { atStartSeconds } = options[members[0]];
        return {
          launchAt: l.at,
          wakingSeconds: timeSeconds,
          nights,
          doubled: isDoubled(l, ctx),
          ...(atStartSeconds !== undefined && { atStartSeconds }),
          eventCopy: plan.doubledOnMenu[l.g].event,
          overhangCopy: plan.doubledOnMenu[l.g].overhang,
          startChain: chained[k][i],
        };
      })
    );
    const verifies = (launches: readonly TimedLaunch[]) => verify(launches, sleep, model.eventWindowSeconds) === null;
    const k = timed.findIndex(launches => !verifies(launches));
    if (k < 0) return;
    let n = 1;
    while (n < timed[k].length && verifies(timed[k].slice(0, n))) n++;
    dropLaunch(slots[k], n - 1, ctx);
  }
}

// Re-times a laid-out plan on the pad and returns it. The two choices tried here, whether slots send their
// fastest-fueling launch first and which drops `dropForLate` tries first, are heuristics that each lose on some plans.
// So all four combinations run from the same start and the judge keeps the best.
export function retimeOnPad(laid: Slots, ctx: PadContext): Slots {
  const { model, plan } = ctx;
  const launches = totalLength(laid);
  const before = plan.save();
  const runs = [true, false].flatMap(fastestFirst =>
    [false, true].map(nearFirst => {
      plan.restore(before);
      const slots = copyOf(laid);
      if (fastestFirst) sendFastestFirst(slots, ctx);
      settleOnPad(slots, nearFirst, launches + model.slots + 1, ctx);
      return { slots, saved: plan.save(), value: plan.value() };
    })
  );
  const { slots, saved } = bestOf(runs);
  plan.restore(saved);
  dropUnverified(slots, launches + 1, ctx);
  return slots;
}
