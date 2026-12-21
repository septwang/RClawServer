/** @type {import('jest').Config} */
export default {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  rootDir: '.',
  roots: ['<rootDir>'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.[jt]sx?$': [
      'ts-jest',
      {
        useESM: true,
        tsconfig: '<rootDir>/tsconfig.json',
        diagnostics: { ignoreCodes: [151002] },
      },
    ],
  },
  transformIgnorePatterns: [],
  extensionsToTreatAsEsm: ['.ts'],
  globalSetup: '<rootDir>/helpers/globalSetup.ts',
  globalTeardown: '<rootDir>/helpers/globalTeardown.ts',
  testTimeout: 30000,
  maxWorkers: 1,
  verbose: true,
};
