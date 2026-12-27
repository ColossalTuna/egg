<template>
  <div class="space-y-4">
    <p v-if="visitError" class="text-xs text-red-600">{{ visitError }}</p>
    <p v-else-if="!current" class="text-xs text-gray-500">Shift to Humility to plan missions for a visit.</p>

    <template v-else-if="settings">
      <!-- The player's save -->
      <div
        v-if="!store.player"
        class="rounded-md border border-amber-200 bg-amber-50 p-2.5 flex flex-wrap items-center justify-between gap-2"
      >
        <p class="text-[11px] text-amber-800 leading-normal">
          The optimizer needs your ship levels, inventory and crafting level, which are not in this plan.
        </p>
        <button
          type="button"
          class="px-2 py-1 text-xs rounded-md bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
          :disabled="store.saveLoading"
          @click="store.loadSave()"
        >
          {{ store.saveLoading ? 'Loading…' : 'Load my save' }}
        </button>
        <p v-if="store.saveError" class="w-full text-[11px] text-red-600">{{ store.saveError }}</p>
      </div>

      <p v-else class="text-[11px] text-gray-400 leading-normal">
        Ship levels, inventory and crafting level come from your save.
        <button
          type="button"
          class="text-blue-600 hover:text-blue-700 disabled:opacity-50"
          :disabled="store.saveLoading"
          @click="store.loadSave()"
        >
          {{ store.saveLoading ? 'Reloading…' : 'Reload it' }}
        </button>
        <span v-if="store.saveError" class="block text-red-600">{{ store.saveError }}</span>
      </p>

      <!-- What to aim for -->
      <section>
        <h4 class="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1.5">
          Legendaries to aim for · H{{ current.visit.visitIndex + 1 }} of {{ current.visitCount }}
        </h4>
        <TargetSelector :model-value="settings.targetIds" label="" @update:model-value="setTargets" />
      </section>

      <!-- What the visit has to spend -->
      <section class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
        <div>
          <label for="humility-optimizer-time" class="block text-xs font-medium text-gray-700">Time on Humility</label>
          <div class="mt-1 flex items-center gap-1.5">
            <input
              id="humility-optimizer-time"
              type="text"
              :value="settings.duration"
              placeholder="e.g. 3d, 36h"
              class="block w-24 px-2 py-1 text-xs border rounded-md focus:outline-none focus:ring-blue-500 focus:border-blue-500"
              :class="timeRejected ? 'border-red-300' : 'border-gray-300'"
              @change="setDuration(($event.target as HTMLInputElement).value)"
            />
            <button
              v-for="preset in DURATION_PRESETS"
              :key="preset"
              type="button"
              class="px-1.5 py-1 text-[11px] rounded-md border"
              :class="
                settings.duration === preset
                  ? 'border-blue-500 bg-blue-50 text-blue-700'
                  : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
              "
              @click="setDuration(preset)"
            >
              {{ preset }}
            </button>
          </div>
          <p class="mt-1 text-[11px] leading-normal" :class="timeRejected ? 'text-red-600' : 'text-gray-400'">
            {{
              timeRejected
                ? 'Enter a duration such as 3d or 36h.'
                : 'The plan keeps the three mission slots busy for at most this long.'
            }}
          </p>
        </div>

        <div>
          <span class="block text-xs font-medium text-gray-700">Effort</span>
          <div class="mt-1 inline-flex rounded-md border border-gray-200 bg-white overflow-hidden" role="group">
            <button
              v-for="level in EFFORT_LEVELS"
              :key="level"
              type="button"
              class="px-2.5 py-1 text-[11px] border-r border-gray-200 last:border-r-0"
              :class="settings.effort === level ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'"
              :aria-pressed="settings.effort === level"
              @click="patch({ effort: level })"
            >
              {{ EFFORT_META[level].label }}
            </button>
          </div>
          <p class="mt-1 text-[11px] text-gray-400 leading-normal">{{ EFFORT_META[settings.effort].hint }}</p>
        </div>

        <div>
          <span class="block text-xs font-medium text-gray-700">Fuel</span>
          <div class="mt-1 inline-flex rounded-md border border-gray-200 bg-white overflow-hidden" role="group">
            <button
              v-for="option in FUEL_OPTIONS"
              :key="option.value"
              type="button"
              class="px-2.5 py-1 text-[11px] border-r border-gray-200 last:border-r-0"
              :class="
                settings.fuelBudget === option.value ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'
              "
              :aria-pressed="settings.fuelBudget === option.value"
              @click="patch({ fuelBudget: option.value })"
            >
              {{ option.label }}
            </button>
          </div>
          <p class="mt-1 text-[11px] text-gray-400 leading-normal">
            <template v-if="settings.fuelBudget === 'banked' && bankedFuel.length === 0">
              The tank holds no fuel for this visit yet. Try Full tank.
            </template>
            <template v-else-if="settings.fuelBudget === 'banked'">
              {{
                stagedLaunch
                  ? 'Uses only the fuel in the tank before the staged missions launch:'
                  : 'Uses only the fuel in the tank at launch:'
              }}
              <span v-for="fuel in bankedFuel" :key="fuel.egg" class="inline-flex items-center gap-0.5 ml-1">
                <img :src="eggIcon(fuel.egg)" class="h-3 w-3" :alt="VIRTUE_EGG_NAMES[fuel.egg]" />
                {{ formatNumber(fuel.amount, 1) }}
              </span>
            </template>
            <template v-else>
              Plans as if your whole {{ formatNumber(tankCapacity, 0) }} tank could be filled for this visit. Staging
              stores the missing fuel in earlier visits.
            </template>
          </p>
        </div>

        <div>
          <label for="humility-optimizer-gems" class="block text-xs font-medium text-gray-700">Total gem budget</label>
          <select
            id="humility-optimizer-gems"
            :value="settings.gemLimit"
            class="mt-1 block pl-2 pr-7 py-1 text-xs border border-gray-300 rounded-md focus:outline-none focus:ring-blue-500 focus:border-blue-500"
            @change="patch({ gemLimit: ($event.target as HTMLSelectElement).value as GemLimit })"
          >
            <option value="plan">What this visit earns</option>
            <option value="unlimited">No limit</option>
          </select>
          <p class="mt-1 text-[11px] text-gray-400 leading-normal">
            <template v-if="settings.gemLimit === 'unlimited'">
              The ships may cost any amount, however long it takes to earn.
            </template>
            <template v-else-if="timeInvalid">
              All ships together cost at most what the visit earns in its time on Humility.
            </template>
            <template v-else>
              All ships together cost at most {{ formatNumber(earnedGems, 1) }} gems, what the visit earns in its time
              on Humility.
            </template>
          </p>
        </div>

        <label
          v-if="store.player"
          class="sm:col-span-2 flex items-center gap-2 text-xs text-gray-600 cursor-pointer select-none"
        >
          <input
            type="checkbox"
            class="h-3.5 w-3.5 rounded text-blue-600 border-gray-300"
            :checked="settings.capCrafting"
            @change="patch({ capCrafting: ($event.target as HTMLInputElement).checked })"
          />
          Keep crafting within my golden eggs ({{ formatNumber(store.player.goldenEggs, 1) }})
        </label>

        <OptimizerScheduleSettings class="sm:col-span-2" compact :model-value="settings" @update:model-value="patch" />
      </section>

      <!-- The answer -->
      <section class="rounded-md border border-gray-200 bg-white p-3">
        <p v-if="!store.player" class="text-xs text-gray-400">Load your save to find a ship set.</p>
        <p v-else-if="settings.targetIds.length === 0" class="text-xs text-gray-400">
          Pick at least one artifact above to find the best ship set for it.
        </p>
        <p v-else-if="timeInvalid" class="text-xs text-gray-400">Enter the time on Humility to find a ship set.</p>
        <p v-else-if="scheduleInvalid" class="text-xs text-gray-400">
          Enter the time left in the 2× mission capacity event to find a ship set.
        </p>
        <p v-else-if="error" class="text-xs text-red-600">Could not compute a ship set: {{ error }}</p>
        <p v-else-if="!shown && computing" role="status" class="flex items-center gap-2 text-xs text-gray-500">
          <InlineSpinner class="h-4 w-4 text-gray-400" />
          Finding the best ship set…
        </p>
        <p v-else-if="!shown" class="text-xs text-gray-400">No ship set yet.</p>

        <div v-else class="relative">
          <div class="space-y-3" :class="stale ? 'opacity-40 pointer-events-none transition-opacity' : ''">
            <p v-if="totalShips === 0" class="text-xs text-gray-500">
              No ship set fits these budgets. Try more time, a full tank, or no gem limit.
            </p>

            <template v-else-if="view && projected">
              <div class="flex flex-wrap items-end gap-x-3 gap-y-1">
                <span class="text-2xl font-bold text-green-700 leading-none">
                  {{ formatProbabilityForDisplay(shown.solution.jointProbability) }}
                </span>
                <span class="text-xs text-gray-600 pb-0.5">
                  <template v-if="view.targets.length === 1">
                    chance of a legendary {{ view.targets[0].name }}
                  </template>
                  <template v-else>joint chance of all {{ view.targets.length }} legendaries</template>
                </span>
              </div>

              <ul v-if="view.targets.length > 1" class="flex flex-wrap gap-x-3 gap-y-1">
                <li
                  v-for="target in view.targets"
                  :key="target.nodeId"
                  class="flex items-center gap-1 text-[11px] text-gray-600"
                >
                  <img :src="target.iconUrl" class="h-4 w-4" alt="" />
                  {{ target.name }}
                  <span class="font-semibold text-green-700">
                    {{ formatProbabilityForDisplay(target.perTarget.bestProbability) }}
                  </span>
                </li>
              </ul>

              <!-- Shown here instead of in the breakdown's card, because this is what staging puts in the plan. -->
              <OptimizerLaunchPlan
                class="text-sm"
                :solution="shown.solution"
                heading-class="text-[10px] font-bold uppercase tracking-widest text-gray-400"
              />

              <dl class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                <div class="rounded bg-gray-50 px-2 py-1.5">
                  <dt class="text-gray-400">Ships</dt>
                  <dd class="font-semibold text-gray-800">{{ totalShips }}</dd>
                </div>
                <div class="rounded bg-gray-50 px-2 py-1.5">
                  <dt class="text-gray-400">Busiest slot</dt>
                  <dd class="font-semibold text-gray-800">
                    {{ formatDuration(projected.makespanSeconds) }}
                    <span class="font-normal text-gray-400">of {{ formatDuration(shown.timeSeconds) }}</span>
                  </dd>
                </div>
                <div class="rounded bg-gray-50 px-2 py-1.5">
                  <dt class="text-gray-400">Ship cost</dt>
                  <dd class="font-semibold text-gray-800">{{ formatNumber(projected.gemCost, 1) }} gems</dd>
                </div>
                <div class="rounded bg-gray-50 px-2 py-1.5">
                  <dt class="text-gray-400">Fuel</dt>
                  <dd class="font-semibold text-gray-800 flex flex-wrap gap-x-2">
                    <span v-for="fuel in fuelNeeds" :key="fuel.egg" class="inline-flex items-center gap-0.5">
                      <img :src="eggIcon(fuel.egg)" class="h-3 w-3" :alt="VIRTUE_EGG_NAMES[fuel.egg]" />
                      {{ formatNumber(fuel.amount, 1) }}
                    </span>
                    <span v-if="fuelNeeds.length === 0" class="font-normal text-gray-400">Humility only</span>
                  </dd>
                </div>
              </dl>

              <p v-if="fuelOverflow > 0" class="text-[11px] text-red-600 leading-normal">
                This ship set needs {{ formatNumber(fuelToStoreTotal, 1) }} more fuel than is banked, but the tank only
                has room for {{ formatNumber(current.tankFree, 1) }}.
                <template v-if="settings.fuelBudget === 'full-tank'">
                  Full tank plans for the whole tank, but part of yours holds fuel these ships do not use.
                </template>
                Make room in the Tank tab, shorten the time on Humility, or switch to Banked fuel.
              </p>
              <p v-else-if="fuelToStore.length > 0" class="text-[11px] text-amber-700 leading-normal">
                {{ inPlan ? 'Stored for this launch:' : 'Not in the tank yet:' }}
                <span v-for="fuel in fuelToStore" :key="fuel.egg" class="inline-flex items-center gap-0.5 mr-1.5">
                  <img :src="eggIcon(fuel.egg)" class="h-3 w-3" :alt="VIRTUE_EGG_NAMES[fuel.egg]" />
                  {{ formatNumber(fuel.amount, 1) }}
                </span>
                <template v-if="inPlan">Staging stored it in earlier visits to those eggs.</template>
                <template v-else>
                  Staging stores it in earlier visits to those eggs, and adds visits where they are needed.
                </template>
              </p>

              <p v-if="current.visit.visitIndex > 0" class="text-[11px] text-gray-400 leading-normal">
                Drops and crafts from earlier Humility visits are not counted, so this ship set may be more than you
                still need.
              </p>

              <!-- Staging -->
              <div class="border-t border-gray-100 pt-3 space-y-2">
                <p v-if="saving?.withEarningsSet !== undefined" class="text-[11px] text-gray-600 leading-normal">
                  On the ELR set, earning the gems for these ships takes {{ formatDuration(saving.seconds) }} longer
                  than their flights. On the earnings set, it
                  {{
                    saving.withEarningsSet > 0
                      ? `takes ${formatDuration(saving.withEarningsSet)} longer`
                      : 'is done in time'
                  }}.
                  <label class="ml-1 inline-flex items-center gap-1 cursor-pointer">
                    <input v-model="swapSet" type="checkbox" class="h-3 w-3 rounded text-blue-600 border-gray-300" />
                    Swap to the earnings set for the launch
                  </label>
                </p>
                <p v-else-if="saving && saving.seconds >= 60" class="text-[11px] text-gray-600">
                  Earning the gems for these ships takes {{ formatDuration(saving.seconds) }} longer than their flights,
                  so the visit lasts that much longer.
                </p>

                <div class="flex flex-wrap items-center gap-2">
                  <span
                    v-if="inPlan"
                    class="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-md border border-green-200 bg-green-50 text-green-700"
                  >
                    ✓ Staged in the plan
                  </span>
                  <button
                    v-else
                    type="button"
                    class="px-3 py-1.5 text-xs font-medium rounded-md text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed"
                    :disabled="staging || stale || fuelOverflow > 0"
                    @click="stage"
                  >
                    {{ staging ? 'Staging…' : stagedLaunch ? 'Restage with this ship set' : 'Stage into plan' }}
                  </button>
                  <span v-if="stagedLaunch && !inPlan && fuelOverflow === 0" class="text-[11px] text-amber-700">
                    The plan has a different result staged for this visit. Restaging replaces it.
                  </span>
                  <span v-else-if="inPlan" class="text-[11px] text-gray-500">
                    The launch, its fuel and the wait for the ships are in the action history.
                  </span>
                </div>
                <p v-if="stageError" class="text-[11px] text-red-600">{{ stageError }}</p>
                <p v-if="inPlan && missionsStore.drift.length > 0" class="text-[11px] text-red-600 leading-normal">
                  The optimizer and this planner disagree on how much fuel these ships burn from
                  {{ missionsStore.drift.map(d => VIRTUE_EGG_NAMES[d.egg]).join(', ') }}. The plan uses this planner's
                  amounts.
                </p>
              </div>

              <details class="border-t border-gray-100 pt-2">
                <summary class="text-[11px] font-medium text-blue-600 hover:text-blue-700 cursor-pointer select-none">
                  Full breakdown: odds, crafts and expected drops
                </summary>
                <div class="mt-2">
                  <OptimizerSolutionCard
                    :solution="shown.solution"
                    :max-wait-time-seconds="shown.timeSeconds"
                    :has-inventory="true"
                    :golden-egg-balance="shown.player.goldenEggs"
                    :targets="view.targets"
                    :plan-cost="view.planCost"
                    :over-provisioned="current.visit.visitIndex > 0"
                    :show-launch-plan="false"
                  />
                </div>
              </details>
            </template>
          </div>

          <div v-if="stale && computing" role="status" class="absolute inset-0 flex items-start justify-center pt-6">
            <InlineSpinner class="h-6 w-6 text-gray-500" />
            <span class="sr-only">Finding the best ship set…</span>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';

