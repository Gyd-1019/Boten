import type { AppConfig, ExecutionTier, RouteCandidate } from '../../shared/config-schema'

const tiers: ExecutionTier[] = ['T1', 'T2', 'T3', 'T4']

export function matchFastPath(config: AppConfig, taskText: string): ExecutionTier | null {
  // Purpose: Select the first enabled fast-path rule matching the task title and brief.
  const rule = config.routing.fastPathRules.find((candidate) => {
    // Purpose: Test the configured expression against normalized task text.
    return candidate.enabled && new RegExp(candidate.pattern, 'i').test(taskText)
  })
  return rule?.tier ?? null
}

export function selectRouteCandidate(
  config: AppConfig,
  tier: ExecutionTier,
  preferredAgentId?: string
): RouteCandidate {
  // Purpose: Resolve an enabled tier candidate or an explicit manual route.
  if (preferredAgentId) {
    const candidate = config.routing.tiers[tier].candidates.find((route) => route.agentId === preferredAgentId)
    if (candidate && config.agents.some((agent) => agent.id === candidate.agentId && agent.enabled)) return candidate
    throw new Error(`Agent ${preferredAgentId} is not an enabled candidate for ${tier}.`)
  }
  const candidate = config.routing.tiers[tier].candidates.find((route) => {
    // Purpose: Skip stale routing entries whose Agent profile is absent or disabled.
    return config.agents.some((agent) => agent.id === route.agentId && agent.enabled)
  })
  if (!candidate) throw new Error(`No enabled routing candidate is configured for ${tier}.`)
  return candidate
}

export function nextEscalationTier(tier: ExecutionTier): ExecutionTier | null {
  // Purpose: Advance exactly one routing level while respecting the fixed T1-to-T4 ceiling.
  const index = tiers.indexOf(tier)
  return tiers[index + 1] ?? null
}

export function resolveRetryRoute(input: {
  tier: ExecutionTier
  failuresAtTier: number
  escalationLevel: number
  maxFailuresBeforeEscalate: number
  maxEscalations: number
}): { tier: ExecutionTier; escalationLevel: number } | null {
  // Purpose: Retry at the current tier until its threshold, then advance within the escalation cap.
  if (input.failuresAtTier < input.maxFailuresBeforeEscalate) {
    return { tier: input.tier, escalationLevel: input.escalationLevel }
  }
  if (input.escalationLevel >= input.maxEscalations) return null
  const tier = nextEscalationTier(input.tier)
  return tier ? { tier, escalationLevel: input.escalationLevel + 1 } : null
}

export function requiresTierApproval(config: AppConfig, tier: ExecutionTier): boolean {
  // Purpose: Combine tier-local and governance-wide approval requirements.
  return config.routing.tiers[tier].requireApproval || config.governance.approvalRequiredTiers.includes(tier)
}
