import { z } from 'zod'

const reasoningEffortSchema = z.enum(['low', 'medium', 'high', 'max'])
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>
const tierSchema = z.enum(['T1', 'T2', 'T3', 'T4'])
const governanceModeSchema = z.enum(['off', 'observe', 'auto'])

const promptSchema = z.string().min(1).max(40000)

const llmConfigSchema = z.object({
  provider: z.enum(['openai', 'anthropic', 'deepseek', 'ollama', 'custom']),
  baseUrl: z.string().url(),
  credentialRef: z.string().min(1).max(200).optional(),
  model: z.string().min(1).max(200),
  temperature: z.number().min(0).max(2)
}).strict()

const routerCliConfigSchema = z.object({
  agentId: z.string().min(1).max(100),
  model: z.string().min(1).max(200),
  reasoningEffort: reasoningEffortSchema
}).strict()

const agentConfigFields = {
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  enabled: z.boolean(),
  mode: z.enum(['headless', 'pty']),
  command: z.string().min(1).max(1000),
  argsTemplate: z.array(z.string().max(2000)).max(100),
  modelFlag: z.string().max(200).optional(),
  reasoningFlag: z.string().max(200).optional(),
  capabilities: z.array(z.string().min(1).max(100)).max(100),
  maxConcurrency: z.number().int().min(1).max(64),
  timeoutMs: z.number().int().min(1000).max(86400000),
  cooldownMs: z.number().int().min(0).max(86400000)
}

export const agentConfigSchema = z.discriminatedUnion('sandboxMode', [
  z.object({
    ...agentConfigFields,
    sandboxMode: z.literal('worktree'),
    dockerImage: z.string().trim().min(1).max(300).optional()
  }).strict(),
  z.object({
    ...agentConfigFields,
    sandboxMode: z.literal('docker'),
    dockerImage: z.string().trim().min(1).max(300)
  }).strict()
])

const candidateSchema = z.object({
  agentId: z.string().min(1).max(100),
  model: z.string().min(1).max(200),
  reasoningEffort: reasoningEffortSchema,
  maxBudgetUsd: z.number().positive().max(100000).optional()
}).strict()

const tierRoutingSchema = z.object({
  candidates: z.array(candidateSchema).max(20),
  requireApproval: z.boolean()
}).strict()

const fastPathRuleSchema = z.object({
  id: z.string().min(1).max(100),
  pattern: z.string().min(1).max(500),
  tier: tierSchema,
  enabled: z.boolean()
}).strict().superRefine((rule, context) => {
  // Purpose: Reject invalid regular expressions at the configuration boundary.
  try {
    new RegExp(rule.pattern)
  } catch {
    context.addIssue({ code: 'custom', path: ['pattern'], message: 'Pattern must be a valid regular expression' })
  }
})

export const appConfigSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().positive(),
  router: z.object({
    driver: z.enum(['llm-api', 'cli-agent']),
    llmConfig: llmConfigSchema,
    cliConfig: routerCliConfigSchema,
    strategyPreset: z.enum(['cost-first', 'balanced', 'quality-first']),
    prompts: z.object({
      triageAndPlan: promptSchema,
      reviewAndAdjust: promptSchema,
      distillPlaybook: promptSchema
    }).strict()
  }).strict(),
  agents: z.array(agentConfigSchema).max(100),
  routing: z.object({
    tiers: z.object({
      T1: tierRoutingSchema,
      T2: tierRoutingSchema,
      T3: tierRoutingSchema,
      T4: tierRoutingSchema
    }).strict(),
    fastPathRules: z.array(fastPathRuleSchema).max(500),
    escalationPolicy: z.object({
      maxFailuresBeforeEscalate: z.number().int().min(1).max(20),
      maxEscalations: z.number().int().min(0).max(20)
    }).strict()
  }).strict(),
  governance: z.object({
    defaultMode: governanceModeSchema,
    maxParallelAssignments: z.number().int().min(1).max(256),
    approvalRequiredTiers: z.array(tierSchema).max(4),
    externalAllowlist: z.object({
      github: z.array(z.string().min(1).max(300)).max(500),
      gitlab: z.array(z.string().min(1).max(300)).max(500),
      feishu: z.array(z.string().min(1).max(300)).max(500)
    }).strict()
  }).strict()
}).strict()

export const configUpdateSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('set-default-mode'), value: governanceModeSchema }).strict(),
  z.object({ operation: z.literal('set-router'), value: appConfigSchema.shape.router }).strict(),
  z.object({ operation: z.literal('set-routing'), value: appConfigSchema.shape.routing }).strict(),
  z.object({ operation: z.literal('upsert-agent'), agent: agentConfigSchema }).strict(),
  z.object({ operation: z.literal('remove-agent'), agentId: z.string().min(1).max(100) }).strict()
])

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(200),
  repoPath: z.string().trim().min(1).max(2000),
  defaultTestCommand: z.string().max(2000).optional(),
  defaultBuildCommand: z.string().max(2000).optional(),
  authorizationMode: governanceModeSchema.default('observe')
}).strict()

export type AppConfig = z.infer<typeof appConfigSchema>
export type ConfigUpdate = z.infer<typeof configUpdateSchema>
export type AgentConfig = z.infer<typeof agentConfigSchema>
export type GovernanceMode = z.infer<typeof governanceModeSchema>
export type CreateProjectInput = z.infer<typeof createProjectSchema>
export type ExecutionTier = z.infer<typeof tierSchema>
export type RouterConfig = AppConfig['router']
export type RoutingConfig = AppConfig['routing']
export type RouteCandidate = z.infer<typeof candidateSchema>

export function createDefaultConfig(): AppConfig {
  // Purpose: Build the first-run versioned configuration without storing secrets.
  const emptyTier = { candidates: [], requireApproval: true }
  return {
    schemaVersion: 1,
    revision: 1,
    router: {
      driver: 'llm-api',
      llmConfig: {
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4.1',
        temperature: 0.2
      },
      cliConfig: { agentId: 'codex-cli', model: 'default', reasoningEffort: 'medium' },
      strategyPreset: 'balanced',
      prompts: {
        triageAndPlan: 'Analyze the request and produce a bounded implementation plan.',
        reviewAndAdjust: 'Review the verified handoff and adjust only pending work.',
        distillPlaybook: 'Extract a concise, reusable repository-specific engineering rule.'
      }
    },
    agents: [],
    routing: {
      tiers: {
        T1: emptyTier,
        T2: emptyTier,
        T3: emptyTier,
        T4: emptyTier
      },
      fastPathRules: [],
      escalationPolicy: { maxFailuresBeforeEscalate: 2, maxEscalations: 2 }
    },
    governance: {
      defaultMode: 'observe',
      maxParallelAssignments: 2,
      approvalRequiredTiers: ['T3', 'T4'],
      externalAllowlist: { github: [], gitlab: [], feishu: [] }
    }
  }
}