import { fuelTankSizes, iconURL } from 'lib';
import { finalizeSolutions, formatProbabilityForDisplay, solutionView } from 'lib/mission-optimizer';
import { createOptimizerClient, type OptimizerClient } from 'lib/mission-optimizer/optimizer-client';
import { EFFORT_LEVELS, EFFORT_META } from 'lib/mission-optimizer/effort';
import { gemBudgetFor, PlanSaveError } from 'lib/mission-optimizer/plan/read';
import { projectSolvedVisit } from 'lib/mission-optimizer/plan/write';
import { NON_HUMILITY_EGG_IDS } from 'lib/mission-optimizer/plan/schema';
import { scheduleArgsOf } from 'lib/mission-optimizer/schedule-settings';
import { getSimulationContext } from 'lib/planners/engine/adapter';
import { fuelForLaunches } from 'lib/planners/rockets/launches';
import InlineSpinner from 'ui/components/planners/InlineSpinner.vue';
import OptimizerLaunchPlan from 'ui/components/mission-optimizer/OptimizerLaunchPlan.vue';
import OptimizerScheduleSettings from 'ui/components/mission-optimizer/OptimizerScheduleSettings.vue';
import OptimizerSolutionCard from 'ui/components/mission-optimizer/OptimizerSolutionCard.vue';
import TargetSelector from 'ui/components/mission-optimizer/TargetSelector.vue';

