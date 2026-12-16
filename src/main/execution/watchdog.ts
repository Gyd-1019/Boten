export type WatchdogReason = 'execution-timeout' | 'no-output-timeout'

interface WatchdogState {
  startedAt: number
  lastActivityAt: number
  timeoutMs: number
  idleTimeoutMs: number
  waitingForReply: boolean
  timer: NodeJS.Timeout
  onTimeout(reason: WatchdogReason): void
}

export class AssignmentWatchdog {
  private readonly assignments = new Map<string, WatchdogState>()

  start(
    assignmentId: string,
    timeoutMs: number,
    idleTimeoutMs: number,
    onTimeout: (reason: WatchdogReason) => void
  ): void {
    // Purpose: Monitor total runtime and silence while allowing agents to wait for a human reply.
    const now = Date.now()
    const state: WatchdogState = {
      startedAt: now,
      lastActivityAt: now,
      timeoutMs,
      idleTimeoutMs,
      waitingForReply: false,
      timer: setInterval(() => this.check(assignmentId), 1000),
      onTimeout
    }
    state.timer.unref()
    this.assignments.set(assignmentId, state)
  }

  touch(assignmentId: string): void {
    // Purpose: Refresh the inactivity clock on output or a valid callback.
    const state = this.assignments.get(assignmentId)
    if (state) state.lastActivityAt = Date.now()
  }

  setWaitingForReply(assignmentId: string, waiting: boolean): void {
    // Purpose: Suspend only silence detection while a callback awaits user input.
    const state = this.assignments.get(assignmentId)
    if (!state) return
    state.waitingForReply = waiting
    state.lastActivityAt = Date.now()
  }

  stop(assignmentId: string): void {
    // Purpose: Release a watchdog timer after its assignment finishes or is cancelled.
    const state = this.assignments.get(assignmentId)
    if (!state) return
    clearInterval(state.timer)
    this.assignments.delete(assignmentId)
  }

  close(): void {
    // Purpose: Stop all watchdog timers before the application closes its database.
    for (const [assignmentId, state] of this.assignments) {
      clearInterval(state.timer)
      this.assignments.delete(assignmentId)
    }
  }

  private check(assignmentId: string): void {
    // Purpose: Detect the first total-runtime or output-inactivity deadline for one assignment.
    const state = this.assignments.get(assignmentId)
    if (!state) return
    const now = Date.now()
    if (now - state.startedAt >= state.timeoutMs) {
      this.stop(assignmentId)
      state.onTimeout('execution-timeout')
      return
    }
    if (!state.waitingForReply && now - state.lastActivityAt >= state.idleTimeoutMs) {
      this.stop(assignmentId)
      state.onTimeout('no-output-timeout')
    }
  }
}
