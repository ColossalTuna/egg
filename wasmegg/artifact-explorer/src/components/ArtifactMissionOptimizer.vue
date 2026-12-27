<template>
  <div class="lg:grid lg:grid-cols-[minmax(280px,340px)_1fr] lg:gap-6 space-y-6 lg:space-y-0">
    <div class="lg:sticky lg:top-4 self-start">
      <optimizer-sidebar
        :player-id="playerId"
        :wait-time-days="waitTimeDays"
        :time-budget-invalid="!timeBudgetValid"
        @submit-player-id="submitPlayerId"
        @update:wait-time-days="setWaitTimeDays"
      />
    </div>

    <div class="min-w-0 space-y-4">
      <div class="border border-gray-200 rounded-lg p-4">
        <h3 class="text-base font-semibold text-gray-700 mb-3">Best ship set</h3>
        <div class="relative">
          <div :class="dimSolution ? 'opacity-40 pointer-events-none transition-opacity' : ''">
            <p v-if="playerLoadError" role="alert" class="mb-3 text-sm text-red-600">{{ playerLoadError }}</p>
            <p v-if="noAnswerMessage && !computing" role="status" class="mb-3 text-sm text-amber-700">
              {{ noAnswerMessage }}
            </p>
            <optimizer-solution-card
              v-for="(view, i) in solutionViews"
              :key="'solution-' + i"
              :solution="view.solution"
              :max-wait-time-seconds="snapshot?.time ?? 0"
              :has-inventory="!!snapshot?.inventory"
              :golden-egg-balance="snapshot?.goldenEggs ?? null"
              :targets="view.targets"
              :plan-cost="view.planCost"
            />
            <p v-if="loadingPlayer" role="status" class="text-sm text-gray-500">Loading the save…</p>
            <p
              v-else-if="computing && solutionViews.length === 0"
              role="status"
              class="flex items-center gap-2 text-sm text-gray-500"
            >
              <svg class="animate-spin h-4 w-4 text-gray-400" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
                <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
              Computing the best ship set…
            </p>
            <p v-else-if="computeError" class="text-sm text-red-600">
              Could not compute a ship set: {{ computeError }}
            </p>
            <p v-else-if="solutionViews.length === 0" class="text-sm text-gray-400">
              {{ inputsValid ? 'No ship set found for the current settings.' : invalidBudgetMessage }}
            </p>
          </div>
          <div v-if="dimSolution" role="status" class="absolute inset-0 flex items-start justify-center pt-8">
            <svg class="animate-spin h-8 w-8 text-gray-500" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
              <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            <span class="sr-only">Computing the best ship set…</span>
          </div>
        </div>
      </div>

      <template v-for="target in inventoryTrees" :key="'inventory-' + target.nodeId">
        <div
          v-if="inventoryTrees.length > 1 && target.tree && playerInventory"
          class="flex items-center gap-1.5 text-sm font-medium text-gray-700 mb-1"
        >
          <img :src="target.iconUrl" class="h-4 w-4 flex-shrink-0" alt="" />
          <span>{{ target.name }}</span>
        </div>
        <optimizer-inventory-panel :tree="target.tree" :has-inventory="!!playerInventory" />
      </template>

      <slot />
    </div>
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, onUnmounted, PropType, ref, shallowRef, toRefs, watch } from 'vue';

import {
  formatDuration,
  getArtifactTierPropsFromId,
  getSavedPlayerID,
  iconURL,
  requestFirstContact,
  savePlayerID,
} from 'lib';