import { useActionsStore } from '@/stores/actions';
import { useHumilityMissionsStore } from '@/stores/humilityMissions';
import { useHumilityOptimizerStore } from '@/stores/humilityOptimizer';
import { useInitialStateStore } from '@/stores/initialState';
import { formatDuration, formatNumber } from '@/lib/format';
import { resolveLaunches } from '@/lib/humilityMissions';
import { humilitySourceTag, previewLaunchDurations } from '@/lib/humilityMissionsStage';
import {
  currentHumilityVisit,
  durationSeconds,
  gemBudgetToAsk,
  type CurrentVisit,
  type FuelBudget,
  type GemLimit,
  type OptimizerVisitSettings,
} from '@/lib/humilityOptimizer';
import { buildRequest } from '@/lib/humilityOptimizerEngine';
import { VIRTUE_EGG_NAMES, type LaunchMissionEntry, type VirtueEgg } from '@/types';

const DURATION_PRESETS = ['1d', '3d', '7d', '14d'];
const FUEL_OPTIONS: { value: FuelBudget; label: string }[] = [
  { value: 'banked', label: 'Banked fuel' },
  { value: 'full-tank', label: 'Full tank' },
];

const store = useHumilityOptimizerStore();
const actionsStore = useActionsStore();
const initialStateStore = useInitialStateStore();
const missionsStore = useHumilityMissionsStore();

