<template>
  <div class="space-y-1 text-sm">
    <p v-if="overProvisioned" class="text-xs text-amber-700">
      Drops and crafts from earlier Humility visits are not counted, so this may ask for more than you still need.
    </p>

    <div v-if="multi" class="text-lg font-semibold text-green-700">
      <span v-tippy="jointTooltip" class="cursor-help border-b border-dotted border-green-400/60">
        Joint chance of all {{ rows.length }} legendaries</span
      >: {{ formatProbabilityForDisplay(solution.jointProbability) }}
    </div>

    <div
      v-for="row in rows"
      :key="'target-' + row.nodeId"
      :class="multi ? 'mt-2 pl-2 border-l-2 border-green-100' : ''"
    >
      <div v-if="multi" class="flex items-center gap-1.5 font-medium text-gray-700">
        <img :src="row.iconUrl" class="h-4 w-4 flex-shrink-0" alt="" />
        <span>{{ row.name }}</span>
      </div>
      <div :class="multi ? 'text-sm text-green-700 pl-3' : 'text-lg font-semibold text-green-700'">
        <span v-tippy="chanceTooltip" class="cursor-help border-b border-dotted border-green-400/60">
          Chance of a legendary</span
        >: {{ formatProbabilityForDisplay(row.perTarget.bestProbability)
        }}<sup v-if="row.dropDataIsSparse" v-tippy="sparseTooltip" class="text-gray-500 cursor-help ml-0.5">?</sup>
      </div>
      <div class="text-sm text-green-700" :class="multi ? 'pl-6' : 'pl-3'">
        <span v-tippy="craftTooltip" class="cursor-help border-b border-dotted border-green-400/60">Crafting</span>:
        {{ formatProbabilityForDisplay(row.perTarget.craftProbability) }}
      </div>
      <div class="text-sm text-green-700" :class="multi ? 'pl-6' : 'pl-3'">
        <span v-tippy="dropTooltip" class="cursor-help border-b border-dotted border-green-400/60">Direct drops</span>:
        {{ formatProbabilityForDisplay(row.perTarget.dropProbability)
        }}<sup v-if="row.dropDataIsSparse" v-tippy="sparseTooltip" class="text-gray-500 cursor-help ml-0.5">?</sup>
      </div>
      <div class="text-gray-600" :class="multi ? 'pl-3' : ''">
        Expected crafts: {{ row.perTarget.expectedCrafts.toFixed(1) }}
      </div>
    </div>

    <div class="text-gray-600 pt-1">Fuel used: <scaled-value :value="solution.fuelUsed" /> eggs</div>

    <ul>
      <li v-for="[egg, qty] of solution.fuelByEgg.entries()" :key="'egg-' + egg" class="text-gray-600">
        <scaled-value :value="qty" />
        <base-icon :icon-rel-path="eggIconPath(egg)" :size="64" class="inline-block -ml-0.5 h-4 w-4"></base-icon>
      </li>
    </ul>
    <div v-if="planCost.total > 0" :class="unaffordable ? 'text-red-600' : 'text-gray-600'">
      <span
        v-tippy="unaffordable ? unaffordableTooltip : craftingCostTooltip"
        class="cursor-help border-b border-dotted"
        :class="unaffordable ? 'border-red-400/60' : 'border-gray-400/60'"
        >Crafting cost</span
      >: <scaled-value :value="planCost.total" />
      <base-icon icon-rel-path="egginc-extras/icon_golden_egg.png" :size="64" class="inline-block -ml-0.5 h-4 w-4" />
      <span v-if="unaffordable" class="font-medium">(more than you have)</span>
    </div>
    <div class="text-gray-600">Flight time (busiest slot): {{ formatDuration(solution.runningTimeSeconds, true) }}</div>
    <div v-if="idleTimeSeconds > 0" class="text-gray-600">
      <span v-tippy="idleTooltip" class="cursor-help border-b border-dotted border-gray-400/60"
        >Idle time (busiest slot)</span
      >: {{ formatDuration(idleTimeSeconds, true) }}
    </div>
    <optimizer-launch-plan v-if="showLaunchPlan" :solution="solution" />

    <optimizer-expected-drops :drops="solution.expectedDrops" />

    <optimizer-probability-breakdown
      v-for="row in rows"
      :key="'breakdown-' + row.nodeId"
      :heading="multi ? row.name : ''"
      :best-probability="row.perTarget.bestProbability"
      :craft-probability="row.perTarget.craftProbability"
      :drop-probability="row.perTarget.dropProbability"
      :expected-crafts="row.perTarget.expectedCrafts"
      :p-craft="row.pCraft"
      :lambda="row.lambda"
      :craft-chain-tree="row.craftChainTree"
      :mission-legendary-sources="row.missionLegendarySources"
      :has-inventory="hasInventory"
    />
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, PropType } from 'vue';

