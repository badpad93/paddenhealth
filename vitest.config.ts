import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['server/test/**/*.test.ts'],
    fileParallelism: false,   // tests share one PostgreSQL test database
    testTimeout: 30000,
    hookTimeout: 30000,
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://fht:fht@localhost:5432/fht_test',
      ATTACHMENT_DIR: './data/test-attachments',
      NODE_ENV: 'test',
    },
  },
});
