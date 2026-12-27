<template>
  <span
    v-tippy="'Missions with this badge launch during the 2× mission capacity event and bring home twice the loot.'"
    class="inline-flex h-4 w-6 rounded-full bg-fuchsia-500 flex-shrink-0 cursor-help"
  >
    <img class="h-4 w-full object-contain" :src="iconURL(MISSION_CAPACITY_EVENT_ICON, 64)" alt="2× capacity" />
  </span>
</template>

<script lang="ts">
import { defineComponent } from 'vue';

import { iconURL } from 'lib';

// This icon and the badge's fuchsia match the `mission-capacity` entry of the event calendar
// (`wasmegg/events/src/events.ts`). Change them together.
const MISSION_CAPACITY_EVENT_ICON = 'egginc/icon_afx_chest_2.png';

export default defineComponent({
  setup() {
    return { iconURL, MISSION_CAPACITY_EVENT_ICON };
  },
});
</script>