// Relative. Keeps rounding in the fuel totals from reading as a shortfall or an overflow.
const FUEL_ROUNDING = 1e-9;

const eggIcon = (egg: VirtueEgg) => iconURL(`egginc/egg_${egg}.png`, 64);

// ---------------------------------------------------------------------------
// The visit and what it is being solved for
// ---------------------------------------------------------------------------

const reading = computed<{ current: CurrentVisit | null; error: string }>(() => {
  try {
    const current = currentHumilityVisit(
      actionsStore.actions,
      actionsStore.actionsBeforeInsertion,
      initialStateStore.epicResearchLevels
    );
    return { current, error: '' };
  } catch (err) {
    if (!(err instanceof PlanSaveError)) throw err;
    return { current: null, error: `The optimizer cannot read this plan: ${err.message}` };
  }
});
const current = computed(() => reading.value.current);
const visitError = computed(() => reading.value.error);

const settings = computed<OptimizerVisitSettings | null>(() =>
  current.value ? store.settingsFor(current.value.visit) : null
);

function patch(change: Partial<OptimizerVisitSettings>) {
  if (current.value) store.update(current.value.visit, change);
}
const setTargets = (targetIds: string[]) => patch({ targetIds });
const setDuration = (duration: string) => patch({ duration: duration.trim() });

