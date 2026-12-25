<script setup lang="ts">
defineProps<{ name: string; size?: number }>();
// These point along the reading direction and are mirrored in a right-to-left interface.
const directional = ['arrowRight', 'arrowLeft', 'arrowUpRight', 'chevronRight', 'logout'];
const paths: Record<string, string> = {
  sliders: 'M4 7h9M17 7h3M4 17h3M11 17h9M13 4v6M7 14v6',
  mic: 'M12 15a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v7a3 3 0 0 0 3 3Zm-7-4v1a7 7 0 0 0 14 0v-1M12 19v3M8 22h8',
  stop: 'M6 6h12v12H6z',
  note: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 13h8M8 17h6',
  plus: 'M12 5v14M5 12h14',
  settings:
    'M10.1 5.1 10.4 2.5h3.2l.3 2.6 1.6.6 2-1.5 2.3 2.3-1.5 2 .6 1.6 2.6.3v3.2l-2.6.3-.6 1.6 1.5 2-2.3 2.3-2-1.5-1.6.6-.3 2.6h-3.2l-.3-2.6-1.6-.6-2 1.5-2.3-2.3 1.5-2-.6-1.6-2.6-.3v-3.2l2.6-.3.6-1.6-1.5-2 2.3-2.3 2 1.5ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  sparkles: 'm12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4ZM20 2v4M18 4h4',
  copy: 'M9 9h12v12H9zM15 9V3H3v12h6',
  download: 'M12 3v12M7 10l5 5 5-5M4 16v5h16v-5',
  upload: 'M12 16V3M7 8l5-5 5 5M4 16v5h16v-5',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7',
  search: 'm21 21-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  close: 'm6 6 12 12M6 18 18 6',
  check: 'm5 12 4 4L19 6',
  shield: 'm12 2 9 4v6c0 5-9 10-9 10S3 17 3 12V6Zm-4 10 3 3 5-6',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  library: 'M4 3v18M8 3v18M12 3v18M16 4l4 16',
  arrowRight: 'M4 12h16m-6-6 6 6-6 6',
  arrowLeft: 'M20 12H4m6-6-6 6 6 6',
  arrowUpRight: 'M6 18 18 6M6 6h12v12',
  clock: 'M12 8v4l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  activity: 'M2 12h4l3-8 6 16 3-8h4',
  chevronDown: 'm6 9 6 6 6-6',
  chevronRight: 'm9 6 6 6-6 6',
  pin: 'M8 3h8M9 3v6l-3 4v2h12v-2l-3-4V3M12 15v6',
  archive: 'M3 3h18v5H3zM5 8v13h14V8M10 12h4',
  restore: 'M3 10a9 9 0 1 1 1 8M3 3v7h7M12 7v5l3 3',
  keyboard: 'M2 5h20v14H2zM6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h8',
  book: 'M12 5c-3-3-7-3-10-2v16c3-1 7-1 10 2 3-3 7-3 10-2V3c-3-1-7-1-10 2Zm0 0v16',
  mail: 'M3 5h18v14H3zm0 0 9 8 9-8',
  ticket: 'M4 3h16v6a3 3 0 0 0 0 6v6H4v-6a3 3 0 0 0 0-6zm8 3v2m0 3v2m0 3v2',
  folder: 'M3 5h6l2 3h10v12H3z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  lock: 'M5 10h14v11H5zM8 10V6a4 4 0 0 1 8 0v4M12 14v3',
  info: 'M12 10v6m0-10h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  alert: 'm12 3 10 18H2zm0 6v5m0 3h.01',
  refresh: 'M21 8a9 9 0 0 0-16-3L2 8m0-6v6h6M3 16a9 9 0 0 0 16 3l3-3m0 6v-6h-6',
  focus: 'M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5',
  monitor: 'M2 3h20v14H2zM12 17v4M7 21h10',
  logout: 'M9 3H3v18h6M8 12h13m-5-5 5 5-5 5',
  checkCircle: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M7 12l3 3 7-7',
  wave: 'M3 10v4M7 6v12M12 3v18M17 7v10M21 10v4',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1 1M18 18l1 1M5 19l1-1M18 6l1-1',
};
</script>
<template>
  <svg
    :width="size ?? 20"
    :height="size ?? 20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    :class="{ directional: directional.includes(name) }"
  >
    <path :d="paths[name] ?? paths.note" />
  </svg>
</template>
