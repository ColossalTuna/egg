// The life of a solve in a component: the debounce, and which answers and errors reach the app. The client is a
// stand-in whose requests the spec settles.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref, type EffectScope } from 'vue';

import type { OptimizerRequestInput } from 'lib/mission-optimizer/optimizer-client';
import type { OptimizerSolution } from 'lib/mission-optimizer/types';
import { useOptimizerSolve } from 'lib/mission-optimizer/useOptimizerSolve';
import { makeSolution } from './spec-helpers';

interface Request {
  resolve(solutions: OptimizerSolution[] | null): Promise<void>;
  reject(message: string): Promise<void>;
}
const requests: Request[] = [];
const terminate = vi.fn();
const createClient = vi.hoisted(() => vi.fn());
vi.mock('lib/mission-optimizer/optimizer-client', () => ({ createOptimizerClient: createClient }));

// Lets the code awaiting a settled request run.
const settled = async () => void (await vi.advanceTimersByTimeAsync(0));

let scope: EffectScope;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  requests.length = 0;
  createClient.mockImplementation(() => ({
    run: () =>
      new Promise((resolve, reject) => {
        requests.push({
          resolve(solutions) {
            resolve(solutions);
            return settled();
          },
          reject(message) {
            reject(new Error(message));
            return settled();
          },
        });
      }),
    terminate,
  }));
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});

// An app whose question is a number. An answer is recorded with the question its solve started from.
function mount({ flush }: { flush?: 'sync' } = {}) {
  const question = ref(1);
  const wanted = ref(true);
  const answers: { asked: number; solutions: OptimizerSolution[] }[] = [];
  const onError = vi.fn();
  const solve = scope.run(() =>
    useOptimizerSolve({
      sources: [question, wanted],
      flush,
      onChange: () => wanted.value,
      begin() {
        const asked = question.value;
        return {
          input: { recipeDag: new Map() } as unknown as OptimizerRequestInput,
          onAnswer: solutions => void answers.push({ asked, solutions }),
        };
      },
      onError,
    })
  )!;
  return { question, wanted, answers, onError, ...solve };
}

describe('useOptimizerSolve', () => {
  it('solves once for a burst of changes, 250 ms after the last one', async () => {
    const { question, computing } = mount({ flush: 'sync' });
    expect(computing.value).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    question.value = 2;
    await vi.advanceTimersByTimeAsync(249);
    expect(createClient).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(1);
  });

  it('hands over every solution of the answer', async () => {
    const { answers, computing } = mount();
    await vi.advanceTimersByTimeAsync(250);
    const solutions = [makeSolution({ fuelUsed: 1 }), makeSolution({ fuelUsed: 2 })];
    await requests[0].resolve(solutions);
    expect(answers).toEqual([{ asked: 1, solutions }]);
    expect(computing.value).toBe(false);
  });

  it('drops the answer and the error of an outdated request, and keeps computing the newer one', async () => {
    const { question, answers, computing, error, onError } = mount();
    await vi.advanceTimersByTimeAsync(250);
    question.value = 2;
    await vi.advanceTimersByTimeAsync(250);
    question.value = 3;
    await nextTick();
    await requests[0].resolve([makeSolution({})]);
    await requests[1].reject('late');
    expect(answers).toEqual([]);
    expect(error.value).toBe('');
    expect(onError).not.toHaveBeenCalled();
    expect(computing.value).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    await requests[2].resolve([makeSolution({})]);
    expect(answers.map(a => a.asked)).toEqual([3]);
    expect(computing.value).toBe(false);
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it('leaves the state alone on a null answer', async () => {
    const { answers, error, onError } = mount();
    await vi.advanceTimersByTimeAsync(250);
    await requests[0].resolve(null);
    expect(answers).toEqual([]);
    expect(error.value).toBe('');
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a failed solve until the next change', async () => {
    const { question, computing, error, onError } = mount({ flush: 'sync' });
    await vi.advanceTimersByTimeAsync(250);
    await requests[0].reject('no plan');
    expect(error.value).toBe('no plan');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(computing.value).toBe(false);
    question.value = 2;
    expect(error.value).toBe('');
    expect(computing.value).toBe(true);
  });

  it('stops while the app wants no solve, and starts again when it does', async () => {
    const { wanted, answers, computing } = mount({ flush: 'sync' });
    await vi.advanceTimersByTimeAsync(250);
    wanted.value = false;
    expect(computing.value).toBe(false);
    await requests[0].resolve([makeSolution({})]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(answers).toEqual([]);
    expect(requests).toHaveLength(1);
    wanted.value = true;
    expect(computing.value).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    await requests[1].resolve([makeSolution({})]);
    expect(answers).toHaveLength(1);
  });

  it('starts no worker when the app already has the answer', async () => {
    scope.run(() =>
      useOptimizerSolve({ sources: [ref(1)], onChange: () => false, begin: () => null, onError: () => {} })
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('terminates the client on unmount, and drops what was running or waiting', async () => {
    const { question, answers, error } = mount({ flush: 'sync' });
    await vi.advanceTimersByTimeAsync(250);
    question.value = 2;
    scope.stop();
    expect(terminate).toHaveBeenCalledTimes(1);
    await requests[0].reject('terminated');
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toHaveLength(1);
    expect(answers).toEqual([]);
    expect(error.value).toBe('');
  });
});
