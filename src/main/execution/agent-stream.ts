import { z } from 'zod'
import type { OutputStream } from './agent-adapter'

const progressEventSchema = z.object({
  type: z.literal('progress'),
  milestone: z.string().trim().min(1).max(200),
  percent: z.number().min(0).max(100).nullable().optional(),
  message: z.string().max(4000).optional()
}).strict()

const resultEventSchema = z.object({
  type: z.literal('result'),
  summary: z.string().max(12000),
  discoveries: z.array(z.string().max(2000)).max(50).optional(),
  unresolvedRisks: z.array(z.string().max(2000)).max(50).optional(),
  costUsd: z.number().nonnegative().nullable().optional(),
  sessionId: z.string().max(300).optional()
}).strict()

const sessionEventSchema = z.object({ type: z.literal('session'), sessionId: z.string().min(1).max(300) }).strict()

const protocolEventSchema = z.discriminatedUnion('type', [progressEventSchema, resultEventSchema, sessionEventSchema])

export type ProtocolEvent = z.infer<typeof protocolEventSchema>

interface StreamCallbacks {
  onOutput(stream: OutputStream, text: string): void
  onProtocolEvent(event: ProtocolEvent): void
  secret: string
}

export interface AgentStreamParser {
  push(stream: OutputStream, chunk: string): void
  flush(stream: OutputStream): void
}

export function createAgentStreamParser(callbacks: StreamCallbacks): AgentStreamParser {
  // Purpose: Stream bounded, credential-redacted text while recognizing protocol JSON lines.
  const buffers = new Map<OutputStream, string>()

  function push(stream: OutputStream, chunk: string): void {
    // Purpose: Emit sanitized output immediately and parse complete bounded protocol lines.
    if (!chunk) return
    const safeChunk = callbacks.secret ? chunk.replaceAll(callbacks.secret, '[redacted]') : chunk
    callbacks.onOutput(stream, safeChunk)
    const combined = (buffers.get(stream) ?? '') + safeChunk
    const lines = combined.split(/\r?\n/)
    buffers.set(stream, lines.pop() ?? '')
    for (const line of lines) parseProtocolLine(line, callbacks.onProtocolEvent)
    if ((buffers.get(stream)?.length ?? 0) > 65536) {
      parseProtocolLine(buffers.get(stream) ?? '', callbacks.onProtocolEvent)
      buffers.set(stream, '')
    }
  }

  function flush(stream: OutputStream): void {
    // Purpose: Parse the final unterminated JSON line when a child stream closes.
    parseProtocolLine(buffers.get(stream) ?? '', callbacks.onProtocolEvent)
    buffers.set(stream, '')
  }

  return { push, flush }
}

function parseProtocolLine(line: string, onEvent: (event: ProtocolEvent) => void): void {
  // Purpose: Treat unrecognized CLI output as text and forward only valid structured events.
  if (!line.trim()) return
  const parsedJson = parseJsonLine(line)
  if (!parsedJson.success) return
  const event = protocolEventSchema.safeParse(parsedJson.data)
  if (event.success) onEvent(event.data)
}

function parseJsonLine(line: string): { success: true; data: unknown } | { success: false } {
  // Purpose: Parse one untrusted output line without turning ordinary text into a process error.
  try {
    return { success: true, data: JSON.parse(line) as unknown }
  } catch {
    return { success: false }
  }
}
