import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { safeStorage } from 'electron'

interface CredentialValue {
  name: string
  secret: string
}

export interface CredentialVault {
  persistent: boolean
  put(name: string, secret: string): Promise<string>
  get(reference: string): string | null
  delete(reference: string): Promise<void>
}

export async function createCredentialVault(filePath: string): Promise<CredentialVault> {
  // Purpose: Initialize encrypted credential storage and keep secrets in memory when OS protection is unavailable.
  mkdirSync(dirname(filePath), { recursive: true })
  const encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable()
  const usesWeakLinuxBackend = process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'
  const persistent = encryptionAvailable && !usesWeakLinuxBackend
  const credentials = new Map<string, CredentialValue>()

  if (persistent && existsSync(filePath)) {
    const decrypted = await safeStorage.decryptStringAsync(readFileSync(filePath))
    for (const [reference, credential] of Object.entries(JSON.parse(decrypted.result) as Record<string, CredentialValue>)) {
      credentials.set(reference, credential)
    }
  }

  return {
    persistent,
    put: async (name, secret) => {
      // Purpose: Store a credential under an opaque reference without writing plaintext to disk.
      const reference = `credential:${randomUUID()}`
      credentials.set(reference, { name, secret })
      if (persistent) await persistCredentials(filePath, credentials)
      return reference
    },
    get: (reference) => {
      // Purpose: Resolve a credential only inside the privileged main-process boundary.
      return credentials.get(reference)?.secret ?? null
    },
    delete: async (reference) => {
      // Purpose: Remove a credential and rewrite the protected vault when persistence is available.
      credentials.delete(reference)
      if (persistent) await persistCredentials(filePath, credentials)
    }
  }
}

async function persistCredentials(filePath: string, credentials: Map<string, CredentialValue>): Promise<void> {
  // Purpose: Encrypt the full credential map and replace the vault file atomically.
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(Object.fromEntries(credentials)))
  const temporaryPath = join(dirname(filePath), `.credentials.${process.pid}.tmp`)
  writeFileSync(temporaryPath, encrypted, { mode: 0o600 })
  renameSync(temporaryPath, filePath)
}
