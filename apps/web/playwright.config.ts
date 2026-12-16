import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:3101',
    trace: 'retain-on-failure',
  },
  projects: ['chromium', 'webkit'].map(browserName => ({
    name: browserName,
    use: { browserName: browserName as 'chromium' | 'webkit' },
  })),
  webServer: {
    command: 'pnpm --filter @line-harness/update-engine build && pnpm exec next dev --hostname 127.0.0.1 --port 3101',
    url: 'http://127.0.0.1:3101/news',
    timeout: 120_000,
    env: {
      NEXT_PUBLIC_API_URL: 'http://127.0.0.1:3101',
      NEXT_PUBLIC_API_MODE: 'same-origin',
      NEXT_BASE_PATH: '',
    },
  },
})
