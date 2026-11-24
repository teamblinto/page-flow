import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';
import nextTypescript from 'eslint-config-next/typescript';

export default defineConfig(
  globalIgnores([
    '**/dist/',
    '**/.next/',
    '**/node_modules/',
    '**/drizzle/',
    '**/next-env.d.ts',
    '**/coverage/',
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    basePath: 'apps/web',
    extends: [nextCoreWebVitals, nextTypescript],
    languageOptions: { globals: globals.browser },
    settings: { next: { rootDir: 'apps/web' } },
  },
);
