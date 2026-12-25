import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// A promise that is neither awaited nor handled is how a failing store used to end the process (R-27, R-28).
const promiseRules = {
  '@typescript-eslint/no-floating-promises': 'error',
  '@typescript-eslint/no-misused-promises': 'error',
};

export default tseslint.config(
  { ignores: ['**/dist/**', '**/coverage/**', '**/node_modules/**'] },
  js.configs.recommended,
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly' },
    },
  },
  ...tseslint.configs.recommended,
  {
    // Type-aware rules on the library sources (TASK-037.2).
    files: ['packages/*/src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: promiseRules,
  },
  {
    // In a test, an assertion on a promise that nobody awaits checks nothing (TASK-105).
    files: ['packages/*/test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.test.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: promiseRules,
  },
);
