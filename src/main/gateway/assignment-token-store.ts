import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

type CallbackScope = 'progress' | 'ask' | 'result' | 'escalate'

interface TokenGrant {
  digest: Buffer
  expiresAt: number
  scopes: Set<CallbackScope>
}

export class AssignmentTokenStore {
  private readonly grants = new Map<string, TokenGrant>()

  issue(assignmentId: string, lifetimeMs: number): string {
    // Purpose: Issue a random, assignment-scoped callback token while storing only its digest.
    const token = randomBytes(32).toString('base64url')
    this.grants.set(assignmentId, {
      digest: tokenDigest(token),
      expiresAt: Date.now() + lifetimeMs,
      scopes: new Set(['progress', 'ask', 'result', 'escalate'])
    })
    return token
  }

  verify(assignmentId: string, authorization: string | undefined, scope: CallbackScope): boolean {
    // Purpose: Validate token expiry, scope and digest without comparing bearer strings directly.
    const match = authorization?.match(/^Bearer\s+([A-Za-z0-9_-]+)$/i)
    const grant = this.grants.get(assignmentId)
    const token = match?.[1]
    if (!token || !grant) return false
    if (grant.expiresAt <= Date.now()) {
      this.grants.delete(assignmentId)
      return false
    }
    if (!grant.scopes.has(scope)) return false
    return timingSafeEqual(grant.digest, tokenDigest(token))
  }

  revoke(assignmentId: string): void {
    // Purpose: Revoke callback access as soon as its assignment leaves execution.
    this.grants.delete(assignmentId)
  }

  clear(): void {
    // Purpose: Revoke every in-memory callback token during application shutdown.
    this.grants.clear()
  }
}

function tokenDigest(token: string): Buffer {
  // Purpose: Convert a bearer token to a fixed-length comparison value.
  return createHash('sha256').update(token).digest()
}
