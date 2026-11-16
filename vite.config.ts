import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  envDir: false,
  envPrefix: [],
  plugins: [vue()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, host: 'localhost' },
  build: { target: ['es2022', 'safari15'], sourcemap: false },
});
