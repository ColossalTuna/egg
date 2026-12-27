<template>
  <span v-if="short === exact">{{ short }}</span>
  <span
    v-else
    v-tippy="exact"
    tabindex="0"
    :aria-label="`${short}; exact value ${exact}`"
    class="cursor-help border-b border-dotted border-current"
    >{{ short }}</span
  >
</template>

<script lang="ts">
import { computed, defineComponent } from 'vue';

import { formatEIValue } from 'lib';

// The value in game units (`1.2M`). Hovering shows the full number, to two decimal places.
export default defineComponent({
  props: {
    value: { type: Number, required: true },
  },
  setup(props) {
    const short = computed(() => formatEIValue(props.value, { trim: true }));
    const exact = computed(() => props.value.toLocaleString('en-US', { maximumFractionDigits: 2 }));
    return { short, exact };
  },
});
</script>
