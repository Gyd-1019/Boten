import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createConfigStore } from '../src/main/config/config-store'
import { createRouterDriver } from '../src/main/router/router-driver'
import { createDefaultConfig } from '../src/shared/config-schema'
import type { AppConfig } from '../src/shared/config-schema'
import { matchFastPath, requiresTierApproval, resolveRetryRoute, selectRouteCandidate } from '../src/main/execution/routing-policy'

const temporaryPaths: string[] = []
const stores: ReturnType<typeof createConfigStore>[] = []

afterEach(() => {
  // Purpose: Close config watchers before deleting their temporary directories.
  for (const store of stores.splice(0)) store.close()
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true })
})

function createTemporaryConfig(): { filePath: string; store: ReturnType<typeof createConfigStore> } {
  // Purpose: Create a real file-backed config store for validation and hot-reload checks.
  const directory = mkdtempSync(join(tmpdir(), 'baton-config-test-'))
  temporaryPaths.push(directory)
  const filePath = join(directory, 'config.json')
  const store = createConfigStore(filePath, vi.fn())
  stores.push(store)
  return { filePath, store }
}

describe('Live configuration', () => {
  // Purpose: Group file-backed validation, export, and hot-reload tests.
  it('validates edits, increments revisions, and redacts credential references', () => {
    // Purpose: Verify the settings IPC operation model and safe config export.
    const { store } = createTemporaryConfig()
    expect(store.get().revision).toBe(1)
    const updated = store.update({ operation: 'set-default-mode', value: 'auto' })
    expect(updated.revision).toBe(2)
    expect(updated.governance.defaultMode).toBe('auto')

    const withReference: AppConfig = {
      ...updated,
      router: {
        ...updated.router,
        llmConfig: { ...updated.router.llmConfig, credentialRef: 'credential:test-reference' }
      }
    }
    store.importJson(JSON.stringify(withReference))
    expect(store.exportJson()).not.toContain('credentialRef')
    expect(store.exportJson()).not.toContain('test-reference')
    expect(() => {
      // Purpose: Confirm unknown plaintext credential fields are rejected by the strict schema.
      store.importJson(JSON.stringify({ ...createDefaultConfig(), apiKey: 'plaintext-secret' }))
    }).toThrow()
  })

  it('observes valid external edits and advances the live revision', async () => {
    // Purpose: Verify directory watching, validation, persistence, and revision notification.
    const { filePath, store } = createTemporaryConfig()
    const external: AppConfig = {
      ...store.get(),
      revision: 8,
      governance: { ...store.get().governance, defaultMode: 'auto' }
    }
    writeFileSync(filePath, JSON.stringify(external), 'utf8')
    await vi.waitFor(() => {
      // Purpose: Wait for the filesystem watcher to apply the external update.
      expect(store.get()).toMatchObject({ revision: 8, governance: { defaultMode: 'auto' } })
    })
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({ revision: 8 })
  })

  it('selects configured fast paths and keeps tier escalation bounded', () => {
    // Purpose: Verify configured candidate routing and retry ceilings without external services.
    const config = createDefaultConfig()
    const agent = {
      id: 'route-agent',
      name: 'Route Agent',
      enabled: true,
      mode: 'headless' as const,
      command: 'node',
      argsTemplate: ['--version'],
      capabilities: ['code'],
      maxConcurrency: 1,
      timeoutMs: 10000,
      cooldownMs: 0,
      sandboxMode: 'worktree' as const
    }
    config.agents = [agent]
    config.routing.fastPathRules = [{ id: 'docs', pattern: '\\bdocs?\\b', tier: 'T1', enabled: true }]
    for (const tier of ['T1', 'T2', 'T3', 'T4'] as const) {
      config.routing.tiers[tier] = {
        candidates: [{ agentId: agent.id, model: `${tier}-model`, reasoningEffort: 'low' }],
        requireApproval: false
      }
    }

    expect(matchFastPath(config, 'Update the API docs')).toBe('T1')
    expect(selectRouteCandidate(config, 'T1')).toMatchObject({ agentId: agent.id, model: 'T1-model' })
    expect((['T1', 'T2', 'T3', 'T4'] as const).map((tier) => selectRouteCandidate(config, tier).model))
      .toEqual(['T1-model', 'T2-model', 'T3-model', 'T4-model'])
    expect((['T1', 'T2', 'T3', 'T4'] as const).map((tier) => requiresTierApproval(config, tier)))
      .toEqual([false, false, true, true])
    expect(resolveRetryRoute({
      tier: 'T1', failuresAtTier: 1, escalationLevel: 0, maxFailuresBeforeEscalate: 2, maxEscalations: 2
    })).toEqual({ tier: 'T1', escalationLevel: 0 })
    expect(resolveRetryRoute({
      tier: 'T1', failuresAtTier: 2, escalationLevel: 0, maxFailuresBeforeEscalate: 2, maxEscalations: 2
    })).toEqual({ tier: 'T2', escalationLevel: 1 })
    expect(resolveRetryRoute({
      tier: 'T4', failuresAtTier: 2, escalationLevel: 2, maxFailuresBeforeEscalate: 2, maxEscalations: 2
    })).toBeNull()
    expect(resolveRetryRoute({
      tier: 'T2', failuresAtTier: 2, escalationLevel: 1, maxFailuresBeforeEscalate: 2, maxEscalations: 1
    })).toBeNull()
  })
})

