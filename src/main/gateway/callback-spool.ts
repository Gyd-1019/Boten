import { mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callbackRequestSchema } from './callback-protocol'
import type { CallbackHandlers } from './callback-server'

const REQUEST_LIMIT_BYTES = 64 * 1024
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export class CallbackSpool {
  private timer: NodeJS.Timeout | null = null
  private pollTask: Promise<void> = Promise.resolve()
  private polling = false

  private constructor(readonly directory: string, private readonly assignmentId: string, private readonly handlers: CallbackHandlers) {
    // Purpose: Bind a private transient callback directory to one assignment's handlers.
  }

  static async create(assignmentId: string, handlers: CallbackHandlers): Promise<CallbackSpool> {
    // Purpose: Create a private per-assignment directory for Docker-safe callback exchange.
    return new CallbackSpool(await mkdtemp(join(tmpdir(), 'baton-callback-')), assignmentId, handlers)
  }

  start(): void {
    // Purpose: Poll completed CLI requests without exposing the host callback listener to Docker.
    this.timer = setInterval(() => {
      void this.poll()
    }, 100)
    this.timer.unref()
  }

  async close(): Promise<void> {
    // Purpose: Drain pending callback files and remove the temporary assignment channel.
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.pollTask
    await this.poll()
    await this.pollTask
    await rm(this.directory, { recursive: true, force: true })
  }

  private poll(): Promise<void> {
    // Purpose: Serialize directory scans so each callback request is dispatched once.
    if (this.polling) return this.pollTask
    this.polling = true
    this.pollTask = this.processRequests().catch((error: unknown) => {
      console.error('Baton could not process a container callback file:', error)
    }).finally(() => {
      this.polling = false
    })
    return this.pollTask
  }

  private async processRequests(): Promise<void> {
    // Purpose: Claim bounded request files atomically before dispatching their validated payloads.
    const requests = (await readdir(this.directory)).filter((name) => name.endsWith('.request.json')).slice(0, 32)
    await Promise.all(requests.map(async (name) => {
      // Purpose: Process one request independently so an awaited human answer does not block progress.
      const requestPath = join(this.directory, name)
      const processingPath = join(this.directory, `${name}.processing`)
      try {
        await rename(requestPath, processingPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
      const requestId = name.slice(0, -'.request.json'.length)
      if (!requestIdPattern.test(requestId)) {
        await rm(processingPath, { force: true })
        return
      }
      try {
        if ((await stat(processingPath)).size > REQUEST_LIMIT_BYTES) throw new Error('Callback request exceeds 64 KiB.')
        const input = callbackRequestSchema.parse(JSON.parse(await readFile(processingPath, 'utf8')))
        const result = await this.dispatch(input)
        await this.writeResponse(requestId, { accepted: true, ...result })
      } catch (error) {
        await this.writeResponse(requestId, {
          accepted: false,
          error: error instanceof Error ? error.message.slice(0, 1000) : 'Callback could not be processed.'
        })
      } finally {
        await rm(processingPath, { force: true })
      }
    }))
  }

  private async dispatch(input: ReturnType<typeof callbackRequestSchema.parse>): Promise<{ answer?: string }> {
    // Purpose: Route one parsed Docker callback to the assignment-scoped execution service.
    if (input.type === 'progress') {
      await this.handlers.progress(this.assignmentId, input)
      return {}
    }
    if (input.type === 'ask') return { answer: await this.handlers.ask(this.assignmentId, input.question) }
    if (input.type === 'result') {
      await this.handlers.result(this.assignmentId, input)
      return {}
    }
    await this.handlers.escalate(this.assignmentId, input.reason)
    return {}
  }

  private async writeResponse(requestId: string, response: object): Promise<void> {
    // Purpose: Publish one callback result atomically for the waiting sa-cli process.
    const responsePath = join(this.directory, `${requestId}.response.json`)
    const temporaryPath = `${responsePath}.tmp`
    await writeFile(temporaryPath, JSON.stringify(response), { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, responsePath)
  }
}
