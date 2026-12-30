import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';

export default defineConfig({
  test: {
    include: ['test/spec-compliance/**/*.test.ts'],
    browser: {
      enabled: true,
      provider: playwright({ launchOptions: { executablePath: process.env.CHROME || undefined } }),
      instances: [
        { browser: 'chromium' }
      ]
    },
  },
});
