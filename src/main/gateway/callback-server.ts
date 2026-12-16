import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { URL } from 'node:url'
import { z } from 'zod'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { AgentResult } from '../../shared/execution-contracts'
import type { AssignmentTokenStore } from './assignment-token-store'
import { askSchema, escalationSchema, progressSchema, resultSchema, socketEventSchema } from './callback-protocol'

const MAX_BODY_BYTES = 64 * 1024

export interface CallbackHandlers {
  progress(assignmentId: string, input: z.infer<typeof progressSchema>): void | Promise<void>
  ask(assignmentId: string, question: string): Promise<string>
  result(assignmentId: string, input: AgentResult): void | Promise<void>
  escalate(assignmentId: string, reason: string): void | Promise<void>
}

export class CallbackServer {
  private readonly server: Server
  private readonly sockets: WebSocketServer
  private readonly lastProgressAt = new Map<string, number>()

  constructor(private readonly tokens: AssignmentTokenStore, private readonly handlers: CallbackHandlers) {
    // Purpose: Create the loopback-only HTTP server and authenticated WebSocket upgrade handler.
    this.server = createServer((request, response) => {
      // Purpose: Route one callback request and contain expected parsing and handler failures.
      void this.handleRequest(request, response)
    })
    this.sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES })
    this.server.on('upgrade', (request, socket, head) => {
      // Purpose: Accept only assignment-scoped authenticated WebSocket streams.
      void this.handleUpgrade(request, socket, head)
    })
  }

  async start(): Promise<string> {
    // Purpose: Bind the callback gateway only to loopback on an operating-system-selected port.
    this.server.listen(0, '127.0.0.1')
    await once(this.server, 'listening')
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('Callback gateway did not receive a TCP port.')
    return `http://127.0.0.1:${address.port}`
  }

  async close(): Promise<void> {
    // Purpose: Close active callback sockets and the loopback listener before database shutdown.
    for (const socket of this.sockets.clients) socket.close(1001, 'Baton is shutting down')
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error) {
          reject(error)
          return
        }
        resolve()
      })
    })
    this.sockets.close()
    this.lastProgressAt.clear()
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Purpose: Authenticate, parse and dispatch one bounded callback endpoint request.
    if (request.method !== 'POST') {
      sendJson(response, 405, { error: 'POST is required.' })
      return
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const match = url.pathname.match(/^\/internal\/assignments\/([^/]+)\/(progress|ask|result|escalate)$/)
    if (!match) {
      sendJson(response, 404, { error: 'Callback route was not found.' })
      return
    }
    const encodedAssignmentId = match[1]
    if (!encodedAssignmentId) {
      sendJson(response, 404, { error: 'Callback route was not found.' })
      return
    }
    const assignmentId = encodedAssignmentId
    const operation = match[2] as 'progress' | 'ask' | 'result' | 'escalate'
    if (!this.tokens.verify(assignmentId, singleHeader(request.headers.authorization), operation)) {
      sendJson(response, 401, { error: 'Assignment token is invalid or expired.' })
      return
    }
    if (!this.allowProgress(assignmentId, operation, response)) return
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
      sendJson(response, 415, { error: 'Content-Type must be application/json.' })
      return
    }
    try {
      const body = await readJsonBody(request)
      await this.dispatchHttpCallback(assignmentId, operation, body, response)
    } catch (error) {
      sendJson(response, error instanceof RequestBodyTooLarge ? 413 : 400, {
        error: error instanceof Error ? error.message : 'Callback request was invalid.'
      })
    }
  }

  private async dispatchHttpCallback(
    assignmentId: string,
    operation: 'progress' | 'ask' | 'result' | 'escalate',
    body: unknown,
    response: ServerResponse
  ): Promise<void> {
    // Purpose: Validate the operation payload and call only its assignment-scoped handler.
    if (operation === 'progress') {
      const input = progressSchema.parse(body)
      await this.handlers.progress(assignmentId, input)
      sendJson(response, 202, { accepted: true })
      return
    }
    if (operation === 'ask') {
      const input = askSchema.parse(body)
      const answer = await this.handlers.ask(assignmentId, input.question)
      sendJson(response, 200, { answer })
      return
    }
    if (operation === 'result') {
      const input = resultSchema.parse(body)
      await this.handlers.result(assignmentId, input)
      sendJson(response, 202, { accepted: true })
      return
    }
    const input = escalationSchema.parse(body)
    await this.handlers.escalate(assignmentId, input.reason)
    sendJson(response, 202, { accepted: true })
  }

  private async handleUpgrade(
    request: IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer
  ): Promise<void> {
    // Purpose: Validate the WebSocket route and bearer token before completing an upgrade.
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const match = url.pathname.match(/^\/internal\/assignments\/([^/]+)\/stream$/)
    if (!match) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    const encodedAssignmentId = match[1]
    if (!encodedAssignmentId) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    const assignmentId = encodedAssignmentId
    const authorization = singleHeader(request.headers.authorization)
    if (!this.tokens.verify(assignmentId, authorization, 'progress')) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    this.sockets.handleUpgrade(request, socket, head, (webSocket) => {
      // Purpose: Attach validated callback messages to the assignment dispatcher.
      webSocket.on('message', (raw) => {
        void this.handleSocketMessage(webSocket, assignmentId, authorization, raw)
      })
    })
  }

  private async handleSocketMessage(
    socket: WebSocket,
    assignmentId: string,
    authorization: string | undefined,
    raw: RawData
  ): Promise<void> {
    // Purpose: Recheck token scope for each bounded WebSocket event and acknowledge its result.
    const parsedJson = parseJson(raw)
    if (parsedJson === null) {
      socket.close(1008, 'Invalid JSON')
      return
    }
    const event = socketEventSchema.safeParse(parsedJson)
    if (!event.success) {
      socket.close(1008, 'Invalid callback event')
      return
    }
    const operation = event.data.type
    if (!this.tokens.verify(assignmentId, authorization, operation)) {
      socket.close(1008, 'Assignment token is invalid or expired')
      return
    }
    if (operation === 'progress' && !this.allowSocketProgress(assignmentId)) {
      socket.send(JSON.stringify({ accepted: false, error: 'Progress rate limit exceeded.' }))
      return
    }
    try {
      if (operation === 'progress') await this.handlers.progress(assignmentId, event.data)
      if (operation === 'result') await this.handlers.result(assignmentId, event.data)
      if (operation === 'escalate') await this.handlers.escalate(assignmentId, event.data.reason)
      socket.send(JSON.stringify({ accepted: true }))
    } catch {
      socket.send(JSON.stringify({ accepted: false, error: 'Callback could not be processed.' }))
    }
  }

  private allowProgress(
    assignmentId: string,
    operation: 'progress' | 'ask' | 'result' | 'escalate',
    response: ServerResponse
  ): boolean {
    // Purpose: Bound progress write frequency while leaving asks, results and escalations responsive.
    if (operation !== 'progress') return true
    if (this.allowSocketProgress(assignmentId)) return true
    sendJson(response, 429, { error: 'Progress rate limit exceeded.' })
    return false
  }

  private allowSocketProgress(assignmentId: string): boolean {
    // Purpose: Limit each assignment to one persisted progress event per second.
    const now = Date.now()
    if (now - (this.lastProgressAt.get(assignmentId) ?? 0) < 1000) return false
    this.lastProgressAt.set(assignmentId, now)
    return true
  }
}