describe('Router API driver', () => {
  // Purpose: Verify structured Router requests against a real loopback HTTP endpoint.
  it('authenticates and validates triage and handoff review responses', async () => {
    // Purpose: Exercise both Router operations through the actual HTTP transport and Zod contracts.
    const requests: Array<{ authorization: string | undefined; body: { messages: Array<{ content: string }> } }> = []
    const outputs = [
      { summary: 'Split implementation and validation.', subtasks: [{ title: 'Implement', instructions: 'Build the feature.', tier: 'T2' }] },
      { pendingSubtasks: [], playbookRule: 'Run the focused test before broad validation.' },
      { summary: 'Invalid tier.', subtasks: [{ title: 'Bad tier', instructions: 'Reject this.', tier: 'T5' }] }
    ]
    const server = createServer((request, response) => {
      // Purpose: Record each authenticated request and return the next valid structured Router result.
      let requestBody = ''
      request.on('data', (chunk: Buffer) => {
        // Purpose: Accumulate the small bounded request body for contract assertions.
        requestBody += chunk.toString('utf8')
      })
      request.on('end', () => {
        // Purpose: Return a real OpenAI-compatible response for the current Router operation.
        requests.push({
          authorization: request.headers.authorization,
          body: JSON.parse(requestBody) as { messages: Array<{ content: string }> }
        })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(outputs[requests.length - 1]) } }]
        }))
      })
    })
    await new Promise<void>((resolve) => {
      // Purpose: Bind the fixture only to an ephemeral loopback port.
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Router test server did not bind a TCP port.')
      const config = createDefaultConfig()
      config.router.llmConfig.baseUrl = `http://127.0.0.1:${address.port}/v1`
      config.router.llmConfig.credentialRef = 'credential:router-test'
      const driver = createRouterDriver(config, {
        persistent: false,
        put: async () => 'credential:router-test',
        get: (reference) => reference === 'credential:router-test' ? 'test-secret' : null,
        delete: async () => {}
      })

      await expect(driver.triage({
        title: 'Add an operation',
        instructions: 'Implement the operation.',
        approvedRules: ['Run focused checks.']
      })).resolves.toMatchObject({ summary: 'Split implementation and validation.', subtasks: [{ tier: 'T2' }] })
      await expect(driver.review({
        title: 'Add an operation',
        instructions: 'Implement the operation.',
        handoff: {
          summary: 'Implementation complete.',
          discoveries: [],
          unresolvedRisks: [],
          gitDiffStat: '1 file changed',
          verification: {
            build: { status: 'not-configured', command: null, exitCode: null, output: '' },
            test: { status: 'passed', command: 'npm test', exitCode: 0, output: 'passed' }
          },
          metrics: { durationMs: 1000, exitCode: 0, reportedCostUsd: null }
        },
        pendingSubtasks: []
      })).resolves.toMatchObject({ pendingSubtasks: [], playbookRule: 'Run the focused test before broad validation.' })
      await expect(driver.triage({
        title: 'Reject invalid Router output',
        instructions: 'The Router must use a supported tier.',
        approvedRules: []
      })).rejects.toThrow()

      expect(requests).toHaveLength(3)
      expect(requests.map((request) => request.authorization)).toEqual([
        'Bearer test-secret', 'Bearer test-secret', 'Bearer test-secret'
      ])
      expect(requests[0]?.body.messages.at(-1)?.content).toContain('Run focused checks.')
      expect(requests[1]?.body.messages.at(-1)?.content).toContain('Implementation complete.')
    } finally {
      await new Promise<void>((resolve, reject) => {
        // Purpose: Release the loopback listener after all Router assertions complete.
        server.close((error) => error ? reject(error) : resolve())
      })
    }
  })
})
