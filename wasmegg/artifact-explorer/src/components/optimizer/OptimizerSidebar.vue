<template>
  <div class="space-y-5">
    <section>
      <h3 class="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">Player data</h3>
      <player-id-form :player-id="playerId" @submit="$emit('submitPlayerId', $event)" />
      <div class="flex items-center gap-1.5 text-xs">
        <span class="h-2 w-2 rounded-full flex-shrink-0" :class="hasPlayerData ? 'bg-green-500' : 'bg-gray-300'"></span>
        <span :class="hasPlayerData ? 'text-gray-600' : 'text-gray-400'">
          {{ hasPlayerData ? 'Save loaded' : 'No save loaded. Using manual settings.' }}
        </span>
      </div>
    </section>

    <section>
      <h3 class="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">Constraints</h3>
      <div class="space-y-3">
        <div>
          <label for="waitTimeInput" class="block text-sm text-gray-700">Time budget</label>
          <base-input
            id="waitTimeInput"
            :model-value="waitTimeDraft"
            type="text"
            name="waitTimeInput"
            class="mt-1 appearance-none block w-full px-3 py-1.5 border border-gray-300 rounded-md shadow-sm placeholder-gray-400 focus:outline-none focus:ring-blue-500 focus:border-blue-500 sm:text-sm"
            placeholder="e.g. 30, 12d12h, 10h5m"
            @update:model-value="onWaitTimeInput"
            @blur="onWaitTimeBlur"
          />
          <p v-if="timeBudgetInvalid" class="mt-1 text-xs text-red-500">
            Enter a positive duration, such as 30 (days), 12d12h or 10h5m.
          </p>
          <p v-else class="mt-1 text-xs text-gray-400">The longest the plan may take. A bare number is days.</p>
        </div>

        <div>
          <span class="text-sm text-gray-600">Effort</span>
          <div
            ref="effortTrack"
            role="slider"
            tabindex="0"
            aria-label="Effort"
            :aria-valuemin="0"
            :aria-valuemax="EFFORT_LEVELS.length - 1"
            :aria-valuenow="effortIndex"
            :aria-valuetext="EFFORT_META[missionFilters.effort].label"
            class="relative mt-2 h-6 cursor-pointer select-none touch-none focus:outline-none"
            @pointerdown="onTrackPointerDown"
            @pointermove="onTrackPointerMove"
            @pointerup="onTrackPointerUp"
            @pointercancel="onTrackPointerUp"
            @keydown="onTrackKeydown"
          >
            <div ref="effortRail" class="absolute inset-x-2 top-1/2 h-0.5 -translate-y-1/2 rounded-full bg-gray-200">
              <div
                class="absolute left-0 top-0 h-full rounded-full bg-green-500"
                :style="{ width: `${(effortIndex / (EFFORT_LEVELS.length - 1)) * 100}%` }"
              ></div>
              <span
                v-for="(lvl, i) in EFFORT_LEVELS"
                :key="lvl"
                class="absolute top-1/2 rounded-full border-2 -translate-x-1/2 -translate-y-1/2 transition-all"
                :class="[
                  i === effortIndex
                    ? 'h-4 w-4 border-green-600 bg-white shadow ring-1 ring-green-600/20'
                    : i < effortIndex
                      ? 'h-3 w-3 border-green-500 bg-green-500'
                      : 'h-3 w-3 border-gray-300 bg-white',
                ]"
                :style="{ left: `${(i / (EFFORT_LEVELS.length - 1)) * 100}%` }"
              ></span>
            </div>
          </div>
          <div class="mt-1 flex items-baseline justify-between">
            <span
              v-for="lvl in EFFORT_LEVELS"
              :key="'lbl-' + lvl"
              :class="lvl === missionFilters.effort ? 'text-sm font-bold text-gray-900' : 'text-[11px] text-gray-400'"
              >{{ EFFORT_META[lvl].short }}</span
            >
          </div>
          <p class="mt-1 text-xs text-gray-400">{{ EFFORT_META[missionFilters.effort].hint }}</p>
        </div>

        <optimizer-schedule-settings :model-value="missionFilters" @update:model-value="setScheduleSettings" />

        <div>
          <label for="gemCostMode" class="block text-sm text-gray-600">Total gem budget</label>
          <select
            id="gemCostMode"
            :value="gemCostMode"
            class="mt-1 block w-full pl-3 pr-8 py-1.5 sm:text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-blue-500 focus:border-blue-500"
            @change="onGemModeChange"
          >
            <option value="unlimited">Unlimited</option>
            <option value="custom">Set a budget</option>
          </select>
          <div v-if="gemCostMode !== 'unlimited'" class="mt-1 flex items-center gap-2">
            <input
              type="text"
              aria-label="Total gem budget"
              :value="gemCostInput"
              placeholder="e.g. 10S"
              class="block w-24 sm:text-sm rounded-md focus:outline-none focus:ring-blue-500 focus:border-blue-500 px-2 py-1 border border-gray-300 disabled:bg-gray-50 disabled:text-gray-400"
              @input="setGemCostInput(($event.target as HTMLInputElement).value)"
              @blur="normalizeGemCostDraft"
            />
            <span class="text-xs text-gray-500">gems</span>
          </div>
          <p v-if="gemCostInvalid" class="mt-1 text-xs text-red-500">Enter an amount of 0 or more, such as 10S.</p>
          <p v-else-if="gemCostMode === 'custom'" class="mt-1 text-xs text-gray-400">
            All launches together cost at most this many gems. 10S is 10 septillion.
          </p>
        </div>

        <div>
          <label class="flex items-center gap-2 text-sm text-gray-600 cursor-pointer select-none">
            <input
              type="checkbox"
              class="h-4 w-4 text-green-600 border-gray-300 rounded focus:ring-green-500"
              :checked="missionFilters.maxGoldenEggCostEnabled"
              @change="setMaxGoldenEggCostEnabled(($event.target as HTMLInputElement).checked)"
            />
            Maximum crafting cost
          </label>
          <div class="mt-1 flex items-center gap-2">
            <input
              type="text"
              aria-label="Maximum crafting cost in golden eggs"
              :disabled="!missionFilters.maxGoldenEggCostEnabled"
              :value="craftingCostInput"
              placeholder="e.g. 25M"
              class="block w-24 sm:text-sm rounded-md focus:outline-none focus:ring-blue-500 focus:border-blue-500 px-2 py-1 border border-gray-300 disabled:bg-gray-50 disabled:text-gray-400"
              @input="setCraftingCostInput(($event.target as HTMLInputElement).value)"
              @blur="normalizeCraftingCostDraft"
            />
            <!-- Decorative: the input's aria-label names the unit. -->
            <base-icon
              icon-rel-path="egginc-extras/icon_golden_egg.png"
              :size="64"
              class="h-4 w-4"
              aria-hidden="true"
            />
          </div>
          <p v-if="craftingCostInvalid" class="mt-1 text-xs text-red-500">Enter an amount of 0 or more, such as 25M.</p>
          <p v-else-if="missionFilters.maxGoldenEggCostEnabled" class="mt-1 text-xs text-gray-400">
            The plan's crafts cost at most this many golden eggs, at your current crafting prices.
          </p>
          <p v-else-if="playerGoldenEggs !== null" class="mt-1 text-xs text-gray-400">
            No limit while this is off. Loading a save fills in your golden egg balance.
          </p>
        </div>

        <label class="flex items-center gap-2 text-sm text-gray-600 cursor-pointer select-none">
          <input
            id="sidebar_show_nodata"
            v-model="config.showNodata"
            type="checkbox"
            class="h-4 w-4 text-green-600 border-gray-300 rounded focus:ring-green-500"
          />
          Show targets with insufficient data
        </label>
      </div>
    </section>

    <section>
      <h3 class="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-1">Settings</h3>
      <p class="text-xs text-gray-400 mb-1">
        Values marked Save come from your save. Tick Override to type your own instead. Values marked Manual have no
        save value, so type them yourself.
      </p>
      <div class="divide-y divide-gray-100">
        <optimizer-setting-row
          label="Crafting level"
          :has-save="playerCraftingLevel !== null"
          :overridden="overrides.craftingLevel"
          :save-value="playerCraftingLevel"
          :manual-value="extras.craftingLevel"
          :min="0"
          :max="30"
          max-label="/ 30"
          @update:overridden="setOverrideCraftingLevel"
          @update:manual="setCraftingLevel"
        />
        <optimizer-setting-row
          label="Previous crafts"
          :has-save="playerPreviousCrafts !== null"
          :overridden="overrides.previousCrafts"
          :save-value="playerPreviousCrafts"
          :save-entries="previousCraftEntries"
          :manual-value="extras.previousCrafts"
          :min="0"
          hint="One count, used for every artifact you're planning."
          @update:overridden="setOverridePreviousCrafts"
          @update:manual="setPreviousCraftCount"
        />
        <!-- The per-egg budget replaces the tank's capacity. The level still sets the fueling rate. -->
        <div :class="perEggBudget ? 'opacity-40 pointer-events-none' : ''">
          <optimizer-setting-row
            label="Fuel tank level"
            :has-save="playerTankLevel !== null"
            :overridden="overrides.tankLevel"
            :save-value="playerTankLevel"
            :manual-value="extras.tankLevel"
            :min="0"
            :max="maxTankLevel"
            :max-label="`/ ${maxTankLevel}`"
            :capacity="tankCapacityLabel"
            @update:overridden="setOverrideTankLevel"
            @update:manual="setTankLevel"
          />
        </div>
        <div v-if="canBudgetPerEgg" class="py-2">
          <label class="flex items-start gap-2 text-sm select-none text-gray-600 cursor-pointer">
            <input
              type="checkbox"
              class="mt-0.5 h-4 w-4 shrink-0 text-green-600 border-gray-300 rounded focus:ring-green-500"
              :checked="perEggBudget"
              @change="setFuelFromTankContents(($event.target as HTMLInputElement).checked)"
            />
            <span>Only use fuel already in your tank</span>
          </label>
          <ul v-if="perEggBudget" class="mt-2 pl-6 space-y-0.5">
            <li v-for="entry of perEggBudgetEntries" :key="'tank-' + entry.egg" class="flex items-center text-xs">
              <base-icon :icon-rel-path="entry.icon" :size="64" class="h-4 w-4 mr-1"></base-icon>
              <span class="text-gray-500">{{ entry.name }}</span>
              <span class="ml-auto tabular-nums" :class="entry.empty ? 'text-red-500' : 'text-gray-700'">
                {{ entry.amount }}
              </span>
            </li>
          </ul>
        </div>
        <optimizer-setting-row
          label="FTL Drive Upgrades"
          :has-save="sourceFTLLevel !== null"
          :overridden="overrides.epicResearchFTLLevel"
          :save-value="sourceFTLLevel"
          :manual-value="config.epicResearchFTLLevel"
          :min="0"
          :max="60"
          max-label="/ 60"
          @update:overridden="setOverrideFTL"
          @update:manual="setEpicResearchFTLLevel"
        />
        <optimizer-setting-row
          label="Zero-g Quantum Containment"
          :has-save="sourceZerogLevel !== null"
          :overridden="overrides.epicResearchZerogLevel"
          :save-value="sourceZerogLevel"
          :manual-value="config.epicResearchZerogLevel"
          :min="0"
          :max="10"
          max-label="/ 10"
          @update:overridden="setOverrideZerog"
          @update:manual="setEpicResearchZerogLevel"
        />
      </div>
    </section>

    <section>
      <h3 class="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">Ships</h3>
      <div class="text-sm text-gray-600 mb-2">
        The optimizer may launch {{ shipsVisibleCount }} of {{ totalShips }} ships.
      </div>
      <button
        type="button"
        class="w-full flex items-center justify-center px-3 py-1.5 border border-gray-300 shadow-sm text-sm rounded-md text-gray-600 bg-gray-100 hover:bg-gray-200 focus:outline-none"
        @click="openPlayerOverridesModal"
      >
        Edit ships…
      </button>
    </section>

    <loot-data-credit />
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, ref, watch } from 'vue';