const timeSeconds = computed(() => (settings.value ? durationSeconds(settings.value.duration) : NaN));
const timeInvalid = computed(() => !Number.isFinite(timeSeconds.value));
// An empty field is not an error yet.
const timeRejected = computed(() => timeInvalid.value && (settings.value?.duration ?? '') !== '');

const bankedFuel = computed(() => {
  const visit = current.value?.visit;
  if (!visit) return [];
  return NON_HUMILITY_EGG_IDS.map(([egg, id]) => ({ egg, amount: visit.fuelByEgg.get(id) ?? 0 })).filter(
    fuel => fuel.amount > 0
  );
});
const tankCapacity = computed(() => fuelTankSizes[current.value?.visit.tankLevel ?? 0] ?? 0);
const earnedGems = computed(() => (current.value ? gemBudgetFor(current.value.visit, timeSeconds.value) : NaN));

// ---------------------------------------------------------------------------
// Solving
// ---------------------------------------------------------------------------

// The inputs as a string, because every plan edit rebuilds the visit and only a changed value should start a solve. The
// gem budget is added below.
const question = computed(() => {
  const visit = current.value?.visit;
  const asked = settings.value;
  if (!visit || !asked || !store.player) return '';
  return JSON.stringify({
    visit: visit.visitId,
    settings: asked,
    // A full tank is solved for the tank's size, so what it holds does not matter.
    fuel: asked.fuelBudget === 'banked' ? [...visit.fuelByEgg] : null,
    tank: visit.tankLevel,
    ftl: visit.epicResearchFTLLevel,
    zerog: visit.epicResearchZerogLevel,
    save: store.playerRevision,
  });
});
const gemBudget = computed(() => {
  const answered = store.solved?.question === question.value ? store.solved : undefined;
  return gemBudgetToAsk(earnedGems.value, answered);
});
const questionKey = computed(() =>
  question.value === '' ? '' : `${question.value}|${settings.value?.gemLimit === 'plan' ? gemBudget.value : ''}`
);
// Only the event's time left can be invalid. The other schedule settings are clamped.
const scheduleInvalid = computed(() => settings.value !== null && scheduleArgsOf(settings.value) === null);
const posed = computed(
  () =>
    questionKey.value !== '' &&
    !timeInvalid.value &&
    !scheduleInvalid.value &&
    (settings.value?.targetIds.length ?? 0) > 0
);

