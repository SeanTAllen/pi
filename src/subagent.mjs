import { createAgentSession, getAgentDir, DefaultResourceLoader, SessionManager } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const builtins = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell']

function fork(manager, parent) {
  const messages = parent.buildSessionProjection().messages
  // The current assistant message may include sibling calls without results yet.
  const last = messages.findLastIndex(m => m.role === 'assistant')
  const calls = last < 0 ? [] : messages[last].content.filter(c => c.type === 'toolCall')
  const results = new Set(messages.slice(last + 1).filter(m => m.role === 'toolResult').map(m => m.toolCallId))
  const end = calls.some(call => !results.has(call.id)) ? last : messages.length
  for (const message of messages.slice(0, end)) {
    if (message.role === 'toolResult' && message.toolName === 'zulip') {
      manager.appendMessage({ ...message, details: undefined, content: [{ type: 'text', text: 'Parent Zulip session' }] })
    } else {
      manager.appendMessage(structuredClone(message))
    }
  }
}

async function runChild(options, signal, write) {
  const loader = new DefaultResourceLoader({
    cwd: options.cwd, agentDir: getAgentDir(), noExtensions: true, disabledBuiltinExtensions: ['mcp'],
  })
  await loader.reload()
  signal.throwIfAborted()
  const { session } = await createAgentSession({ ...options, resourceLoader: loader })
  const abort = () => { void session.abort() }
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    await session.prompt(options.assignment, { expandPromptTemplates: false })
    const last = session.messages.at(-1)
    if (last?.role !== 'assistant' || last.stopReason !== 'stop') {
      throw Error(last?.errorMessage ?? 'Child did not finish its report.')
    }
    write(session.getLastAssistantText() || '(empty report)')
  } finally {
    signal.removeEventListener('abort', abort)
    session.dispose()
    await session.modelRuntime.dispose()
  }
}

export function registerSubagents(pi, start) {
  pi.registerTool({
    name: 'subagent', label: 'Subagent',
    description: 'Start a background Pi assignment and return a task ID. Reports arrive automatically. Children share the working directory. Choose fresh history (default) or fork, provider/model, and a subset of your active built-in tools.',
    parameters: Type.Object({
      assignment: Type.String(),
      history: Type.Optional(Type.Union([Type.Literal('fresh'), Type.Literal('fork')])),
      model: Type.Optional(Type.String()),
      tools: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_, args, _signal, _update, ctx) {
      const active = pi.getActiveTools().filter(name => builtins.includes(name))
      const tools = args.tools ?? active
      for (const name of tools) {
        if (!active.includes(name)) throw Error('Unavailable child tool: ' + name)
      }
      let model = ctx.model
      if (args.model !== undefined) {
        const slash = args.model.indexOf('/')
        if (slash < 1) throw Error('Use provider/model for a child model.')
        model = ctx.modelRegistry.find(args.model.slice(0, slash), args.model.slice(slash + 1))
      }
      if (!model) throw Error('Unknown child model.')
      const sessionManager = SessionManager.inMemory(ctx.cwd)
      if (args.history === 'fork') fork(sessionManager, ctx.sessionManager)
      const options = { cwd: ctx.cwd, sessionManager, tools, model, assignment: args.assignment }
      return start('agent', args.assignment, (signal, write) => runChild(options, signal, write))
    },
  })
}
