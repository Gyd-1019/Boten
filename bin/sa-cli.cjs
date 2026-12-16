#!/usr/bin/env node
'use strict'

const { randomUUID } = require('node:crypto')
const { readFile, rename, rm, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const commands = new Set(['progress', 'ask', 'result', 'escalate'])

async function main() {
  // Purpose: Send one assignment-scoped callback to the local Baton gateway.
  const [operation, ...args] = process.argv.slice(2)
  if (operation === 'info') {
    printAssignmentInfo()
    return
  }
  if (!commands.has(operation)) {
    printUsage()
    process.exitCode = 2
    return
  }
  const input = requiredEnvironment()
  const payload = buildPayload(operation, parseOptions(args))
  if (input.callbackDirectory) {
    const responseBody = await sendSpoolCallback(input.callbackDirectory, operation, payload)
    if (operation === 'ask') process.stdout.write(`${responseBody.answer}\n`)
    else process.stdout.write('Callback accepted.\n')
    return
  }
  const response = await fetch(`${input.gatewayUrl}/internal/assignments/${encodeURIComponent(input.assignmentId)}/${operation}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${input.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000)
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || `Callback failed with status ${response.status}.`)
  if (operation === 'ask') process.stdout.write(`${body.answer}\n`)
  else process.stdout.write('Callback accepted.\n')
}

function requiredEnvironment() {
  // Purpose: Read the short-lived assignment credentials provided only to the agent process.
  const gatewayUrl = process.env.BATON_GATEWAY_URL
  const assignmentId = process.env.BATON_ASSIGNMENT_ID
  const token = process.env.BATON_ASSIGNMENT_TOKEN
  const callbackDirectory = process.env.BATON_CALLBACK_DIR
  if (!assignmentId) throw new Error('This CLI must run inside an active Baton assignment.')
  if (callbackDirectory) return { assignmentId, callbackDirectory }
  if (!gatewayUrl || !token) throw new Error('This CLI must run inside an active Baton assignment.')
  return { gatewayUrl, assignmentId, token }
}

async function sendSpoolCallback(directory, operation, payload) {
  // Purpose: Exchange one Docker callback through atomic files on the private assignment mount.
  const requestId = randomUUID()
  const requestPath = join(directory, `${requestId}.request.json`)
  const temporaryPath = `${requestPath}.tmp`
  const responsePath = join(directory, `${requestId}.response.json`)
  await writeFile(temporaryPath, JSON.stringify({ type: operation, ...payload }), { encoding: 'utf8', flag: 'wx' })
  await rename(temporaryPath, requestPath)
  const deadline = Date.now() + (operation === 'ask' ? 5 * 60 * 1000 : 30000)
  while (Date.now() < deadline) {
    try {
      const response = JSON.parse(await readFile(responsePath, 'utf8'))
      await rm(responsePath, { force: true })
      if (!response.accepted) throw new Error(response.error || 'Callback could not be processed.')
      return response
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await delay(100)
    }
  }
  await rm(requestPath, { force: true })
  throw new Error('No response was received from the Baton callback channel.')
}

function parseOptions(args) {
  // Purpose: Convert CLI flags into a bounded key-value object without evaluating shell text.
  const options = Object.create(null)
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index]
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`)
    const value = args[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${key}`)
    options[key.slice(2)] = value
    index += 1
  }
  return options
}

function buildPayload(operation, options) {
  // Purpose: Build the callback shape required by the selected gateway endpoint.
  if (operation === 'progress') {
    const percent = options.percent === undefined ? null : Number(options.percent)
    if (percent !== null && !Number.isFinite(percent)) throw new Error('--percent must be a number.')
    return { milestone: options.milestone || 'Working', percent, message: options.message || '' }
  }
  if (operation === 'ask') return { question: options.question || '' }
  if (operation === 'escalate') return { reason: options.reason || '' }
  const payload = options.payload
  if (!payload) throw new Error('result requires --payload with a JSON object.')
  const parsed = JSON.parse(payload)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('--payload must be a JSON object.')
  return parsed
}

function printAssignmentInfo() {
  // Purpose: Show non-secret assignment context for CLI agents and local diagnostics.
  const values = [
    ['Assignment', process.env.BATON_ASSIGNMENT_ID],
    ['Project', process.env.BATON_PROJECT_ID],
    ['Worktree', process.env.BATON_WORKTREE_PATH],
    ['Model', process.env.BATON_MODEL],
    ['Reasoning', process.env.BATON_REASONING_EFFORT],
    ['Gateway', process.env.BATON_GATEWAY_URL || process.env.BATON_CALLBACK_DIR]
  ]
  for (const [label, value] of values) {
    if (value) process.stdout.write(`${label}: ${value}\n`)
  }
}

function printUsage() {
  // Purpose: Document the supported progress, question, result and escalation callbacks.
  process.stderr.write('Usage: sa-cli progress --milestone TEXT [--percent N] [--message TEXT]\n')
  process.stderr.write('       sa-cli ask --question TEXT\n')
  process.stderr.write('       sa-cli result --payload JSON\n')
  process.stderr.write('       sa-cli escalate --reason TEXT\n')
  process.stderr.write('       sa-cli info\n')
}

main().catch((error) => {
  // Purpose: Return a concise callback failure without printing the assignment token.
  process.stderr.write(`${error instanceof Error ? error.message : 'Callback failed.'}\n`)
  process.exitCode = 1
})
