import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const localRequire = createRequire(import.meta.url)

describe('native SQLite isolation', () => {
  // Purpose: Group package-resolution assertions for the two native SQLite installations.
  it('keeps Electron and Vitest package installations in different paths', () => {
    // Purpose: Prevent Electron and test commands from sharing a replaceable native package directory.
    const electronPackagePath = localRequire.resolve('better-sqlite3-electron/package.json')
    const nodePackagePath = localRequire.resolve('better-sqlite3/package.json')
    const electronPtyPackagePath = localRequire.resolve('node-pty-electron/package.json')
    const nodePtyPackagePath = localRequire.resolve('node-pty/package.json')
    expect(electronPackagePath).not.toBe(nodePackagePath)
    expect(electronPtyPackagePath).not.toBe(nodePtyPackagePath)
  })
})
