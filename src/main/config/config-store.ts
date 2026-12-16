import { basename, dirname, join } from 'node:path'
import { watch, type FSWatcher } from 'node:fs'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { appConfigSchema, createDefaultConfig, type AppConfig, type ConfigUpdate } from '../../shared/config-schema'

export interface ConfigStore {
  get(): AppConfig
  update(update: ConfigUpdate): AppConfig
  importJson(json: string): AppConfig
  exportJson(): string
  close(): void
}

export function createConfigStore(filePath: string, onRevision: (config: AppConfig) => void): ConfigStore {
  // Purpose: Load, validate, persist, and hot-reload the versioned application configuration.
  mkdirSync(dirname(filePath), { recursive: true })
  const loaded = readConfigFile(filePath)
  let current: AppConfig
  if (loaded === null) {
    current = createDefaultConfig()
    writeConfigFile(filePath, current)
  } else {
    current = loaded
  }

  const watcher: FSWatcher = watch(dirname(filePath), (_eventType, filename) => {
    // Purpose: Apply valid external edits and publish their monotonic revision.
    if (filename?.toString() !== basename(filePath)) return
    try {
      const external = readConfigFile(filePath)
      if (external === null) return
      const comparableExternal = { ...external, revision: current.revision }
      if (JSON.stringify(comparableExternal) === JSON.stringify(current)) return
      current = { ...external, revision: Math.max(external.revision, current.revision + 1) }
      writeConfigFile(filePath, current)
      onRevision(current)
    } catch (error) {
      console.error('Baton ignored an invalid external config edit:', error)
    }
  })

  return {
    get: () => {
      // Purpose: Return the current validated configuration snapshot.
      return structuredClone(current)
    },
    update: (update) => {
      // Purpose: Apply the typed settings change and advance the configuration revision.
      const next = structuredClone(current)
      if (update.operation === 'set-default-mode') {
        next.governance.defaultMode = update.value
        return persist(next)
      }
      if (update.operation === 'set-router') {
        next.router = update.value
        return persist(next)
      }
      if (update.operation === 'set-routing') {
        next.routing = update.value
        return persist(next)
      }
      if (update.operation === 'upsert-agent') {
        const index = next.agents.findIndex((agent) => agent.id === update.agent.id)
        if (index >= 0) {
          next.agents[index] = update.agent
          return persist(next)
        }
        next.agents.push(update.agent)
        return persist(next)
      }
      next.agents = next.agents.filter((agent) => agent.id !== update.agentId)
      return persist(next)
    },
    importJson: (json) => {
      // Purpose: Validate imported JSON before replacing settings and advancing the revision.
      const imported = appConfigSchema.parse(JSON.parse(json))
      return persist(imported)
    },
    exportJson: () => {
      // Purpose: Export configuration without exposing credential references.
      const exported = structuredClone(current)
      delete exported.router.llmConfig.credentialRef
      return JSON.stringify(exported, null, 2)
    },
    close: () => {
      // Purpose: Stop watching the config directory during application shutdown.
      watcher.close()
    }
  }

  function persist(candidate: AppConfig): AppConfig {
    // Purpose: Persist a validated configuration snapshot and notify subscribed windows.
    current = { ...candidate, revision: current.revision + 1 }
    writeConfigFile(filePath, current)
    onRevision(current)
    return structuredClone(current)
  }
}

function readConfigFile(filePath: string): AppConfig | null {
  // Purpose: Read JSON at the filesystem boundary and enforce the complete Zod schema.
  try {
    return appConfigSchema.parse(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function writeConfigFile(filePath: string, config: AppConfig): void {
  // Purpose: Replace the configuration via a same-directory temporary file.
  const temporaryPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.tmp`)
  writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temporaryPath, filePath)
}