class RequestBodyTooLarge extends Error {}

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  // Purpose: Read at most 64 KiB of JSON from a callback request before parsing.
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    request.on('data', (chunk: Buffer) => {
      // Purpose: Stop retaining body chunks immediately after the configured size ceiling.
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    request.once('error', reject)
    request.once('end', () => {
      // Purpose: Convert a complete bounded request body into one untrusted JSON value.
      if (tooLarge) {
        reject(new RequestBodyTooLarge('Callback body exceeds 64 KiB.'))
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        reject(new Error('Callback body must contain valid JSON.'))
      }
    })
  })
}

function parseJson(data: RawData): unknown | null {
  // Purpose: Parse a WebSocket frame as JSON and reject malformed callback payloads.
  try {
    return JSON.parse(data.toString()) as unknown
  } catch {
    return null
  }
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  // Purpose: Accept exactly one Authorization header value for bearer verification.
  if (Array.isArray(value)) return undefined
  return value
}

function sendJson(response: ServerResponse, status: number, body: object): void {
  // Purpose: Send a bounded JSON response with no cross-origin access enabled.
  const payload = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) })
  response.end(payload)
}

function rejectUpgrade(socket: import('node:stream').Duplex, status: number, message: string): void {
  // Purpose: Reject invalid WebSocket requests before they become established connections.
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}
