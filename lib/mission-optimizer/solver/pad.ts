// The fueling pad's schedule: when each launch of a laid-out plan goes up, given that the game's one pad has to fuel it
// first (SPEC.md section 18). The layout lays each slot out as if fueling took no time. This re-times the whole plan,
// each slot keeping its order, with every launch at the first instant its slot, the pad and the player allow. A launch
// that this carries past the 2x window's close or its slot past the horizon is the caller's to settle. Times are on the
// plan's clock; the time of day enters through the wake offset, as in `verify.ts`.

import { DAY_SECONDS, type SleepWindow } from './types';

// Slack on the comparisons here, in seconds: a tenth of the verifier's `VERIFY_TOL_SECONDS`, as the layout's is.
const PAD_TOL = 1e-7;

// One launch of a slot as the scheduler reads it.
export interface PadItem {
  // Seconds the pad takes to fuel it.
  padSeconds: number;
  // Seconds it holds its slot from its launch.
  block: number;
  // When the layout had it go up. Only breaks ties between slots.
  launchAt: number;
  // Whether it flies at 2x, and so must go up by the 2x window's close.
  doubled: boolean;
  // Whether it is a T+0 variant, which may go up only in the start chain.
  startVariant: boolean;
}

// Each field is per slot; `launchAt` and `chain` are then per launch.
export interface PadTimes {
  launchAt: number[][];
  // Whether it is in the start chain (`startChain` in `verify.ts`).
  chain: boolean[][];
  // The launches that went up past their latest start (`latestStarts`). Each means the slot, in this order, no longer
  // ends by the horizon, so it has to lose a launch.
  late: number[][];
}

interface Clock {
  // The first waking instant at or after `t`.
  awakeFrom(t: number): number;
  // The last waking instant at or before `t`.
  latestAwake(t: number): number;
}

function clockOf(sleep: SleepWindow): Clock {
  const S = sleep.sleepSeconds;
  const W = DAY_SECONDS - S;
  const x = sleep.wakeOffsetSeconds ?? 0;
  if (!(S > 0)) return { awakeFrom: t => t, latestAwake: t => t };
  const dayOf = (t: number) => Math.floor((t + x + PAD_TOL) / DAY_SECONDS);
  const timeOfDay = (t: number) => t + x - dayOf(t) * DAY_SECONDS;
  return {
    awakeFrom: t => (timeOfDay(t) <= W + PAD_TOL ? t : (dayOf(t) + 1) * DAY_SECONDS - x),
    latestAwake: t => (timeOfDay(t) <= W + PAD_TOL ? t : t - (timeOfDay(t) - W)),
  };
}

// For each launch of a slot, the latest it can go up with the rest of the slot, in its order, still ending by the
// horizon. `latest` is a waking instant. `raw` is the bound before rounding down to one, and holds instead for a launch
// in the start chain, which the player is up for. With `window`, every doubled launch also has to go up by the window's
// close.
function latestStarts(
  seq: readonly PadItem[],
  clock: Clock,
  horizon: number,
  window: number | null
): { raw: number[]; latest: number[] } {
  const n = seq.length;
  const raw = new Array<number>(n);
  const latest = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    raw[i] = (i + 1 < n ? latest[i + 1] : horizon) - seq[i].block;
    if (window !== null && seq[i].doubled) raw[i] = Math.min(raw[i], window);
    latest[i] = clock.latestAwake(raw[i]);
  }
  return { raw, latest };
}

// How good an order of launches is. Compared element by element, lower first.
type Score = [
  // T+0 variants that miss the start chain.
  strandedStarts: number,
  // Launches past the latest start that lets their slot end by the horizon.
  lateForHorizon: number,
  // Launches past the latest start that also keeps their slot's doubled launches inside the window, and by how much.
  lateForWindow: number,
  secondsLateForWindow: number,
  // Launch times summed. This sends first what can go now, and among equals what fuels faster.
  launchTimes: number,
];
function better(a: Score, b: Score): boolean {
  for (let i = 0; i < a.length; i++) {
    // The first three are counts, the rest seconds.
    const tol = i < 3 ? 0.5 : PAD_TOL;
    if (a[i] < b[i] - tol) return true;
    if (a[i] > b[i] + tol) return false;
  }
  return false;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest])
  );
}

