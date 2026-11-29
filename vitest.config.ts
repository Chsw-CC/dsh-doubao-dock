import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [{
    name: 'native-optional-host',
    enforce: 'pre',
    resolveId(id) {
      // Preserve Node's missing-package error for the optional Harness fallback.
      if (id === '@deepseek-ai/dsh-llm') return { id, external: true }
    },
  }],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,mjs}'],
  },
})
