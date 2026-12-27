// The arena's packer against brute force and against plans from real sweeps. A wrong verdict fails a legal plan in C1,
// or hides an edit from D1 and D2.

import { describe, expect, it } from 'vitest';
import { packFeasible, packFeasibleBudgets } from './pack-feasibility';

const SLOTS = 3;

function lcg(seed: number) {
  let a = seed;
  const rnd = () => {
    a = (a * 1103515245 + 12345) & 0x7fffffff;
    return a / 0x7fffffff;
  };
  return { rnd, ri: (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1)) };
}

// Tries every assignment of missions to slots. Exponential, so only for tiny instances.
function brutePacks(durations: number[], counts: number[], capacity: number, slots: number): boolean {
  const items: number[] = [];
  for (let j = 0; j < durations.length; j++) for (let k = 0; k < counts[j]; k++) items.push(durations[j]);
  items.sort((a, b) => b - a);
  const loads = new Array<number>(slots).fill(0);
  const go = (i: number): boolean => {
    if (i === items.length) return true;
    for (let s = 0; s < slots; s++) {
      if (loads[s] + items[i] > capacity + 1e-9) continue;
      if (s > 0 && loads[s] === loads[s - 1]) continue; // slots are interchangeable
      loads[s] += items[i];
      if (go(i + 1)) {
        loads[s] -= items[i];
        return true;
      }
      loads[s] -= items[i];
    }
    return false;
  };
  return go(0);
}

describe('packFeasible', () => {
  it('packs an instance with fractional durations that a memo key rounded to seconds would reject', () => {
    // 1.203 + 0.806 in two slots, and 0.806 + 0.64 + 0.64 in the third.
    expect(packFeasible([0.806, 0.64, 1.203], [3, 2, 2], 2.157, SLOTS)).toBe('packs');
  });

  it('rejects what does not fit', () => {
    expect(packFeasible([1.075], [3], 1.075, SLOTS)).toBe('packs');
    expect(packFeasible([1.075], [4], 1.075, SLOTS)).toBe('infeasible');
  });

  it('decides the cases that need no search', () => {
    // Without a horizon only zero-length missions fit.
    expect(packFeasible([1], [1], 0, SLOTS)).toBe('infeasible');
    expect(packFeasible([0], [5], 0, SLOTS)).toBe('packs');
    // A mission longer than a slot.
    expect(packFeasible([2.5], [1], 2, SLOTS)).toBe('infeasible');
    // Zero-length missions take no room.
    expect(packFeasible([0, 1], [100, 3], 1, SLOTS)).toBe('packs');
  });

  it('reports `undecided` rather than guessing when the node budget runs out', () => {
    expect(packFeasible([0.806, 0.64, 1.203], [3, 2, 2], 2.157, SLOTS, 1)).toBe('undecided');
  });
});

describe('a plan from a real sweep that leaves 1152s free over the three slots', () => {
  const DURATIONS = [3600, 10368, 20736, 62208, 248832];
  const COUNTS = [544, 354, 1, 1, 1];
  const CAPACITY = 1987200;

  it('packs, well inside the node budget', () => {
    expect(packFeasible(DURATIONS, COUNTS, CAPACITY, SLOTS)).toBe('packs');
    expect(packFeasible(DURATIONS, COUNTS, CAPACITY, SLOTS, 50_000)).toBe('packs');
  });

  it('rejects the same plan with one mission too many', () => {
    // The total alone rules it out, so the verdict must not be `undecided`.
    expect(packFeasible(DURATIONS, [545, 354, 1, 1, 1], CAPACITY, SLOTS)).toBe('infeasible');
    expect(packFeasible(DURATIONS, [544, 355, 1, 1, 1], CAPACITY, SLOTS)).toBe('infeasible');
  });
});

