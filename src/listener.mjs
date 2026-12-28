import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'

function mentions(html, bot) {
  const script = fileURLToPath(new URL('./mention.py', import.meta.url))
  const python = process.platform === 'win32' ? 'python' : 'python3'
  return new Promise((resolve, reject) => {
    const child = execFile(python, ['-I', script, String(bot)], { timeout: 5000 }, (error, out) => {
      if (error) reject(error)
      else resolve(out.trim() === '1')
    })
    child.stdin.on('error', reject)
    child.stdin.end(html)
  })
}

export async function classify(event, bot, api) {
  if (event.type !== 'message') return
  const { message: m, flags = [] } = event
  if (!Number.isSafeInteger(m.id) || m.id <= 0 || m.sender_id === bot) return
  if (flags.includes('mentioned') && await mentions(m.content, bot)) return 'mention'
  if (m.type !== 'stream') return
  if (flags.includes('stream_wildcard_mentioned')) return 'mention'
  try {
    const history = await api('messages', {
      anchor: m.id, include_anchor: false, num_before: 1, num_after: 0,
      narrow: [{ operator: 'with', operand: String(m.id) }, { operator: 'sender', operand: bot }]
    })
    if (history.messages.length) return 'topic reply'
    const followed = await api('messages', {
      message_ids: [m.id], narrow: [{ operator: 'is', operand: 'followed' }]
    })
    if (followed.messages.some(x => x.id === m.id)) return 'topic reply'
  } catch (e) {
    if (![403, 404].includes(e.status) && e.code !== 'BAD_NARROW') throw e
  }
}

export function profile(file) {
  const raw = readFileSync(file, 'utf8')
  const { site, email, key } = Object.fromEntries(raw.split(/\r?\n/)
    .filter(line => /^(site|email|key)\s*=/.test(line))
    .map(line => line.split(/=(.*)/).slice(0, 2).map(s => s.trim())))
  if (!site?.startsWith('https://') || new URL(site).origin !== site || !email || !key)
    throw Error('Invalid Zulip profile')
  return { site, email, key }
}

export function client(auth, signal) {
  const authorization = 'Basic ' + Buffer.from(auth.email + ':' + auth.key).toString('base64')
  return async (path, params = {}, method = 'GET') => {
    const query = new URLSearchParams(Object.entries(params).map(([k, v]) =>
      [k, typeof v === 'string' ? v : JSON.stringify(v)]))
    const response = await fetch(auth.site + '/api/v1/' + path + '?' + query, {
      method, headers: { authorization }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(100000)])
    })
    const data = await response.json().catch(error => {
      if (error instanceof SyntaxError && !response.ok) return {}
      throw error
    })
    if (!response.ok || data.result !== 'success')
      throw Object.assign(Error('Zulip HTTP ' + response.status), {
        status: response.status, code: data.code,
        retry: Number(response.headers.get('retry-after')) || Number(data.retry_after) || 0
      })
    return data
  }
}

export async function listen({ api, bot, signal, status, notice, onGap, onVerified, refresh, wait = delay }) {
  let queue, cursor = -1, backoff = 1, verified = false, ready = false
  let batch = [], gap = false, expiryDelay = 1000
  while (!signal.aborted) {
    try {
      if (!verified) {
        const me = await api('users/me')
        if (!me.is_bot || me.user_id !== bot) return status('Wrong bot')
        if ((await api('server_settings')).zulip_feature_level < 371) return status('Requires Zulip 10+')
        verified = true
        onVerified?.()
      }
      if (!batch.length) {
        const params = queue
          ? { queue_id: queue, last_event_id: cursor, ...(gap ? { dont_block: true } : {}) }
          : { dont_block: true, event_types: ['message'], apply_markdown: true }
        const result = await api('events', params)
        if (signal.aborted) return
        const recovered = queue && gap
        queue ??= result.queue_id
        if (!queue || !Array.isArray(result.events)) return status('Invalid queue')
        batch = result.events
        if (recovered) {
          gap = false
          expiryDelay = 1000
          onGap()
        }
      }
      while (batch.length && !signal.aborted) {
        const event = batch[0]
        if (event.id > cursor) {
          const kind = await classify(event, bot, api)
          if (signal.aborted) return
          if (kind) notice({ id: event.message.id, kind })
          cursor = event.id
        }
        batch.shift()
      }
      if (!ready && !gap && !signal.aborted) {
        status('Listening')
        ready = true
      }
      backoff = 1
    } catch (e) {
      if (signal.aborted) return
      ready = false
      if (e.code === 'BAD_EVENT_QUEUE_ID') {
        if (!gap) status('Queue expired. Reconnecting.')
        else {
          await wait(expiryDelay, undefined, { signal }).catch(err => { if (!signal.aborted) throw err })
          expiryDelay = Math.min(30000, expiryDelay * 2)
        }
        gap = true
        queue = undefined
        cursor = -1
        continue
      }
      if (e.status === 401) {
        const replacement = refresh?.()
        if (!replacement) return status('Refresh the bot profile')
        api = replacement
        verified = false
        continue
      }
      if (!(e.status >= 500 || e.status === 408 || e.status === 429 || e.name === 'TimeoutError' || e.cause?.code))
        return status('Zulip connection failed')
      const seconds = Math.max(backoff, e.retry || 0)
      status('Retrying in ' + seconds + 's')
      await wait(seconds * 1000, undefined, { signal }).catch(err => { if (!signal.aborted) throw err })
      backoff = Math.min(30, backoff * 2)
    }
  }
}