import {
  currentOptimizerArtifactIds,
  effectiveConfig,
  effectiveFuelByEggCapacity,
  effectiveFuelTankCapacity,
  effectiveTankLevel,
  effectiveGemBudget,
  effectiveCraftingBudget,
  costBudgetsValid,
  craftingCostInvalid,
  gemCostInvalid,
  effectivePreviousCraftsOverride,
  effectiveCraftingLevel,
  effectiveScheduleArgs,
  effectiveWaitTimeSeconds,
  missionFilters,
  playerGoldenEggs,
  playerInventory,
  scheduleInvalid,
  clearPlayerData,
  setPlayerData,
  setWaitTimeDays,
} from '@/store';
import { formatBudgetValue } from '@/store/budget-input';
import { EFFORT_LAUNCH_PERIOD_SECONDS, type EffortLevel } from 'lib/mission-optimizer/effort';
import { fuelingRateOfLevel } from 'lib/mission-optimizer/fueling';
import {
  buildRecipeDag,
  computeOwnedStock,
  computeInventoryTree,
  computeCraftUnitPrices,
  finalizeSolutions,
  solutionView,
  type OptimizerSolution,
} from '@/lib';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import {
  createOptimizerClient,
  type OptimizerClient,
  type OptimizerRequestInput,
} from 'lib/mission-optimizer/optimizer-client';
import OptimizerSidebar from './optimizer/OptimizerSidebar.vue';
import OptimizerInventoryPanel from './optimizer/OptimizerInventoryPanel.vue';
import OptimizerSolutionCard from 'ui/components/mission-optimizer/OptimizerSolutionCard.vue';

// Module-wide, like the player data it guards: a response is applied only if no newer request has been made, from this
// mount or a later one.
let latestPlayerRequest = 0;

// Why `solution` launches nothing, naming the limit that emptied it. Empty when it launches something.
function noAnswerReason(input: OptimizerRequestInput, solution: OptimizerSolution, effort: EffortLevel): string {
  if (input.desiredArtifactNodeIds.length === 0) return 'Pick at least one artifact to plan for.';
  if (solution.choiceHistory.some(run => run.numShipsLaunched > 0)) return '';
  const time = input.timeCapacityPerSlot;
  const floor = EFFORT_LAUNCH_PERIOD_SECONDS[effort];
  if (floor > time) {
    return `Nothing launches: at ${effort} effort each launch holds a slot for at least ${formatDuration(floor, true)}, longer than the ${formatDuration(time, true)} time budget. Raise the effort or the time budget.`;
  }
  const fitting = input.options.filter(o => o.actualTime <= time);
  if (fitting.length === 0) {
    return `Nothing launches: no mission fits in the ${formatDuration(time, true)} time budget.`;
  }
  const cap = input.gemBudget;
  if (cap !== undefined && !fitting.some(o => o.cost <= cap)) {
    return `Nothing launches: every mission that fits the time budget costs more than the total gem budget of ${formatBudgetValue(cap)}. Raise it or set it to Unlimited.`;
  }
  return 'Nothing launches: no mission within these budgets improves the odds for the chosen artifacts.';
}

