import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  timeout: 90000,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: 'line',
});
