import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    singleQuote: true,
    printWidth: 100,
    ignorePatterns: ['**/*.md'],
  },
  lint: {
    ignorePatterns: ['**/dist/**'],
    options: {
      typeAware: true,
      typeCheck: true,
    },
    rules: {
      'no-console': 'error',
      'typescript/no-explicit-any': 'error',
      'typescript/no-floating-promises': 'error',
    },
    overrides: [
      {
        files: ['scripts/**'],
        rules: { 'no-console': 'off' },
      },
    ],
  },
  test: {
    include: ['{apps,packages,scripts}/**/*.test.{ts,tsx}'],
    passWithNoTests: false,
  },
});
