import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      'better-sqlite3-electron': resolve('node_modules/better-sqlite3'),
      'node-pty-electron': resolve('node_modules/node-pty')
    }
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    fileParallelism: false
  }
})
