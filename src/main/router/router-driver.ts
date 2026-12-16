import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import type { AppConfig, RouterConfig } from '../../shared/config-schema'
import {
  routerPlanSchema,
  routerReviewSchema,
  type RouterPlan,
  type RouterReview,
  type TaskHandoffPacket
} from '../../shared/execution-contracts'
import type { CredentialVault } from '../security/credential-vault'
import { terminateProcessTree } from '../execution/process-control'

export interface RouterTaskContext {
  title: string
  instructions: string
  approvedRules: string[]
}

export interface RouterReviewContext {
  title: string
  instructions: string
  handoff: TaskHandoffPacket
  pendingSubtasks: Array<{ title: string; instructions: string; tier: RouterPlan['subtasks'][number]['tier'] }>
}

export interface RouterDriver {
  triage(context: RouterTaskContext): Promise<RouterPlan>
  review(context: RouterReviewContext): Promise<RouterReview>
}

const openAiResponseSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }).strict() }).strict()).min(1)
}).passthrough()
const anthropicResponseSchema = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() }).passthrough()).min(1)
}).passthrough()

export function createRouterDriver(
  config: AppConfig,
  credentialVault: CredentialVault
): RouterDriver {
  // Purpose: Select the configured Router transport while keeping credentials in the main process.
  if (config.router.driver === 'cli-agent') return createCodexRouter(config.router, config)
  return createLlmRouter(config.router, credentialVault)
}

function createLlmRouter(router: RouterConfig, credentialVault: CredentialVault): RouterDriver {
  // Purpose: Build a structured Router over OpenAI-compatible or Anthropic message APIs.
  return {
    triage: async (context) => {
      // Purpose: Ask the configured model for a bounded, ordered task plan.
      return routerPlanSchema.parse(await requestStructuredOutput(
        router,
        credentialVault,
        router.prompts.triageAndPlan,
        JSON.stringify({ strategy: router.strategyPreset, task: context, responseShape: 'summary, subtasks[{title,instructions,tier}]' }),
        routerPlanSchema
      ))
    },
    review: async (context) => {
      // Purpose: Review objective handoff evidence and adjust only the supplied pending tasks.
      return routerReviewSchema.parse(await requestStructuredOutput(
        router,
        credentialVault,
        `${router.prompts.reviewAndAdjust}\n\n${router.prompts.distillPlaybook}`,
        JSON.stringify({ task: context, responseShape: 'pendingSubtasks[{title,instructions,tier}], playbookRule|null' }),
        routerReviewSchema
      ))
    }
  }
}

async function requestStructuredOutput<TSchema extends z.ZodType>(
  router: RouterConfig,
  credentialVault: CredentialVault,
  systemPrompt: string,
  input: string,
  schema: TSchema
): Promise<z.infer<TSchema>> {
  // Purpose: Make a bounded model request and validate the returned JSON against the output contract.
  const credential = router.llmConfig.credentialRef
    ? credentialVault.get(router.llmConfig.credentialRef)
    : null
  if (router.llmConfig.provider !== 'ollama' && !credential) {
    throw new Error('Configure an API credential in Router Studio before using the LLM Router.')
  }
  const anthropic = router.llmConfig.provider === 'anthropic'
  const endpoint = `${router.llmConfig.baseUrl.replace(/\/+$/, '')}${anthropic ? '/messages' : '/chat/completions'}`
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (anthropic) {
    headers['x-api-key'] = credential ?? ''
    headers['anthropic-version'] = '2023-06-01'
  } else if (credential) {
    headers.authorization = `Bearer ${credential}`
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(90000),
    body: JSON.stringify(anthropic ? {
      model: router.llmConfig.model,
      max_tokens: 4096,
      temperature: router.llmConfig.temperature,
      system: `${systemPrompt}\nReturn one JSON object only. Do not include markdown fences.`,
      messages: [{ role: 'user', content: input }]
    } : {
      model: router.llmConfig.model,
      temperature: router.llmConfig.temperature,
      max_tokens: 4096,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `${systemPrompt}\nReturn one JSON object only. Do not include markdown fences.` },
        { role: 'user', content: input }
      ]
    })
  })
  if (!response.ok) throw new Error(`Router API returned HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`)
  const body: unknown = await response.json()
  const content = anthropic
    ? anthropicResponseSchema.parse(body).content.find((part) => part.text.trim())?.text
    : openAiResponseSchema.parse(body).choices[0]?.message.content
  if (!content) throw new Error('Router API returned no structured content.')
  return schema.parse(JSON.parse(stripCodeFence(content)))
}

