import { client, listen } from './listener.mjs'
import { register, savedBot, credentials, EnrollmentError } from './enrollment.mjs'
import { result } from './result.mjs'

function connection(pi, ctx) {
  const session = ctx.sessionManager.getSessionId()
  const controller = new AbortController()
  const { signal } = controller
  const pending = []
  const seen = new Set()
  let sending = false
  let binding, polling, starting, state = 'Not registered', verified = false

  function status(text) {
    if (signal.aborted) return
    state = text
    ctx.ui.setStatus('zulip', 'Zulip · ' + (verified ? binding.name + ' · ' : '') + text)
    pi.events.emit('zulip:status', text)
  }

  function info() {
    return verified ? { state, name: binding.name, bot: binding.bot, profile: binding.file } : { state }
  }

  function flush() {
    if (signal.aborted || sending || !pending.length || !ctx.isIdle()) return
    const batch = pending.splice(0, 20)
    const content = batch.map(n => n.id
      ? 'Zulip ' + n.kind + ': ' + binding.site + '/#narrow/id/' + n.id
      : 'Zulip reconnected. You may have missed messages. Check your work topics.').join('\n')
    sending = true
    pi.sendMessage({
      customType: 'zulip', content, display: true,
      details: { ids: batch.filter(n => n.id).map(n => n.id) },
    }, { triggerTurn: true, deliverAs: 'followUp' })
  }

  function notice(n) {
    if (signal.aborted || seen.has(n.id)) return
    if (n.id) seen.add(n.id)
    pending.push(n)
    flush()
  }

  async function connect(enroll) {
    binding = savedBot(session)
    if (!binding && !enroll) return
    status('Connecting')
    binding ??= await register(session, signal)
    signal.throwIfAborted()
    let auth = credentials(binding)
    const first = Promise.withResolvers()
    polling = listen({
      api: client(auth, signal), signal, bot: binding.bot, notice,
      onVerified: () => { verified = true },
      onGap: () => notice({ kind: 'gap' }),
      status(text) {
        status(text)
        first.resolve()
      },
      refresh() {
        const fresh = credentials(binding)
        if (fresh.key === auth.key) return
        auth = fresh
        verified = false
        return client(auth, signal)
      },
    }).catch(() => status('Check the saved Zulip profile')).finally(() => {
      polling = undefined
      verified = false
      first.resolve()
    })
    await first.promise
  }

  function start(enroll) {
    if (!starting && !polling) {
      starting = connect(enroll).catch(error => {
        status(error instanceof EnrollmentError ? error.message : 'Cannot verify the Zulip bot. Check the connection and profile.')
      }).finally(() => { starting = undefined })
    }
    return starting
  }

  return {
    start, info, flush,
    received() { sending = false },
    async stop() {
      controller.abort()
      await Promise.allSettled([starting, polling])
    },
  }
}

export function registerZulip(pi) {
  let current
  pi.on('session_start', (_, ctx) => {
    current = connection(pi, ctx)
    void current.start(false)
  })
  pi.on('message_end', ({ message }) => {
    if (message.customType === 'zulip') current?.received()
  })
  pi.on('agent_settled', () => current?.flush())
  for (const event of ['session_compact', 'session_compact_failed']) {
    pi.on(event, () => {
      const owner = current
      setImmediate(() => owner?.flush())
    })
  }
  pi.on('session_shutdown', async () => {
    const old = current
    current = undefined
    await old?.stop()
  })

  async function request(action) {
    const owner = current
    if (action === 'register') await owner.start(true)
    if (owner !== current) throw Error('Conversation changed.')
    return owner.info()
  }
  pi.registerTool({
    name: 'zulip', label: 'Zulip',
    description: 'Register this conversation on Zulip or check status. Use the returned profile path with the Zulip skill for reads and replies. Never print profile contents.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['register','status'] } }, required: ['action'] },
    async execute(_, { action }) { return result(await request(action)) },
  })
  pi.registerCommand('zulip', {
    description: 'Connect this conversation to Zulip, or use /zulip status',
    async handler(args, ctx) {
      const action = args.trim() || 'register'
      if (action !== 'register' && action !== 'status') return ctx.ui.notify('Use /zulip or /zulip status', 'warning')
      const info = await request(action)
      ctx.ui.notify([info.state, info.name].filter(Boolean).join(' · '), 'info')
    },
  })
}
