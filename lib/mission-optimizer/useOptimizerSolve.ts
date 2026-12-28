// Solves again whenever a component's inputs change, and drops every answer the inputs have moved past. This module
// pulls in the loot dataset, so import it lazily where the optimizer is optional.

import { onScopeDispose, ref, watch, type WatchSource } from 'vue';

import { finalizeSolutions } from './index';
import { createOptimizerClient, type OptimizerClient, type OptimizerRequestInput } from './optimizer-client';
import type { OptimizerSolution } from './types';

const DEBOUNCE_MS = 250;

export interface OptimizerSolve {
  input: OptimizerRequestInput;
  // Takes every solution of the answer, finalized. What it throws is reported as a failed solve.
  onAnswer(solutions: OptimizerSolution[]): void;
}

export interface OptimizerSolveOptions {
  // A change of any of these makes the running solve out of date.
  sources: WatchSource[];
  flush?: 'pre' | 'sync';
  // Called at setup and on every change. Returns whether to solve.
  onChange(): boolean;
  // Called when the debounce ends, so what it captures for `onAnswer` is from the start of the solve. Null: there is
  // nothing to solve.
  begin(): OptimizerSolve | null;
  onError(): void;
}

export function useOptimizerSolve({ sources, flush, onChange, begin, onError }: OptimizerSolveOptions) {
  const computing = ref(false);
  const error = ref('');

  // Created on the first solve, so that a page that never solves starts no worker.
  let client: OptimizerClient | null = null;
  // Goes up whenever the running solve is out of date.
  let generation = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  async function solve() {
    const mine = generation;
    try {
      const request = begin();
      if (!request) return;
      const solutions = await (client ??= createOptimizerClient()).run(request.input);
      if (mine !== generation || solutions === null) return;
      request.onAnswer(finalizeSolutions(solutions, request.input.recipeDag));
    } catch (err) {
      if (mine !== generation) return;
      error.value = err instanceof Error ? err.message : String(err);
      onError();
    } finally {
      if (mine === generation) computing.value = false;
    }
  }

  function cancel() {
    ++generation;
    clearTimeout(debounceTimer);
  }

  watch(
    sources,
    () => {
      cancel();
      error.value = '';
      computing.value = onChange();
      if (computing.value) debounceTimer = setTimeout(solve, DEBOUNCE_MS);
    },
    { immediate: true, flush }
  );

  onScopeDispose(() => {
    cancel();
    client?.terminate();
  });

  return { computing, error };
}
