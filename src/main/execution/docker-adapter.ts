import { execFile } from 'node:child_process'
import { bindAbortSignal, buildAgentArguments, type AgentAdapter, type AgentLaunchOptions, type AgentRunHandle } from './agent-adapter'
import { HeadlessAgentAdapter } from './headless-adapter'
import { PtyAgentAdapter } from './pty-adapter'

const containerCliPath = '/opt/baton/bin/sa-cli.cjs'

export class DockerAgentAdapter implements AgentAdapter {
  private readonly headless = new HeadlessAgentAdapter()
  private readonly pty = new PtyAgentAdapter()

  constructor(private readonly cliEntryPath: string, private readonly dockerCliPath: string) {
    // Purpose: Configure Docker mounts for the app-owned assignment callback CLI.
  }

  async start(options: AgentLaunchOptions): Promise<AgentRunHandle> {
    // Purpose: Run the configured agent in an ephemeral container with only its worktree and callback spool mounted.
    const image = options.agent.dockerImage
    const callbackDirectory = options.callbackDirectory
    if (!image || !callbackDirectory) throw new Error('Docker mode requires an image and callback directory.')
    const containerName = `baton-${options.assignmentId.replaceAll('-', '')}`
    const containerEnvironment = [
      ['BATON_ASSIGNMENT_ID', options.assignmentId],
      ['BATON_PROJECT_ID', options.environment.BATON_PROJECT_ID ?? ''],
      ['BATON_WORKTREE_PATH', '/workspace'],
      ['BATON_AGENT_ID', options.agent.id],
      ['BATON_MODEL', options.modelId],
      ['BATON_REASONING_EFFORT', options.reasoningEffort],
      ['BATON_CALLBACK_DIR', '/run/baton']
    ]
    const dockerArguments = [
      'run', '--rm', '--init', '--name', containerName, '--label', 'ai.baton.managed=true',
      '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=512',
      '--workdir', '/workspace',
      '--volume', `${dockerPath(options.cwd)}:/workspace`,
      '--volume', `${dockerPath(callbackDirectory)}:/run/baton`,
      '--volume', `${dockerPath(this.cliEntryPath)}:${containerCliPath}:ro`,
      '--volume', `${dockerPath(this.dockerCliPath)}:/usr/local/bin/sa-cli:ro`,
      ...containerEnvironment.flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      '--entrypoint', options.agent.command,
      image,
      ...buildAgentArguments(options)
    ]
    const innerController = new AbortController()
    const launchOptions: AgentLaunchOptions = {
      ...options,
      agent: { ...options.agent, command: 'docker', argsTemplate: [] },
      cwd: process.cwd(),
      environment: options.environment,
      argumentOverride: dockerArguments,
      signal: innerController.signal
    }
    const adapter = options.agent.mode === 'pty' ? this.pty : this.headless
    const childHandle = await adapter.start(launchOptions)
    const handle: AgentRunHandle = {
      pid: childHandle.pid,
      finished: childHandle.finished,
      write: (data) => {
        // Purpose: Forward terminal input to the Docker CLI when an interactive container is attached.
        childHandle.write(data)
      },
      resize: (columns, rows) => {
        // Purpose: Forward terminal dimensions through the attached Docker pseudo-terminal.
        childHandle.resize(columns, rows)
      },
      terminate: async () => {
        // Purpose: Stop the daemon-managed container before terminating its local Docker client.
        await stopContainer(containerName)
        innerController.abort()
        await childHandle.terminate()
      }
    }
    bindAbortSignal(options.signal, handle)
    return handle
  }
}

function dockerPath(path: string): string {
  // Purpose: Convert host paths to Docker CLI volume syntax on Windows and POSIX systems.
  return path.replaceAll('\\', '/')
}

function stopContainer(containerName: string): Promise<void> {
  // Purpose: Ask the Docker daemon to stop the specific assignment container during cancellation.
  return new Promise((resolve) => {
    execFile('docker', ['stop', '--time', '3', containerName], { windowsHide: true, timeout: 5000 }, () => resolve())
  })
}

export function stopOrphanedDockerContainers(): Promise<void> {
  // Purpose: Stop containers left behind by a forced exit before recovering their persisted assignments.
  return new Promise((resolve) => {
    execFile('docker', ['ps', '--quiet', '--filter', 'label=ai.baton.managed=true'], {
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 128 * 1024,
      encoding: 'utf8'
    }, (error, stdout) => {
      if (error) {
        resolve()
        return
      }
      const containerIds = stdout.trim().split(/\r?\n/).filter((id) => /^[a-f0-9]{12,64}$/i.test(id))
      if (!containerIds.length) {
        resolve()
        return
      }
      execFile('docker', ['stop', '--time', '3', ...containerIds], {
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 128 * 1024
      }, () => resolve())
    })
  })
}
