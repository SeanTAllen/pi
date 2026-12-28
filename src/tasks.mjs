import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { result } from './result.mjs'

// Pi replaces extension instances on /resume. Tasks still belong to the original conversation.
const sessions = globalThis[Symbol.for('seantallen.pi.tasks')] ??= new Map()
const outputLimit = 65536

function snapshot(task, includeOutput = true) {
  const { id, kind, label, state, exitCode, signal, output, truncated } = task
  const info = { id, kind, label, state, exitCode, signal }
  return includeOutput ? { ...info, output, truncated } : info
}

function summary(task) {
  const value = snapshot(task)
  if (value.kind === 'command' && value.output.length > 2000) {
    value.output = value.output.slice(-2000)
    value.truncated = true
  }
  return JSON.stringify(value)
}

function shell(command, cwd, signal, write) {
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32'
    const child = spawn(command, {
      cwd, shell: true, detached: group, stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', write)
    }
    function cancel() {
      if (!child.pid) return
      try {
        if (group) process.kill(-child.pid, 'SIGKILL')
        else child.kill()
      } catch (error) {
        if (error.code !== 'ESRCH') reject(error)
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    child.once('error', reject)
    child.once('close', (exitCode, signalName) => {
      signal.removeEventListener('abort', cancel)
      resolve({ exitCode, signal: signalName })
    })
  })
}

export function registerTasks(pi) {
  let owner, context, sending
  function deliver() {
    if (!owner || sending || !context.isIdle()) return
    const task = owner.pending.values().next().value
    if (!task) return
    sending = task
    pi.sendMessage({
      customType: 'task-result', content: summary(task), display: true,
      details: { id: task.id },
    }, { triggerTurn: true, deliverAs: 'followUp' })
  }

  pi.on('session_start', (_, ctx) => {
    context = ctx
    const id = ctx.sessionManager.getSessionId()
    owner = sessions.get(id) ?? { tasks: new Map(), pending: new Map() }
    sessions.set(id, owner)
    owner.deliver = deliver
    if (!owner.pending.size) return
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== 'custom_message' || entry.customType !== 'task-result') continue
      const task = owner.tasks.get(entry.details?.id)
      if (task) owner.pending.delete(task.id)
    }
    setImmediate(deliver)
  })
  pi.on('message_end', ({ message }) => {
    if (sending && message.customType === 'task-result' && message.details?.id === sending.id) {
      owner.pending.delete(sending.id)
      sending = undefined
    }
  })
  pi.on('agent_settled', deliver)
  for (const event of ['session_compact', 'session_compact_failed']) {
    pi.on(event, () => { setImmediate(deliver) })
  }
  pi.on('session_shutdown', async ({ reason }) => {
    if (owner?.deliver === deliver) owner.deliver = undefined
    owner = context = sending = undefined
    if (reason !== 'quit') return
    const stops = []
    for (const { tasks } of sessions.values()) {
      for (const task of tasks.values()) {
        task.controller?.abort()
        stops.push(task.done)
      }
    }
    sessions.clear()
    await Promise.allSettled(stops)
  })

  function start(kind, label, run) {
    if (!label.trim()) throw Error('Supply a nonempty command or assignment.')
    const home = owner
    const controller = new AbortController()
    const task = {
      id: randomUUID(), label, kind, state: 'running', controller,
      output: '', truncated: false,
    }
    home.tasks.set(task.id, task)
    const write = text => {
      const all = task.output + text
      task.truncated ||= all.length > outputLimit
      task.output = all.slice(-outputLimit)
    }
    task.done = (async () => {
      try {
        const outcome = await run(controller.signal, write)
        Object.assign(task, outcome)
        task.state = kind === 'command' && outcome.exitCode !== 0 ? 'failed' : 'completed'
      } catch (error) {
        task.state = 'failed'
        write(error.message)
      }
      if (controller.signal.aborted) task.state = 'cancelled'
      task.controller = undefined
      home.pending.set(task.id, task)
      home.deliver?.()
    })()
    return result(snapshot(task, false))
  }

  pi.registerTool({
    name: 'background', label: 'Background command',
    description: 'Run a shell command in the background. Returns an ID immediately. The result arrives automatically. Use tasks to check output or cancel.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    async execute(_, { command }, _signal, _update, ctx) {
      return start('command', command, (signal, write) => shell(command, ctx.cwd, signal, write))
    },
  })
  pi.registerTool({
    name: 'tasks', label: 'Tasks',
    description: 'List this conversation’s tasks, inspect recent output, or cancel a running task. Supply id for inspect or cancel.',
    parameters: {
      type: 'object', required: ['action'],
      properties: { action: { type: 'string', enum: ['list','inspect','cancel'] }, id: { type: 'string' } },
    },
    async execute(_, { action, id }) {
      if (action === 'list') return result([...owner.tasks.values()].map(t => snapshot(t, false)))
      if (!id) throw Error('Supply the task ID to inspect or cancel.')
      const task = owner.tasks.get(id)
      if (!task) throw Error('Unknown task ID for this conversation.')
      if (action === 'cancel' && task.controller) {
        task.controller.abort()
        await task.done
      }
      return result(snapshot(task))
    },
  })
  return start
}
