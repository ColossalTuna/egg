// Stages the mission optimizer's answer for a Humility visit into the plan.

import { ei } from 'lib';

import { defineStore } from 'pinia';

import type { CalculationsSnapshot } from '@/types';
import type { HumilityMissionsVisit } from '@/lib/humilityMissions';
import { stageHumilityVisit, type StageOptions } from '@/lib/humilityMissionsStage';
import { createBaseEngineState, getSimulationContext } from 'lib/planners/engine/adapter';
import { useActionsStore } from './actions';
import { useInitialStateStore } from './initialState';
import { computeSnapshot } from 'lib/planners/engine/compute';

export const useHumilityMissionsStore = defineStore('humilityMissions', () => {
  async function stage(visit: HumilityMissionsVisit, options: StageOptions = {}) {
    const actionsStore = useActionsStore();
    const base = createBaseEngineState(actionsStore._initialSnapshot);
    const context = getSimulationContext();
    const { actions, initialEgg } = stageHumilityVisit(actionsStore.actions, visit, base, context, options);
    let initialSnapshot: CalculationsSnapshot | undefined;
    if (initialEgg) {
      initialSnapshot = {
        ...(actionsStore._initialSnapshot ?? computeSnapshot(base, context, { skipEpochConversion: true })),
        currentEgg: initialEgg,
      };
      const initialState = useInitialStateStore();
      if (initialState.currentFarmState) {
        initialState.currentFarmState = {
          ...initialState.currentFarmState,
          eggType: ei.Egg[initialEgg.toUpperCase() as keyof typeof ei.Egg],
        };
      }
    }
    actionsStore.replaceSimulatedActions(actions, initialSnapshot);
  }

  return { stage };
});
