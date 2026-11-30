import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/**/*.test.ts', 'packages/**/tests/**/*.test.ts'],
    // `lib/**` is emitted `tsc -b` output — never a test source.
    exclude: ['**/node_modules/**', '**/lib/**', 'references/**'],
  },
})
