import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  test: {
    environment: 'node',
    include: [
      'tests/unit/**/*.test.ts',
      'tests/property/**/*.test.ts',
    ],
  },
});
