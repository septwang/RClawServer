import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'url';
import path from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['./**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['../**/*.ts'],
      exclude: ['../**/*.test.ts', '../tests/**/*']
    }
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '..')
    }
  }
});