import { eggIconPath, formatDuration, formatEIValue } from 'lib';
import { formatProbabilityForDisplay } from 'lib/mission-optimizer';
import type { OptimizerSolution, PlanCost, TargetView } from 'lib/mission-optimizer';
import BaseIcon from 'ui/components/BaseIcon.vue';
import OptimizerExpectedDrops from './OptimizerExpectedDrops.vue';
import OptimizerLaunchPlan from './OptimizerLaunchPlan.vue';
import OptimizerProbabilityBreakdown from './OptimizerProbabilityBreakdown.vue';
import ScaledValue from './ScaledValue.vue';

export default defineComponent({
  components: { BaseIcon, OptimizerExpectedDrops, OptimizerLaunchPlan, OptimizerProbabilityBreakdown, ScaledValue },
  props: {
    solution: { type: Object as PropType<OptimizerSolution>, required: true },
    maxWaitTimeSeconds: { type: Number, required: true },
    hasInventory: { type: Boolean, required: true },
    // The player's spendable golden eggs. Null with no save loaded: the cost is then never marked unaffordable.
    goldenEggBalance: { type: Number as PropType<number | null>, default: null },
    targets: { type: Array as PropType<TargetView[]>, required: true },
    planCost: { type: Object as PropType<PlanCost>, required: true },
    overProvisioned: { type: Boolean, default: false },
    // Off where the host shows the launch plan outside the card.
    showLaunchPlan: { type: Boolean, default: true },
  },
  setup(props) {
    // One row per target. With no targets, the solution's top-level fields fill a single row.
    const rows = computed<TargetView[]>(() =>
      props.targets.length > 0
        ? props.targets
        : [
            {
              nodeId: '',
              name: '',
              iconUrl: '',
              pCraft: 0,
              lambda: 0,
              craftChainTree: null,
              missionLegendarySources: [],
              dropDataIsSparse: false,
              perTarget: {
                nodeId: '',
                bestProbability: props.solution.bestProbability,
                craftProbability: props.solution.craftProbability,
                dropProbability: props.solution.dropProbability,
                expectedCrafts: props.solution.expectedCrafts,
              },
            },
          ]
    );
    const multi = computed(() => rows.value.length > 1);
    const sparseTooltip =
      'Drop data is sparse: no mission has 5 or more recorded legendary drops of this artifact. Its drop chance may be counted as 0 or be off by several multiples.';
    const chanceTooltip =
      'Chance that this ship set gets you at least one legendary of this artifact, by crafting or as a direct drop.';
    const jointTooltip = 'Chance of getting at least one legendary of every selected artifact.';
    const craftTooltip =
      'Chance of crafting at least one legendary from what the missions bring home and what is already in your inventory.';
    const dropTooltip = 'Chance of at least one legendary dropping directly from the missions.';
    const craftingCostTooltip = 'Golden eggs for all the crafts in the plan, at your current crafting prices.';
    const idleTooltip = computed(() =>
      (props.solution.sleepSeconds ?? 0) > 0
        ? 'The part of the time budget when the busiest slot has no ship in flight: gaps between launches, the rest of a night after a ship lands, and unused time.'
        : 'The part of the time budget when the busiest slot has no ship in flight: gaps between launches and unused time.'
    );
    const inGameUnits = (value: number) => formatEIValue(value, { trim: true });
    const unaffordable = computed(
      () => props.goldenEggBalance !== null && props.planCost.total > props.goldenEggBalance
    );
    const unaffordableTooltip = computed(() =>
      props.goldenEggBalance === null
        ? ''
        : `The plan's crafts cost ${inGameUnits(props.planCost.total)} golden eggs, ` +
          `${inGameUnits(props.planCost.total - props.goldenEggBalance)} more than your balance of ` +
          `${inGameUnits(props.goldenEggBalance)}. Limit the crafting cost to plan within your balance.`
    );
    const idleTimeSeconds = computed(() =>
      Math.max(0, Math.round(props.maxWaitTimeSeconds) - props.solution.runningTimeSeconds)
    );
    return {
      eggIconPath,
      formatDuration,
      formatProbabilityForDisplay,
      craftingCostTooltip,
      sparseTooltip,
      chanceTooltip,
      jointTooltip,
      craftTooltip,
      dropTooltip,
      idleTooltip,
      unaffordable,
      unaffordableTooltip,
      idleTimeSeconds,
      rows,
      multi,
    };
  },
});
</script>
