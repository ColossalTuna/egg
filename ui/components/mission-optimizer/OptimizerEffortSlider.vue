<template>
  <div>
    <span :class="compact ? 'block text-xs font-medium text-gray-700' : 'text-sm text-gray-600'">Effort</span>
    <div class="group/effort relative h-6" :class="compact ? 'mt-1' : 'mt-2'">
      <div class="absolute inset-x-2 top-1/2 h-0.5 -translate-y-1/2 rounded-full bg-gray-200">
        <div
          class="absolute left-0 top-0 h-full rounded-full"
          :class="compact ? 'bg-blue-500' : 'bg-green-500'"
          :style="{ width: percent(index) }"
        ></div>
        <span
          v-for="(level, i) in EFFORT_LEVELS"
          :key="level"
          class="absolute top-1/2 rounded-full border-2 -translate-x-1/2 -translate-y-1/2 transition-all"
          :class="notchClass(i)"
          :style="{ left: percent(i) }"
        ></span>
      </div>
      <!-- Invisible, over the drawn rail. The rail is inset by half the thumb's 16px, so the two line up. -->
      <input
        type="range"
        min="0"
        :max="EFFORT_LEVELS.length - 1"
        step="1"
        aria-label="Effort"
        :aria-valuetext="EFFORT_META[effort].label"
        :value="index"
        class="absolute inset-0 m-0 h-full w-full cursor-pointer touch-none appearance-none opacity-0 [&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-moz-range-thumb]:border-0 [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none"
        @input="effort = EFFORT_LEVELS[Number(($event.target as HTMLInputElement).value)]"
      />
    </div>
    <!-- Buttons, because on a phone the rail is hard to hit, and iOS moves a range input only when its thumb is dragged.
         Each one reaches halfway to its neighbours' notches. The keyboard has the range input, so they are not tab stops. -->
    <div class="flex items-baseline">
      <button
        v-for="level in EFFORT_LEVELS"
        :key="level"
        type="button"
        tabindex="-1"
        class="flex-[2] pb-2 pt-1 text-center leading-5 first:flex-1 first:text-left last:flex-1 last:text-right"
        :class="level === effort ? currentLabelClass : labelClass"
        :aria-label="`${EFFORT_META[level].label} effort`"
        :aria-pressed="level === effort"
        @click="effort = level"
      >
        {{ EFFORT_META[level].short }}
      </button>
    </div>
    <p class="text-gray-400" :class="compact ? 'text-[11px] leading-normal' : 'text-xs'">
      {{ EFFORT_META[effort].hint }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { EFFORT_LEVELS, EFFORT_META, type EffortLevel } from 'lib/mission-optimizer/effort';

const effort = defineModel<EffortLevel>({ required: true });
// Smaller type and blue accents, for the ascension planner's panel.
const { compact = false } = defineProps<{ compact?: boolean }>();

const index = computed(() => EFFORT_LEVELS.indexOf(effort.value));
const percent = (i: number) => `${(i / (EFFORT_LEVELS.length - 1)) * 100}%`;

const labelClass = computed(() => (compact ? 'text-[10px] text-gray-400' : 'text-[11px] text-gray-400'));
const currentLabelClass = computed(() => `${compact ? 'text-xs' : 'text-sm'} font-bold text-gray-900`);

function notchClass(i: number): string {
  if (i > index.value) return 'h-3 w-3 border-gray-300 bg-white';
  if (i < index.value) return `h-3 w-3 ${compact ? 'border-blue-500 bg-blue-500' : 'border-green-500 bg-green-500'}`;
  const accent = compact
    ? 'border-blue-600 ring-blue-600/20 group-has-[:focus-visible]/effort:ring-blue-500/60'
    : 'border-green-600 ring-green-600/20 group-has-[:focus-visible]/effort:ring-green-500/60';
  return `h-4 w-4 bg-white shadow ring-1 group-has-[:focus-visible]/effort:ring-4 ${accent}`;
}
</script>