import {
  eggIconPath,
  eggName,
  formatDuration,
  ei,
  formatEIValue,
  fuelTankSizes,
  getArtifactTierPropsFromId,
  isDurationNormalizable,
  parseDurationDays,
  spaceshipList,
} from 'lib';
import BaseIcon from 'ui/components/BaseIcon.vue';
import BaseInput from 'ui/components/BaseInput.vue';
import PlayerIdForm from 'ui/components/PlayerIdForm.vue';
import LootDataCredit from '@/components/LootDataCredit.vue';
import OptimizerScheduleSettings from 'ui/components/mission-optimizer/OptimizerScheduleSettings.vue';
import OptimizerSettingRow from './OptimizerSettingRow.vue';

import {
  config,
  currentOptimizerArtifactIds,
  gemCostMode,
  gemCostInput,
  gemCostInvalid,
  craftingCostInput,
  craftingCostInvalid,
  setGemCostMode,
  setGemCostInput,
  setCraftingCostInput,
  normalizeGemCostDraft,
  normalizeCraftingCostDraft,
  effectiveConfig,
  effectiveFuelByEggCapacity,
  effectiveFuelTankCapacity,
  extras,
  missionFilters,
  openPlayerOverridesModal,
  overrides,
  playerCraftingLevel,
  playerGoldenEggs,
  playerPreviousCrafts,
  playerPreviousCraftsByArtifact,
  playerShipsConfig,
  playerTankFuels,
  playerTankLevel,
  setCraftingLevel,
  setEffort,
  setEpicResearchFTLLevel,
  setEpicResearchZerogLevel,
  setFuelFromTankContents,
  setMaxGoldenEggCostEnabled,
  setOverrideCraftingLevel,
  setOverrideFTL,
  setOverridePreviousCrafts,
  setOverrideTankLevel,
  setOverrideZerog,
  setPreviousCraftCount,
  setScheduleSettings,
  setTankLevel,
  type GemCostMode,
} from '@/store';
import { EFFORT_LEVELS, EFFORT_META } from 'lib/mission-optimizer/effort';

