<script setup lang="ts">
import { h, type VNode } from 'vue';
import type { ReleaseBlock, ReleaseInline } from '../domain/about';
const props = defineProps<{ blocks: ReleaseBlock[] }>();
// Each part becomes an element that holds text, so nothing in the notes can act as markup.
function inline(item: ReleaseInline): VNode | string {
  switch (item.type) {
    case 'text':
      return item.text;
    case 'code':
      return h('code', item.text);
    case 'strong':
      return h('strong', item.content.map(inline));
    case 'emphasis':
      return h('em', item.content.map(inline));
    case 'break':
      return h('br');
  }
}
function block(item: ReleaseBlock): VNode {
  switch (item.type) {
    case 'heading':
      // The notes are below a heading of the third level, which is the level of a category in the changelog.
      return h(`h${Math.min(item.level + 1, 6)}`, item.content.map(inline));
    case 'paragraph':
      return h('p', item.content.map(inline));
    case 'list':
      return h(
        item.start === null ? 'ul' : 'ol',
        { start: item.start },
        item.items.map((blocks) => h('li', blocks.map(block))),
      );
    case 'quote':
      return h('blockquote', item.blocks.map(block));
    case 'code':
      return h('pre', h('code', item.text));
    case 'rule':
      return h('hr');
  }
}
const Notes = () => props.blocks.map(block);
</script>
<template>
  <Notes />
</template>
