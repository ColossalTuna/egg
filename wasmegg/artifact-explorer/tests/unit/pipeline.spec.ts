// The production pipeline from end to end on real game data. The assertions hold for any loot data, so refreshing it
// does not break them. Only one recipe is checked exactly, because recipes do not change with the loot data.

import { describe, it, expect } from 'vitest';
import { ei, perfectShipsConfig } from 'lib';
import { buildRecipeDag, computeOwnedStock } from '@/lib';
import { CUBE_RUN, optimize } from './spec-helpers';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';

const Name = ei.ArtifactSpec.Name;
const dag = buildRecipeDag(['puzzle-cube-4'], 30);

describe('buildRecipeDag', () => {
  it('builds the real puzzle cube recipe chain', () => {
    for (const tier of ['puzzle-cube-1', 'puzzle-cube-2', 'puzzle-cube-3', 'puzzle-cube-4']) {
      expect(dag.has(tier)).toBe(true);
    }
    expect(dag.get('puzzle-cube-4')!.isLeaf).toBe(false);
    expect(dag.get('puzzle-cube-1')!.isLeaf).toBe(true);
    expect(dag.get('puzzle-cube-1')!.children).toEqual([]);
    expect(dag.get('puzzle-cube-2')!.children).toEqual([{ nodeId: 'puzzle-cube-1', qty: 3 }]);

    // Every child is in the DAG itself.
    for (const node of dag.values()) {
      for (const child of node.children) {
        expect(dag.has(child.nodeId)).toBe(true);
        expect(child.qty).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('puts the legendary craft probability on the root only', () => {
    const root = dag.get('puzzle-cube-4')!;
    expect(root.legendaryCraftProbability).toBeGreaterThan(0);
    expect(root.legendaryCraftProbability).toBeLessThanOrEqual(1);
    for (const node of dag.values()) {
      if (node.id === root.id) continue;
      expect(node.legendaryCraftProbability).toBe(0);
    }
  });
});

describe('enumerateLaunchOptions', () => {
  it('produces well-formed options from real loot data', () => {
    const options = enumerateLaunchOptions(perfectShipsConfig, dag);
    expect(options.length).toBeGreaterThan(0);
    for (const o of options) {
      expect(o.actualTime).toBeGreaterThan(0);
      expect(o.actualFuel).toBeGreaterThanOrEqual(0);
      for (const itemId of o.yieldVector.keys()) {
        expect(dag.has(itemId)).toBe(true);
      }
      for (const itemId of o.legendaryYieldVector.keys()) {
        expect(dag.has(itemId)).toBe(true);
      }
    }
    expect(options.some(o => o.targetAfxId === Name.UNKNOWN)).toBe(true);
    expect(options.some(o => o.targetAfxId === Name.PUZZLE_CUBE)).toBe(true);
  });

  it('raises every shorter mission to the launch period without dropping any', () => {
    const base = enumerateLaunchOptions(perfectShipsConfig, dag);
    // Some real missions are shorter than this and some longer.
    const launchPeriod = 6 * 3600;
    const floored = enumerateLaunchOptions(perfectShipsConfig, dag, launchPeriod);
    expect(floored.length).toBe(base.length);
    const baseById = new Map(base.map(o => [o.id, o]));
    let sawRaised = false;
    let sawUnchanged = false;
    for (const o of floored) {
      const original = baseById.get(o.id)!;
      expect(o.rawTime).toBeCloseTo(original.actualTime);
      expect(o.actualTime).toBeCloseTo(Math.max(o.rawTime, launchPeriod));
      if (o.rawTime >= launchPeriod) {
        expect(o.actualTime).toBeCloseTo(o.rawTime);
        sawUnchanged = true;
      } else {
        expect(o.actualTime).toBeCloseTo(launchPeriod);
        sawRaised = true;
      }
    }
    expect(sawRaised).toBe(true);
    expect(sawUnchanged).toBe(true);
  });
});

describe('optimize', () => {
  const ownedStock = computeOwnedStock(null, CUBE_RUN.desiredArtifactNodeIds, dag);

  it('returns a plan the page can render', async () => {
    const sol = await optimize(CUBE_RUN, perfectShipsConfig, dag, ownedStock);

    expect(sol.choiceHistory.length).toBeGreaterThan(0);
    // Sorted by ship.
    for (let i = 1; i < sol.choiceHistory.length; i++) {
      expect(sol.choiceHistory[i - 1].ship.shipType).toBeLessThanOrEqual(sol.choiceHistory[i].ship.shipType);
    }
    expect(sol.expectedDrops.length).toBeGreaterThan(0);
    for (const row of sol.expectedDrops) {
      expect(row.expected).toBeGreaterThan(0);
      expect(row.iconUrl).toMatch(/^https:/);
    }
  });

  it('reports the real flight time of the busiest slot as the running time', async () => {
    const launchPeriod = 3600; // high effort: one launch per slot per hour
    const sol = await optimize(CUBE_RUN, perfectShipsConfig, dag, ownedStock, { launchPeriodSeconds: launchPeriod });

    // The solver packs the slots with floored durations, but the running time on the card is the raw flight time.
    expect(sol.slots).toBeDefined();
    expect(sol.slots!.length).toBe(3);
    const busiest = sol.slots!.reduce((a, b) => (b.loadSeconds > a.loadSeconds ? b : a));
    expect(busiest.launches.length).toBeGreaterThan(0);
    expect(sol.runningTimeSeconds).toBe(Math.round(busiest.rawLoadSeconds));
    expect(sol.runningTimeSeconds).toBeLessThanOrEqual(sol.timeUnitsUsed);

    // Without a launch period nothing is floored, so the two are equal.
    const rawSol = await optimize(CUBE_RUN, perfectShipsConfig, dag, ownedStock);
    expect(rawSol.runningTimeSeconds).toBe(rawSol.timeUnitsUsed);
  });
});