function createCodexRouter(router: RouterConfig, config: AppConfig): RouterDriver {
  // Purpose: Build a Router that runs only Codex CLI with its explicit read-only sandbox.
  const agent = config.agents.find((candidate) => candidate.id === router.cliConfig.agentId)
  if (!agent?.enabled || !/^codex(?:\.exe)?$/i.test(basename(agent.command))) {
    throw new Error('The CLI Router requires an enabled Codex CLI profile so read-only mode can be enforced.')
  }
  return {
    triage: async (context) => {
      // Purpose: Obtain a structured task plan from the isolated read-only Codex process.
      return routerPlanSchema.parse(await runCodex(router, agent.command, JSON.stringify({
        instruction: router.prompts.triageAndPlan,
        strategy: router.strategyPreset,
        task: context,
        responseShape: 'summary, subtasks[{title,instructions,tier}]'
      }), routerPlanSchema))
    },
    review: async (context) => {
      // Purpose: Review one handoff and return edits limited to pending work and a rule suggestion.
      return routerReviewSchema.parse(await runCodex(router, agent.command, JSON.stringify({
        instruction: `${router.prompts.reviewAndAdjust}\n\n${router.prompts.distillPlaybook}`,
        task: context,
        responseShape: 'pendingSubtasks[{title,instructions,tier}], playbookRule|null'
      }), routerReviewSchema))
    }
  }
}

async function runCodex<TSchema extends z.ZodType>(
  router: RouterConfig,
  command: string,
  prompt: string,
  schema: TSchema
): Promise<z.infer<TSchema>> {
  // Purpose: Run Codex in an empty temporary directory with filesystem writes blocked by its sandbox.
  const directory = mkdtempSync(join(tmpdir(), 'baton-router-'))
  const outputPath = join(directory, 'router-output.json')
  const schemaPath = join(directory, 'router-schema.json')
  try {
    writeFileSync(schemaPath, JSON.stringify(z.toJSONSchema(schema)), { encoding: 'utf8', mode: 0o600 })
    const args = [
      'exec',
      '--ignore-user-config',
      '--ignore-rules',
      '--ephemeral',
      '--skip-git-repo-check',
      '--sandbox', 'read-only',
      '--output-schema', schemaPath,
      '--output-last-message', outputPath,
      '--model', router.cliConfig.model,
      '-c', `model_reasoning_effort="${router.cliConfig.reasoningEffort}"`,
      '-'
    ]
    await runProcess(command, args, directory, prompt)
    if (statSync(outputPath).size > 1000000) throw new Error('CLI Router response exceeded the 1 MB output limit.')
    return schema.parse(JSON.parse(stripCodeFence(readFileSync(outputPath, 'utf8'))))
  } finally {
    // Purpose: Remove all transient Router files whether the process succeeds or fails.
    rmSync(directory, { recursive: true, force: true })
  }
}

function runProcess(command: string, args: string[], cwd: string, prompt: string): Promise<void> {
  // Purpose: Capture bounded Router diagnostics and terminate the complete process tree on timeout.
  return new Promise((resolve, reject) => {
    const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => {
      // Purpose: Keep string-valued host environment entries for the locally authenticated CLI.
      return typeof entry[1] === 'string'
    }))
    for (const key of Object.keys(environment)) {
      if (key.toLowerCase().startsWith('baton_') || key.toLowerCase() === 'electron_run_as_node') delete environment[key]
    }
    const child = spawn(command, args, {
      cwd,
      env: environment,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'ignore', 'pipe']
    })
    let stderr = ''
    let launchError: Error | null = null
    let timedOut = false
    child.stderr?.on('data', (chunk: Buffer) => {
      // Purpose: Keep only the tail of diagnostic output to cap Router subprocess memory.
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-12000)
    })
    child.stdin?.end(prompt, 'utf8')
    const finished = new Promise<number | null>((finish) => {
      // Purpose: Resolve process completion exactly once for timeout and exit handling.
      child.once('error', (error) => {
        launchError = error
      })
      child.once('close', (code) => finish(code))
    })
    const timer = setTimeout(() => {
      // Purpose: Stop an overlong Router call without leaving its process descendants behind.
      timedOut = true
      if (child.pid) {
        void terminateProcessTree(
          child.pid,
          () => child.exitCode === null && child.signalCode === null,
          finished,
          () => child.kill('SIGTERM')
        )
      }
    }, 90000)
    void finished.then((exitCode) => {
      // Purpose: Convert one bounded subprocess exit into a concise Router result or actionable error.
      clearTimeout(timer)
      if (timedOut) reject(new Error('CLI Router timed out after 90 seconds.'))
      else if (launchError) reject(launchError)
      else if (exitCode !== 0) reject(new Error(`CLI Router exited with code ${exitCode ?? 'unknown'}: ${stderr.trim()}`))
      else resolve()
    }).catch((error: unknown) => {
      // Purpose: Surface process completion failures through the awaiting Router operation.
      clearTimeout(timer)
      reject(error)
    })
  })
}

function stripCodeFence(value: string): string {
  // Purpose: Accept a single optional JSON code fence while keeping schema validation authoritative.
  return value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
}
