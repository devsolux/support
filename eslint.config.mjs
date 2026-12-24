import js from '@eslint/js';
import ts from 'typescript-eslint';
import vue from 'eslint-plugin-vue';

export default [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'src-tauri/target/**',
      'src-tauri/gen/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  { ...js.configs.recommended, files: ['**/*.{js,mjs,ts,vue}'] },
  ...ts.configs.recommended,
  ...vue.configs['flat/essential'],
  {
    files: ['**/*.{js,mjs,ts,vue}'],
    languageOptions: {
      globals: Object.fromEntries(
        [
          'console',
          'process',
          'Buffer',
          'URL',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'window',
          'document',
          'navigator',
          'HTMLElement',
          'HTMLInputElement',
          'HTMLDialogElement',
          'Event',
          'KeyboardEvent',
          'MediaQueryListEvent',
          'TextEncoder',
          'structuredClone',
          'crypto',
        ].map((name) => [name, 'readonly']),
      ),
      parserOptions: { parser: ts.parser, extraFileExtensions: ['.vue'] },
    },
    rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }] },
  },
  // The WebView makes no request. Only the release tool downloads its pinned build tools.
  { files: ['scripts/release/**'], languageOptions: { globals: { fetch: 'readonly' } } },
];