const computing = ref(false);
const error = ref('');

// Created on the first solve, so that opening the panel starts no worker.
let client: OptimizerClient | null = null;
// Goes up whenever a running solve is out of date, so its result is dropped.
let generation = 0;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;

async function solve() {
  const mine = ++generation;
  const visit = current.value?.visit;
  const asked = settings.value;
  const player = store.player;
  const asking = question.value;
  const key = questionKey.value;
  if (!visit || !asked || !player) {
    computing.value = false;
    return;
  }
  try {
    const request = buildRequest(visit, asked, player, gemBudget.value);
    if (!request) return;
    const solutions = await (client ??= createOptimizerClient()).run(request.input);
    if (mine !== generation) return;
    if (solutions === null) return; // superseded, or the client was terminated
    const [solution] = finalizeSolutions(solutions, request.input.recipeDag);
    if (!solution) throw new Error('the optimizer returned no plan');
    store.solved = {
      visitId: visit.visitId,
      question: asking,
      key,
      solution,
      timeSeconds: request.timeSeconds,
      gemBudget: request.gemBudget,
      gemCost: projectSolvedVisit({ visit, solution }).gemCost,
      earned: request.gemBudget,
      player,
    };
  } catch (err) {
    if (mine !== generation) return;
    error.value = err instanceof Error ? err.message : String(err);
    store.solved = null;
  } finally {
    if (mine === generation) computing.value = false;
  }
}

watch(
  [questionKey, posed],
  () => {
    ++generation;
    clearTimeout(debounceTimer);
    error.value = '';
    // The store may still hold the answer from before the panel was unmounted.
    computing.value = posed.value && store.solved?.key !== questionKey.value;
    if (computing.value) debounceTimer = setTimeout(solve, 250);
    if (posed.value && current.value) store.pin(current.value.visit);
  },
  { immediate: true }
);

onUnmounted(() => {
  ++generation;
  clearTimeout(debounceTimer);
  client?.terminate();
});

// The last answer for this visit, shown dimmed while a newer question is being solved.
const shown = computed(() => {
  const solved = store.solved;
  return posed.value && solved && solved.visitId === current.value?.visit.visitId ? solved : null;
});
const stale = computed(() => shown.value !== null && shown.value.key !== questionKey.value);

const view = computed(() => (shown.value ? solutionView(shown.value.solution, shown.value.player.inventory) : null));

const projected = computed(() => {
  const visit = current.value?.visit;
  return visit && shown.value ? projectSolvedVisit({ visit, solution: shown.value.solution }) : null;
});
const launches = computed(() => (projected.value ? resolveLaunches(projected.value) : []));
const totalShips = computed(() => launches.value.reduce((sum, launch) => sum + launch.count, 0));