export default defineComponent({
  components: { OptimizerSidebar, OptimizerInventoryPanel, OptimizerSolutionCard },
  props: {
    artifactIds: { type: Array as PropType<string[]>, required: true },
  },
  setup(props) {
    const { artifactIds } = toRefs(props);

    const waitTimeDays = computed(() => missionFilters.value.waitTimeDays);
    const timeBudgetValid = computed(
      () => Number.isFinite(effectiveWaitTimeSeconds.value) && effectiveWaitTimeSeconds.value > 0
    );

    const playerId = ref(new URLSearchParams(window.location.search).get('playerId') || getSavedPlayerID() || '');
    // No solve starts while a save is loading: its answer would use the settings the save is about to replace.
    const loadingPlayer = ref(false);
    const playerLoadError = ref('');
    // Never rejects. After a failed load the page shows why and solves on the manual settings.
    async function loadPlayer(id: string): Promise<void> {
      const request = ++latestPlayerRequest;
      loadingPlayer.value = true;
      playerLoadError.value = '';
      try {
        const data = await requestFirstContact(id);
        if (request !== latestPlayerRequest) return;
        // `setPlayerData` needs both parts.
        if (!data.backup?.game || !data.backup.artifactsDb) throw new Error('no save was returned');
        setPlayerData(data.backup);
      } catch (err) {
        if (request !== latestPlayerRequest) return;
        // Otherwise the previous player's data would be solved and shown under this id.
        clearPlayerData();
        const reason = err instanceof Error ? err.message : String(err);
        playerLoadError.value = `Could not load the save for ${id}: ${reason}. Using manual settings.`;
      } finally {
        if (request === latestPlayerRequest) loadingPlayer.value = false;
      }
    }
    if (playerId.value) void loadPlayer(playerId.value);

    // The sidebar shows each target's previous crafts.
    watch(
      artifactIds,
      v => {
        currentOptimizerArtifactIds.value = [...v];
      },
      { immediate: true }
    );
    onUnmounted(() => {
      currentOptimizerArtifactIds.value = [];
    });

    const submitPlayerId = async (id: string) => {
      playerId.value = id;
      savePlayerID(id);
      await loadPlayer(id);
    };

    const computing = ref(false);
    const computeError = ref('');
    const noAnswerMessage = ref('');
    const computedResults = ref<OptimizerSolution[]>([]);
    const inputsValid = computed(() => timeBudgetValid.value && costBudgetsValid.value && !scheduleInvalid.value);
    // Names the first field that blocks a solve. Shown only while `inputsValid` is false.
    const invalidBudgetMessage = computed(() => {
      if (!timeBudgetValid.value) return 'Enter a time budget, such as 30 (days), 12d12h or 10h5m.';
      if (gemCostInvalid.value) return 'Enter a total gem budget, such as 10S.';
      if (craftingCostInvalid.value) return 'Enter a maximum crafting cost, such as 25M.';
      return 'Enter the time left in the 2× mission capacity event, such as 48h.';
    });
    // Stands for the inventory in `questionKey`: it is replaced whole, so counting replacements catches every change.
    const inventoryRevision = ref(0);
    watch(playerInventory, () => inventoryRevision.value++, { flush: 'sync' });
    // The inputs the shown plan was solved with. The live ones can change while it is on screen.
    const snapshot = shallowRef<{
      time: number;
      inventory: typeof playerInventory.value;
      goldenEggs: number | null;
    } | null>(null);
    // The parts of the ships config the solve reads, other than epic research. The rest (the drop-stats target
    // checkboxes and the only-Henners/Liners flags) changes no answer, so changing it does not re-solve.
    const solveShipsConfig = computed(() => {
      const c = effectiveConfig.value;
      return { shipLevels: c.shipLevels, shipVisibility: c.shipVisibility, showNodata: c.showNodata };
    });

    // Everything the solve depends on, by value: retyping '30' as '30d' or rebuilding an equal config does not solve
    // again. The launch menu is left out because the config, targets and effort determine it.
    const questionKey = computed(() =>
      JSON.stringify({
        targets: artifactIds.value,
        config: {
          ...solveShipsConfig.value,
          ftl: effectiveConfig.value.epicResearchFTLLevel,
          zerog: effectiveConfig.value.epicResearchZerogLevel,
        },
        crafting: effectiveCraftingLevel.value,
        previousCrafts: effectivePreviousCraftsOverride.value,
        inventory: inventoryRevision.value,
        time: effectiveWaitTimeSeconds.value,
        fuel: effectiveFuelByEggCapacity.value
          ? [...effectiveFuelByEggCapacity.value]
          : effectiveFuelTankCapacity.value,
        // Sets the fueling rate, which the per-egg budget above does not show.
        tank: effectiveTankLevel.value,
        price: effectiveGemBudget.value,
        craftBudget: effectiveCraftingBudget.value,
        effort: missionFilters.value.effort,
        schedule: effectiveScheduleArgs.value,
        valid: inputsValid.value,
      })
    );
    const recipeDag = computed(() =>
      buildRecipeDag(
        artifactIds.value,
        effectiveCraftingLevel.value,
        playerInventory.value,
        effectivePreviousCraftsOverride.value
      )
    );

    const playerOwnedStock = computed(() =>
      computeOwnedStock(playerInventory.value, artifactIds.value, recipeDag.value)
    );

    // Enumerated here, not in the worker, because it needs the loot dataset, which this bundle already loads. Separate
    // from `computeInputs` so that editing a budget does not enumerate it again.
    const launchMenu = computed(() =>
      enumerateLaunchOptions(
        effectiveConfig.value,
        recipeDag.value,
        EFFORT_LAUNCH_PERIOD_SECONDS[missionFilters.value.effort]
      )
    );

    const craftUnitPrices = computed(() => computeCraftUnitPrices(recipeDag.value, playerInventory.value));

    const computeInputs = computed<OptimizerRequestInput | null>(() => {
      if (!inputsValid.value) return null;
      const craftBudget =
        effectiveCraftingBudget.value !== undefined
          ? { capacity: effectiveCraftingBudget.value, unitPrices: craftUnitPrices.value }
          : undefined;
      return {
        options: launchMenu.value,
        recipeDag: recipeDag.value,
        desiredArtifactNodeIds: [...artifactIds.value],
        fuelCapacity: effectiveFuelTankCapacity.value,
        fuelByEggCapacity: effectiveFuelByEggCapacity.value ?? undefined,
        // From the tank level, even when the fuel budget is what the tank holds.
        fuelingRate: fuelingRateOfLevel(effectiveTankLevel.value),
        timeCapacityPerSlot: effectiveWaitTimeSeconds.value,
        ...effectiveScheduleArgs.value,
        ownedStock: playerOwnedStock.value,
        gemBudget: effectiveGemBudget.value,
        craftBudget,
      };
    });

    // Created on the first solve, so a page that never solves loads no worker.
    let client: OptimizerClient | null = null;
    const optimizerClient = () => (client ??= createOptimizerClient());

    let generation = 0;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    async function runCompute() {
      const requestGeneration = ++generation;
      const input = computeInputs.value;
      if (!input) {
        computing.value = false;
        return;
      }
      const key = questionKey.value;
      const requestedSnapshot = {
        time: input.timeCapacityPerSlot,
        inventory: playerInventory.value,
        goldenEggs: playerGoldenEggs.value,
      };
      const effort = missionFilters.value.effort;
      computing.value = true;
      computeError.value = '';
      try {
        const solutions = await optimizerClient().run(input);
        if (requestGeneration !== generation || key !== questionKey.value || !inputsValid.value) return;
        if (solutions === null) return;
        snapshot.value = requestedSnapshot;
        computedResults.value = finalizeSolutions(solutions, input.recipeDag);
        const first = computedResults.value[0];
        noAnswerMessage.value = first ? noAnswerReason(input, first, effort) : '';
      } catch (err) {
        if (requestGeneration !== generation) return;
        computeError.value = err instanceof Error ? err.message : String(err);
        noAnswerMessage.value = '';
        computedResults.value = [];
        snapshot.value = null;
      } finally {
        if (requestGeneration === generation) computing.value = false;
      }
    }

    watch(
      [questionKey, loadingPlayer],
      () => {
        ++generation; // Discards the answer of a request already running.
        clearTimeout(debounceTimer);
        computeError.value = '';
        noAnswerMessage.value = '';
        // The shown plan stays until the load ends, when this watcher fires again.
        if (loadingPlayer.value) {
          computing.value = false;
          return;
        }
        computing.value = inputsValid.value;
        if (computing.value) debounceTimer = setTimeout(runCompute, 250);
        else {
          computedResults.value = [];
          snapshot.value = null;
        }
      },
      { immediate: true, flush: 'sync' }
    );

    onUnmounted(() => {
      ++generation;
      clearTimeout(debounceTimer);
      client?.terminate();
    });

    const inventoryTrees = computed(() =>
      artifactIds.value.map(nodeId => {
        const { name, icon_filename } = getArtifactTierPropsFromId(nodeId);
        return {
          nodeId,
          name,
          iconUrl: iconURL('egginc/' + icon_filename, 64),
          tree: computeInventoryTree(nodeId, recipeDag.value, playerInventory.value),
        };
      })
    );

    const solutionViews = computed(() =>
      computedResults.value.map(solution => ({
        solution,
        ...solutionView(solution, snapshot.value?.inventory ?? null),
      }))
    );

    const dimSolution = computed(() => computing.value && solutionViews.value.length > 0);

    return {
      waitTimeDays,
      setWaitTimeDays,
      dimSolution,
      snapshot,
      inputsValid,
      timeBudgetValid,
      invalidBudgetMessage,
      computing,
      computeError,
      noAnswerMessage,
      loadingPlayer,
      playerLoadError,
      playerId,
      submitPlayerId,
      playerInventory,
      inventoryTrees,
      solutionViews,
    };
  },
});
</script>