// Times every launch of the plan. Launches are placed one at a time. The candidates are each slot's next launch, and
// the one placed is the first of the best-scoring order of all of them. It goes up in the start chain if the chain is
// unbroken and its slot is free by the time the pad has fueled it. Otherwise it goes up at the first waking instant
// when both are ready. So the times keep the pad rule, the sleep rule and each slot's order and blocks by construction.
export function schedulePad(slots: readonly (readonly PadItem[])[], sleep: SleepWindow, window: number): PadTimes {
  const clock = clockOf(sleep);
  const horizon = sleep.horizonSeconds;
  const dueForHorizon = slots.map(seq => latestStarts(seq, clock, horizon, null));
  const dueForWindow = slots.map(seq => latestStarts(seq, clock, horizon, window > 0 ? window : null));
  const launchAt = slots.map(seq => new Array<number>(seq.length).fill(0));
  const chain = slots.map(seq => new Array<boolean>(seq.length).fill(false));
  const late: number[][] = slots.map(() => []);
  const next = slots.map(() => 0);
  const free = slots.map(() => 0);
  let previous = 0;
  let chainOpen = true;

  // Where slot `k`'s next launch goes up when the pad last launched at `prev`, and whether that is in the start chain,
  // which is still unbroken when `open`.
  const place = (k: number, prev: number, open: boolean) => {
    const item = slots[k][next[k]];
    const fueled = prev + item.padSeconds;
    if (open && free[k] <= fueled + PAD_TOL) return { at: fueled, inChain: true };
    return { at: clock.awakeFrom(Math.max(free[k], fueled)), inChain: false };
  };
  // Seconds past its latest start that slot `k`'s next launch goes up.
  const past = (due: { raw: number[]; latest: number[] }, k: number, at: number, inChain: boolean) =>
    at - (inChain ? due.raw[next[k]] : due.latest[next[k]]);

  const scoreOf = (order: readonly number[]): Score => {
    let strandedStarts = 0;
    let lateForHorizon = 0;
    let lateForWindow = 0;
    let secondsLateForWindow = 0;
    let launchTimes = 0;
    let prev = previous;
    let open = chainOpen;
    for (const k of order) {
      const { at, inChain } = place(k, prev, open);
      if (slots[k][next[k]].startVariant && !inChain) strandedStarts++;
      if (past(dueForHorizon[k], k, at, inChain) > PAD_TOL) lateForHorizon++;
      const over = past(dueForWindow[k], k, at, inChain);
      if (over > PAD_TOL) {
        lateForWindow++;
        secondsLateForWindow += over;
      }
      launchTimes += at;
      open = open && inChain;
      prev = at;
    }
    return [strandedStarts, lateForHorizon, lateForWindow, secondsLateForWindow, launchTimes];
  };

  for (;;) {
    const heads = slots
      .map((_, k) => k)
      .filter(k => next[k] < slots[k].length)
      .sort((a, b) => slots[a][next[a]].launchAt - slots[b][next[b]].launchAt || a - b);
    if (heads.length === 0) break;
    const [firstOrder, ...otherOrders] = permutations(heads);
    let best = { order: firstOrder, score: scoreOf(firstOrder) };
    for (const order of otherOrders) {
      const score = scoreOf(order);
      if (better(score, best.score)) best = { order, score };
    }
    const k = best.order[0];
    const { at, inChain } = place(k, previous, chainOpen);
    const i = next[k];
    launchAt[k][i] = at;
    chain[k][i] = inChain;
    if (past(dueForHorizon[k], k, at, inChain) > PAD_TOL) late[k].push(i);
    chainOpen = chainOpen && inChain;
    previous = at;
    free[k] = at + slots[k][i].block;
    next[k]++;
  }
  return { launchAt, chain, late };
}