describe('a plan from a real sweep that leaves 792s free over the three slots', () => {
  // As the sweep reported it, with one duration listed twice.
  const DURATIONS = [1800, 2700, 17856, 17856, 107136, 214272];
  const COUNTS = [1, 920, 27, 6, 4, 3];
  const CAPACITY = 1382400;

  it('packs, well inside the node budget', () => {
    expect(packFeasible(DURATIONS, COUNTS, CAPACITY, SLOTS)).toBe('packs');
    expect(packFeasible(DURATIONS, COUNTS, CAPACITY, SLOTS, 5_000)).toBe('packs');
  });

  it('is indifferent to how the caller splits equal durations', () => {
    // The same 33 missions of 17856s, listed as one group and as two.
    const merged = packFeasible([1800, 2700, 17856, 107136, 214272], [1, 920, 33, 4, 3], CAPACITY, SLOTS);
    expect(merged).toBe(packFeasible(DURATIONS, COUNTS, CAPACITY, SLOTS));
    expect(merged).toBe('packs');
  });
});

describe('a plan from a real sweep that leaves 72s free over the three slots', () => {
  const DURATIONS = [1800, 5400, 37584, 150336, 300672];
  const COUNTS = [839, 322, 1, 2, 1];
  const CAPACITY = 1296000;

  it('packs, well inside the node budget', () => {
    expect(packFeasible(DURATIONS, COUNTS, CAPACITY, SLOTS)).toBe('packs');
    // A greedy order finds the packing at one node per mission. The exact search alone needs over 500,000.
    expect(packFeasible(DURATIONS, COUNTS, CAPACITY, SLOTS, 2_000)).toBe('packs');
  });
});

