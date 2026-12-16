import { defineConfig, devices } from '@playwright/test';
export default defineConfig({
  testDir: './ui',
  timeout: 45000,
  retries: 1,
  workers: 1,
  use: {
    ...devices['Pixel 5'],
    screenshot: 'only-on-failure',
    trace: 'off',
    permissions: ['microphone'],
    launchOptions: {
      // a fake microphone so the press-to-talk path actually opens a stream
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
    }
  },
  reporter: [['list']]
});