// From this planner's fuel table, which is what the plan charges.
const fuelNeeds = computed(() => {
  const required = fuelForLaunches(launches.value);
  return NON_HUMILITY_EGG_IDS.map(([egg]) => ({ egg, amount: required[egg] })).filter(fuel => fuel.amount > 0);
});
const fuelToStore = computed(() => {
  const visit = current.value?.visit;
  if (!visit) return [];
  const banked = new Map(NON_HUMILITY_EGG_IDS.map(([egg, id]) => [egg, visit.fuelByEgg.get(id) ?? 0]));
  return fuelNeeds.value
    .map(need => ({ egg: need.egg, need: need.amount, amount: need.amount - (banked.get(need.egg) ?? 0) }))
    .filter(fuel => fuel.amount > fuel.need * FUEL_ROUNDING);
});

const fuelToStoreTotal = computed(() => fuelToStore.value.reduce((sum, fuel) => sum + fuel.amount, 0));
// How far the missing fuel exceeds the room in the tank. Staging would fail then, so the panel says why and disables
// it.
const fuelOverflow = computed(() => {
  const free = current.value?.tankFree ?? 0;
  const over = fuelToStoreTotal.value - free;
  return over > fuelToStoreTotal.value * FUEL_ROUNDING ? over : 0;
});

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

// How many seconds past the makespan the visit has to last to earn the gems for these ships: on the plan's artifact set
// and, if a swap would shorten that, on the earnings set.
const saving = computed(() => {
  if (!projected.value || totalShips.value === 0) return null;
  try {
    const durations = previewLaunchDurations(actionsStore.actions, projected.value, getSimulationContext());
    if (!durations) return null;
    const beyond = (seconds: number) => Math.max(0, seconds - projected.value!.makespanSeconds);
    const seconds = beyond(durations.seconds);
    const swapped = durations.withEarningsSet === undefined ? seconds : beyond(durations.withEarningsSet);
    return { seconds, withEarningsSet: swapped < seconds ? swapped : undefined };
  } catch {
    return null;
  }
});

// The player's choice, or null until they make one. By default the swap is on whenever it is faster.
const swapChoice = ref<boolean | null>(null);
const swapSet = computed({
  get: () => swapChoice.value ?? saving.value?.withEarningsSet !== undefined,
  set: value => {
    swapChoice.value = value;
  },
});
watch(
  () => current.value?.visit.visitId,
  () => {
    swapChoice.value = null;
  }
);

const stagedLaunch = computed(() => {
  const visit = current.value?.visit;
  if (!visit) return null;
  const tag = humilitySourceTag(visit.visitId);
  for (const action of actionsStore.actions) {
    if (action.sourceTag === tag && action.type === 'launch_missions') return action;
  }
  return null;
});

/** The launches as a string that does not depend on their order. */
function launchSignature(missions: readonly LaunchMissionEntry[]): string {
  return missions
    .map(m => `${m.ship}|${m.duration}|${m.targetAfxId ?? ''}|${m.doubled ? 2 : 1}|${m.count}`)
    .sort()
    .join(',');
}

// Whether the plan already has this answer staged. The same ships can answer two questions, for example at different
// efforts, and then only the wait after the launch differs. So an answer staged in this session must match on its key
// too.
const inPlan = computed(() => {
  const visit = current.value?.visit;
  if (!visit || !shown.value || !stagedLaunch.value || launches.value.length === 0) return false;
  if (launchSignature(stagedLaunch.value.payload.missions) !== launchSignature(launches.value)) return false;
  const staged = store.stagedAnswers[visit.visitId];
  return !staged || (staged.key === shown.value.key && staged.swap === swapSet.value);
});

const staging = ref(false);
const stageError = ref('');
watch(questionKey, () => {
  stageError.value = '';
});

async function stage() {
  if (!projected.value || !shown.value || staging.value) return;
  staging.value = true;
  stageError.value = '';
  try {
    const swap = swapSet.value;
    const { visitId, key } = shown.value;
    await missionsStore.stage(projected.value, { equipEarningsSet: swap });
    store.stagedAnswers[visitId] = { key, swap };
    // Staging can change the visit's earnings without making this answer out of date. See `gemBudgetToAsk`.
    if (store.solved?.key === key) store.solved = { ...store.solved, earned: earnedGems.value };
  } catch (err) {
    stageError.value = (err as Error).message;
  } finally {
    staging.value = false;
  }
}
</script>