export default defineComponent({
  components: {
    BaseIcon,
    BaseInput,
    PlayerIdForm,
    LootDataCredit,
    OptimizerScheduleSettings,
    OptimizerSettingRow,
  },
  props: {
    playerId: { type: String, default: '' },
    waitTimeDays: { type: String, required: true },
    timeBudgetInvalid: { type: Boolean, default: false },
  },
  emits: {
    submitPlayerId: (_id: string) => true,
    'update:waitTimeDays': (_days: string) => true,
  },
  setup(props, { emit }) {
    const waitTimeDraft = ref(props.waitTimeDays);
    watch(
      () => props.waitTimeDays,
      v => {
        waitTimeDraft.value = v;
      }
    );

    function onWaitTimeInput(value: string) {
      waitTimeDraft.value = value;
      emit('update:waitTimeDays', value);
    }

    function onWaitTimeBlur() {
      if (!isDurationNormalizable(waitTimeDraft.value)) {
        // Invalid, or so long that it would be rewritten as '>100yr', which does not parse. Keep it as typed.
        return;
      }
      const normalized = formatDuration(parseDurationDays(waitTimeDraft.value), true);
      waitTimeDraft.value = normalized;
      emit('update:waitTimeDays', normalized);
    }

    const maxTankLevel = fuelTankSizes.length - 1;
    const hasPlayerData = computed(() => !!playerShipsConfig.value);

    const previousCraftEntries = computed(() =>
      currentOptimizerArtifactIds.value
        .filter(id => playerPreviousCraftsByArtifact.value.has(id))
        .map(id => ({
          id,
          label: getArtifactTierPropsFromId(id).name,
          value: playerPreviousCraftsByArtifact.value.get(id)!,
        }))
    );

    const sourceFTLLevel = computed(() => playerShipsConfig.value?.epicResearchFTLLevel ?? null);
    const sourceZerogLevel = computed(() => playerShipsConfig.value?.epicResearchZerogLevel ?? null);
    const tankCapacityLabel = computed(() => formatEIValue(effectiveFuelTankCapacity.value, { trim: true }));

    // Without a readable tank in the save there is nothing to budget against, so the checkbox is not shown.
    const canBudgetPerEgg = computed(() => playerTankFuels.value !== null);
    // Read from what the solve uses, not from the stored setting, which has no effect without a readable tank.
    const perEggBudget = computed(() => effectiveFuelByEggCapacity.value !== null);

    const perEggBudgetEntries = computed(() =>
      [...(playerTankFuels.value ?? new Map<ei.Egg, number>())].map(([egg, amount]) => ({
        egg,
        name: eggName(egg),
        icon: eggIconPath(egg),
        amount: formatEIValue(amount, { trim: true }),
        empty: amount <= 0,
      }))
    );

    const totalShips = spaceshipList.length;
    const shipsVisibleCount = computed(() => spaceshipList.filter(s => effectiveConfig.value.shipVisibility[s]).length);

    const effortTrack = ref<HTMLElement | null>(null);
    const effortRail = ref<HTMLElement | null>(null);
    const dragging = ref(false);
    const effortIndex = computed(() => Math.max(0, EFFORT_LEVELS.indexOf(missionFilters.value.effort)));

    function setEffortByIndex(i: number) {
      const clamped = Math.min(EFFORT_LEVELS.length - 1, Math.max(0, i));
      setEffort(EFFORT_LEVELS[clamped]);
    }

    // Measured against the rail, which the notches span end to end. The track is wider.
    function selectFromClientX(clientX: number) {
      const rect = (effortRail.value ?? effortTrack.value)?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const ratio = (clientX - rect.left) / rect.width;
      setEffortByIndex(Math.round(ratio * (EFFORT_LEVELS.length - 1)));
    }

    function onTrackPointerDown(e: PointerEvent) {
      e.preventDefault();
      effortTrack.value?.focus();
      effortTrack.value?.setPointerCapture?.(e.pointerId);
      dragging.value = true;
      selectFromClientX(e.clientX);
    }
    function onTrackPointerMove(e: PointerEvent) {
      if (!dragging.value) return;
      selectFromClientX(e.clientX);
    }
    function onTrackPointerUp(e: PointerEvent) {
      dragging.value = false;
      effortTrack.value?.releasePointerCapture?.(e.pointerId);
    }
    function onTrackKeydown(e: KeyboardEvent) {
      switch (e.key) {
        case 'ArrowLeft':
        case 'ArrowDown':
          setEffortByIndex(effortIndex.value - 1);
          break;
        case 'ArrowRight':
        case 'ArrowUp':
          setEffortByIndex(effortIndex.value + 1);
          break;
        case 'Home':
          setEffortByIndex(0);
          break;
        case 'End':
          setEffortByIndex(EFFORT_LEVELS.length - 1);
          break;
        default:
          return;
      }
      e.preventDefault();
    }

    const onGemModeChange = (event: Event) => setGemCostMode((event.target as HTMLSelectElement).value as GemCostMode);

    return {
      waitTimeDraft,
      onWaitTimeInput,
      onWaitTimeBlur,
      hasPlayerData,
      maxTankLevel,
      previousCraftEntries,
      tankCapacityLabel,
      sourceFTLLevel,
      sourceZerogLevel,
      canBudgetPerEgg,
      perEggBudget,
      perEggBudgetEntries,
      setFuelFromTankContents,
      totalShips,
      shipsVisibleCount,
      gemCostInput,
      gemCostMode,
      gemCostInvalid,
      craftingCostInput,
      craftingCostInvalid,
      setGemCostInput,
      setCraftingCostInput,
      onGemModeChange,
      normalizeGemCostDraft,
      normalizeCraftingCostDraft,
      EFFORT_LEVELS,
      setScheduleSettings,
      EFFORT_META,
      effortTrack,
      effortRail,
      effortIndex,
      onTrackPointerDown,
      onTrackPointerMove,
      onTrackPointerUp,
      onTrackKeydown,
      config,
      extras,
      overrides,
      missionFilters,
      playerCraftingLevel,
      playerGoldenEggs,
      playerPreviousCrafts,
      playerTankLevel,
      setCraftingLevel,
      setPreviousCraftCount,
      setTankLevel,
      setEpicResearchFTLLevel,
      setEpicResearchZerogLevel,
      setOverrideCraftingLevel,
      setOverridePreviousCrafts,
      setOverrideTankLevel,
      setOverrideFTL,
      setOverrideZerog,
      setMaxGoldenEggCostEnabled,
      openPlayerOverridesModal,
    };
  },
});
</script>
