<script setup lang="ts">
/**
 * The only place a note's HTML lives (RFC 0005 §6.5, decision 9): an iframe
 * filled through `srcdoc`, sandboxed with `allow-scripts` and never
 * `allow-same-origin`, so its origin is opaque and nothing in it reaches the
 * application's storage or memory. What its bridge sends is untrusted: a
 * number for the height, and a link the application decides about. What it
 * receives is the theme, so a switch repaints the note without reloading it.
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";

import { theme } from "@/prefs";

const props = defineProps<{
  document: string;
  title: string;
  /** A canvas: a window it scrolls in, both ways, not its whole height. */
  board?: boolean;
}>();
const emit = defineEmits<{ link: [href: string] }>();
const frame = ref<HTMLIFrameElement | null>(null);
const height = ref(200);
/** Hidden until the new document reports its height: no flash at the old one. */
const ready = ref(false);
watch(
  () => props.document,
  () => (ready.value = false),
);
watch(theme, (value) =>
  // An opaque origin: "*" is the only target; the frame reads nothing else from it.
  frame.value?.contentWindow?.postMessage({ theme: value }, "*"),
);

function onMessage(event: MessageEvent): void {
  if (!frame.value || event.source !== frame.value.contentWindow) return;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null) return;
  const kind = Reflect.get(data, "kind");
  const value = Reflect.get(data, "value");
  if (
    kind === "height" &&
    typeof value === "number" &&
    Number.isFinite(value)
  ) {
    height.value = Math.min(Math.max(Math.ceil(value), 50), 100_000);
    ready.value = true;
  } else if (
    kind === "link" &&
    typeof value === "string" &&
    value.length < 2048
  ) {
    emit("link", value);
  }
}

onMounted(() => window.addEventListener("message", onMessage));
onBeforeUnmount(() => window.removeEventListener("message", onMessage));
defineExpose({ onMessage, height });
</script>

<template>
  <iframe
    ref="frame"
    :title="props.title"
    :srcdoc="props.document"
    sandbox="allow-scripts"
    referrerpolicy="no-referrer"
    class="w-full border-0 transition-opacity duration-150 motion-reduce:transition-none"
    :class="[ready ? 'opacity-100' : 'opacity-0', { 'h-[80vh]': props.board }]"
    :style="props.board ? undefined : { height: `${height}px` }"
    data-test="note-frame"
    @load="ready = true"
  />
</template>