// The total fits in every one of these, but whole missions do not divide that way over the slots.
describe('instances the total does not rule out', () => {
  it('rules out one mission more than the slots can hold, and admits exactly that many', () => {
    let checked = 0;
    const wrong: string[] = [];
    for (let capacity = 3; capacity <= 120; capacity++) {
      for (let d = 1; d <= capacity; d++) {
        const fits = SLOTS * Math.floor(capacity / d);
        if ((fits + 1) * d > SLOTS * capacity) continue;
        checked++;
        const over = packFeasible([d], [fits + 1], capacity, SLOTS);
        if (over !== 'infeasible') wrong.push(`cap=${capacity} d=${d} n=${fits + 1} -> ${over}`);
        const exact = packFeasible([d], [fits], capacity, SLOTS);
        if (exact !== 'packs') wrong.push(`cap=${capacity} d=${d} n=${fits} -> ${exact}`);
      }
    }
    expect(checked).toBeGreaterThan(1000);
    expect(wrong.slice(0, 10)).toEqual([]);
  });

  it('measures the room actually left after a larger mission, not the whole horizon', () => {
    let checked = 0;
    const wrong: string[] = [];
    for (let capacity = 10; capacity <= 120; capacity += 3) {
      for (let big = Math.ceil(capacity / 2); big <= capacity; big += 7) {
        for (let d = 1; d <= Math.floor(capacity / 2); d++) {
          const room = [capacity - big, capacity, capacity];
          const fits = room.reduce((a, r) => a + Math.floor(r / d), 0);
          if (big + (fits + 1) * d > SLOTS * capacity) continue;
          checked++;
          const over = packFeasible([big, d], [1, fits + 1], capacity, SLOTS);
          if (over !== 'infeasible') wrong.push(`cap=${capacity} big=${big} d=${d} n=${fits + 1} -> ${over}`);
          const exact = packFeasible([big, d], [1, fits], capacity, SLOTS);
          if (exact !== 'packs') wrong.push(`cap=${capacity} big=${big} d=${d} n=${fits} -> ${exact}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
    expect(wrong.slice(0, 10)).toEqual([]);
  });
});

// At least 80% full, and not decided by the longest mission, the total or the count of missions over half a slot, so
// the verdict comes from the packing itself.
describe('agrees with brute force on tight instances', () => {
  it('matches on 20k instances that no bound decides', () => {
    const { rnd, ri } = lcg(777);

    let tested = 0;
    let infeasible = 0;
    let undecided = 0;
    const wrong: string[] = [];
    for (let attempts = 0; attempts < 2_000_000 && tested < 20_000; attempts++) {
      const durations: number[] = [];
      const counts: number[] = [];
      for (let j = 0, D = ri(1, 4); j < D; j++) {
        durations.push(rnd() < 0.5 ? ri(1, 9) : ri(1, 9) + Math.round(rnd() * 4) / 4);
        counts.push(ri(1, 7));
      }
      const capacity = ri(3, 14);

      let total = 0;
      let oversized = 0;
      let tooLong = false;
      for (let j = 0; j < durations.length; j++) {
        if (durations[j] > capacity + 1e-9) tooLong = true;
        total += counts[j] * durations[j];
        if (durations[j] > capacity / 2 + 1e-9) oversized += counts[j];
      }
      if (tooLong || oversized > SLOTS || total > SLOTS * capacity + 1e-9) continue;
      if (total < 0.8 * SLOTS * capacity) continue;

      tested++;
      const got = packFeasible(durations, counts, capacity, SLOTS, 1_000_000);
      if (got === 'undecided') {
        undecided++;
        continue;
      }
      const want = brutePacks(durations, counts, capacity, SLOTS);
      if ((got === 'packs') !== want) {
        wrong.push(`d=${JSON.stringify(durations)} c=${JSON.stringify(counts)} cap=${capacity} got=${got}`);
      }
      if (got === 'infeasible') infeasible++;
    }

    expect(tested).toBe(20_000);
    // Agreement means little unless both verdicts occur.
    expect(infeasible).toBeGreaterThan(1000);
    expect(undecided).toBe(0);
    expect(wrong.slice(0, 10)).toEqual([]);
  }, 120_000);
});

// Starts from a packing, so that the instance is feasible, and in half the cases merges two missions of different
// slots. The merge keeps the total, so the total does not decide the result.
describe('agrees with brute force on near-exact instances built from a known packing', () => {
  it('matches on 5k instances, some with two missions merged into one', () => {
    const { rnd, ri } = lcg(424242);

    let tested = 0;
    let undecided = 0;
    let perturbedInfeasible = 0;
    const wrong: string[] = [];

    for (let attempts = 0; attempts < 200_000 && tested < 5_000; attempts++) {
      const capacity = ri(20, 80);
      const slack = ri(0, 3);
      const slotItems: number[][] = [];
      for (let s = 0; s < SLOTS; s++) {
        const target = capacity - ri(0, slack);
        const pieceCount = ri(1, 4);
        const pieces: number[] = [];
        let left = target;
        for (let p = 0; p < pieceCount - 1; p++) {
          const piece = left <= 0 ? 0 : ri(0, Math.floor(left / 2));
          pieces.push(piece);
          left -= piece;
        }
        pieces.push(Math.max(0, left));
        slotItems.push(pieces.filter(x => x > 0));
      }

      let items = slotItems[0].concat(slotItems[1], slotItems[2]);
      let perturbed = false;
      // Merge one of slot 0's missions with one of slot 1's.
      if (rnd() < 0.5 && slotItems[0].length > 0 && slotItems[1].length > 0) {
        const i0 = ri(0, slotItems[0].length - 1);
        const i1 = ri(0, slotItems[1].length - 1);
        const merged = slotItems[0][i0] + slotItems[1][i1];
        items = slotItems[0]
          .filter((_, i) => i !== i0)
          .concat(
            slotItems[1].filter((_, i) => i !== i1),
            slotItems[2],
            [merged]
          );
        perturbed = true;
      }

      if (items.length === 0 || items.length > 14) continue; // keeps brute force cheap
      if (items.some(d => d > capacity + 1e-9)) continue;

      const byDuration = new Map<number, number>();
      for (const d of items) byDuration.set(d, (byDuration.get(d) ?? 0) + 1);
      const durations = [...byDuration.keys()];
      const counts = durations.map(d => byDuration.get(d)!);

      const total = items.reduce((sum, d) => sum + d, 0);
      if (total > SLOTS * capacity + 1e-9 || total < 0.9 * SLOTS * capacity) continue;

      tested++;
      const got = packFeasible(durations, counts, capacity, SLOTS, 1_000_000);
      if (got === 'undecided') {
        undecided++;
        continue;
      }
      const want = brutePacks(durations, counts, capacity, SLOTS);
      if ((got === 'packs') !== want) {
        wrong.push(
          `perturbed=${perturbed} d=${JSON.stringify(durations)} c=${JSON.stringify(counts)} cap=${capacity} got=${got} want=${want}`
        );
      }
      if (got === 'infeasible' && perturbed) perturbedInfeasible++;
    }

    expect(tested).toBeGreaterThan(1000);
    // The merge has to make some instances infeasible, or it tests nothing.
    expect(perturbedInfeasible).toBeGreaterThan(20);
    expect(undecided).toBe(0);
    expect(wrong.slice(0, 10)).toEqual([]);
  }, 60_000);
});

// `brutePacks` for a sleep window: a slot holds `capacity` waking seconds and `nightCapacity` nights.
function brutePacksNights(
  seconds: number[],
  nights: number[],
  counts: number[],
  capacity: number,
  nightCapacity: number,
  slots: number
): boolean {
  const items: [number, number][] = [];
  for (let j = 0; j < seconds.length; j++) for (let k = 0; k < counts[j]; k++) items.push([seconds[j], nights[j]]);
  items.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const ls = new Array<number>(slots).fill(0);
  const ln = new Array<number>(slots).fill(0);
  const go = (i: number): boolean => {
    if (i === items.length) return true;
    for (let s = 0; s < slots; s++) {
      if (ls[s] + items[i][0] > capacity + 1e-9 || ln[s] + items[i][1] > nightCapacity + 1e-9) continue;
      if (s > 0 && ls[s] === ls[s - 1] && ln[s] === ln[s - 1]) continue; // slots are interchangeable
      ls[s] += items[i][0];
      ln[s] += items[i][1];
      const ok = go(i + 1);
      ls[s] -= items[i][0];
      ln[s] -= items[i][1];
      if (ok) return true;
    }
    return false;
  };
  return go(0);
}

describe('packFeasibleBudgets with waking seconds and nights', () => {
  it('charges a zero-second overnight launch its night', () => {
    expect(packFeasibleBudgets([[0, 1]], [3], [100, 1], SLOTS)).toBe('packs');
    expect(packFeasibleBudgets([[0, 1]], [4], [100, 1], SLOTS)).toBe('infeasible');
    expect(packFeasibleBudgets([[0, 1]], [1], [100, 0], SLOTS)).toBe('infeasible');
    // A launch that costs neither is free.
    expect(
      packFeasibleBudgets(
        [
          [0, 0],
          [10, 1],
        ],
        [500, 3],
        [10, 1],
        SLOTS
      )
    ).toBe('packs');
  });

  it('rejects by either resource alone', () => {
    // The waking seconds fit and the nights do not.
    expect(
      packFeasibleBudgets(
        [
          [1, 2],
          [1, 1],
        ],
        [2, 3],
        [100, 2],
        SLOTS
      )
    ).toBe('infeasible');
    // The nights fit, and the waking seconds up to 40 more.
    expect(
      packFeasibleBudgets(
        [
          [60, 0],
          [40, 1],
        ],
        [3, 1],
        [100, 5],
        SLOTS
      )
    ).toBe('packs');
    expect(
      packFeasibleBudgets(
        [
          [60, 0],
          [50, 1],
        ],
        [3, 1],
        [100, 5],
        SLOTS
      )
    ).toBe('infeasible');
    // One launch with more nights than a slot has.
    expect(packFeasibleBudgets([[0, 3]], [1], [100, 2], SLOTS)).toBe('infeasible');
  });

  it('finds one arrangement for both resources, not one for each', () => {
    // Three launches of 1s and 2 nights fill the nights of all three slots, one each. That leaves 9s a slot, room for
    // one 5s launch. Four 5s launches pack on seconds alone and on nights alone, but not on both.
    expect(
      packFeasibleBudgets(
        [
          [1, 0],
          [5, 0],
        ],
        [3, 4],
        [10, 2],
        SLOTS
      )
    ).toBe('packs');
    expect(
      packFeasibleBudgets(
        [
          [0, 2],
          [0, 0],
        ],
        [3, 4],
        [10, 2],
        SLOTS
      )
    ).toBe('packs');
    expect(
      packFeasibleBudgets(
        [
          [1, 2],
          [5, 0],
        ],
        [3, 4],
        [10, 2],
        SLOTS
      )
    ).toBe('infeasible');
    expect(
      packFeasibleBudgets(
        [
          [1, 2],
          [5, 0],
        ],
        [3, 3],
        [10, 2],
        SLOTS
      )
    ).toBe('packs');
  });

  it('reports `undecided` rather than guessing when the node budget runs out', () => {
    expect(
      packFeasibleBudgets(
        [
          [1, 2],
          [5, 0],
        ],
        [3, 4],
        [10, 2],
        SLOTS,
        1
      )
    ).toBe('undecided');
  });

  it('agrees with the one-dimensional rule when nothing spends a night', () => {
    const { rnd, ri } = lcg(31337);
    let tested = 0;
    for (let attempts = 0; attempts < 200_000 && tested < 3_000; attempts++) {
      const durations: number[] = [];
      const counts: number[] = [];
      for (let j = 0, D = ri(1, 4); j < D; j++) {
        durations.push(ri(1, 9) + Math.round(rnd() * 4) / 4);
        counts.push(ri(1, 6));
      }
      const capacity = ri(3, 14);
      const one = packFeasible(durations, counts, capacity, SLOTS, 1_000_000);
      const two = packFeasibleBudgets(
        durations.map(d => [d, 0]),
        counts,
        [capacity, 0],
        SLOTS,
        1_000_000
      );
      expect(two).toBe(one);
      tested++;
    }
    expect(tested).toBe(3_000);
  });

  it('matches brute force on tight two-resource instances', () => {
    const { rnd, ri } = lcg(8080);
    let tested = 0;
    let infeasible = 0;
    let undecided = 0;
    const wrong: string[] = [];
    for (let attempts = 0; attempts < 2_000_000 && tested < 10_000; attempts++) {
      const capacity = ri(4, 16);
      const nightCapacity = ri(1, 5);
      const seconds: number[] = [];
      const nights: number[] = [];
      const counts: number[] = [];
      for (let j = 0, D = ri(1, 4); j < D; j++) {
        const overnight = rnd() < 0.5;
        seconds.push(overnight && rnd() < 0.3 ? 0 : ri(1, capacity) + (rnd() < 0.3 ? 0.5 : 0));
        nights.push(overnight ? ri(1, 2) : 0);
        counts.push(ri(1, 5));
      }
      let totalS = 0;
      let totalN = 0;
      let items = 0;
      let byInspection = false;
      for (let j = 0; j < seconds.length; j++) {
        if (seconds[j] > capacity || nights[j] > nightCapacity) byInspection = true;
        totalS += counts[j] * seconds[j];
        totalN += counts[j] * nights[j];
        items += counts[j];
      }
      if (byInspection || items > 12) continue;
      if (totalS > SLOTS * capacity || totalN > SLOTS * nightCapacity) continue;
      // Tight in at least one resource.
      if (totalS < 0.75 * SLOTS * capacity && totalN < 0.75 * SLOTS * nightCapacity) continue;

      tested++;
      const got = packFeasibleBudgets(
        seconds.map((sec, j) => [sec, nights[j]]),
        counts,
        [capacity, nightCapacity],
        SLOTS,
        1_000_000
      );
      if (got === 'undecided') {
        undecided++;
        continue;
      }
      const want = brutePacksNights(seconds, nights, counts, capacity, nightCapacity, SLOTS);
      if ((got === 'packs') !== want) {
        wrong.push(
          `s=${JSON.stringify(seconds)} n=${JSON.stringify(nights)} c=${JSON.stringify(counts)} cap=${capacity}/${nightCapacity} got=${got}`
        );
      }
      if (got === 'infeasible') infeasible++;
    }
    expect(tested).toBe(10_000);
    expect(infeasible).toBeGreaterThan(500);
    expect(undecided).toBe(0);
    expect(wrong.slice(0, 10)).toEqual([]);
  }, 120_000);
});
