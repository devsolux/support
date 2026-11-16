<script setup lang="ts">
defineProps<{ size: number }>();
// Same geometry as src-tauri/icons/source. Below 32 px it drops to three bars, because five blur there.
const bubble =
  'M1024 532A492 492 0 0 1 1024 1516H665A105 105 0 0 1 605 1324.8A24 24 0 0 0 611.4 1292A492 492 0 0 1 1024 532Z';
const threeBars =
  'M719 934A75 75 0 0 1 869 934V1114A75 75 0 0 1 719 1114ZM949 789A75 75 0 0 1 1099 789V1259A75 75 0 0 1 949 1259ZM1179 934A75 75 0 0 1 1329 934V1114A75 75 0 0 1 1179 1114Z';
const fiveBars =
  'M640 936A56 56 0 0 1 752 936V1112A56 56 0 0 1 640 1112ZM804 839A56 56 0 0 1 916 839V1209A56 56 0 0 1 804 1209ZM968 732A56 56 0 0 1 1080 732V1316A56 56 0 0 1 968 1316ZM1132 839A56 56 0 0 1 1244 839V1209A56 56 0 0 1 1132 1209ZM1296 936A56 56 0 0 1 1408 936V1112A56 56 0 0 1 1296 1112Z';
</script>
<template>
  <svg :width="size" :height="size" viewBox="532 532 984 984" fill="currentColor" aria-hidden="true">
    <path fill-rule="evenodd" :d="bubble + (size < 32 ? threeBars : fiveBars)" />
  </svg>
</template>
