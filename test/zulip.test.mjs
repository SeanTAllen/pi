import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { bindingFile, register } from '../src/enrollment.mjs'
import { registerZulip } from '../src/zulip.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-enrollment-'))
  const env = process.env.HOME
  process.env.HOME = root
  const sessions = new Set()
  t.after(() => {
    for (const id of sessions) {
      unlinkSync(bindingFile(id))
      unlinkSync(join(root, id))
    }
    for (const dir of ['.config/pony-zulip/pi','.config/pony-zulip','.config','']) rmdirSync(join(root,dir))
    process.env.HOME = env
  })
  const polls = []
  let bot = 42
  const api = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname
    if (path.endsWith('users/me')) return ok({ user_id: bot, is_bot: true, full_name: 'Test Bot' })
    if (path.endsWith('server_settings')) return ok({ zulip_feature_level: 517 })
    const response = Promise.withResolvers()
    polls.push({ ...response, url, signal: options.signal })
    return response.promise
  })
  async function enroll(id) {
    const file = join(root, id)
    writeFileSync(file, 'site=https://example.invalid\nemail=bot\nkey=fixture-key')
    const binding = await register(id, new AbortController().signal, async () => file)
    sessions.add(id)
    assert(!readFileSync(bindingFile(id), 'utf8').includes('fixture-key'))
    return binding
  }
  const events = {}, tools = {}, sent = []
  let idle = true
  registerZulip({
    on: (name, fn) => { events[name] = fn },
    registerCommand() {}, registerTool: tool => { tools[tool.name] = tool },
    events: { emit() {} }, sendMessage: (message, options) => {
      assert.deepEqual(options, {triggerTurn:true, deliverAs:'followUp'})
      sent.push(message)
    },
  })
  return {
    root, sessions, api, enroll, sent, polls,
    setBot: id => { bot = id },
    busy: () => { idle = false },
    settle: () => { idle = true; events.agent_settled() },
    acknowledge: () => events.message_end({message:sent.at(-1)}),
    command: () => tools.zulip.execute('',{action:'register'}),
    start: id => events.session_start({}, {
      sessionManager: { getSessionId: () => id }, ui: {setStatus(){}}, isIdle: () => idle,
    }),
    status: async () => (await tools.zulip.execute('',{action:'status'})).details,
    stop: () => events.session_shutdown(),
    async poll() {
      while (!polls.length) await new Promise(resolve => setImmediate(resolve))
      return polls.shift()
    },
  }
}

const ok = data => Response.json({result:'success', ...data})
const opened = () => ok({queue_id:'new', events:[]})
const expired = () => Response.json({code:'BAD_EVENT_QUEUE_ID'}, {status:400})
const event = id => ({
  type:'message', id, flags:['stream_wildcard_mentioned'],
  message:{id, type:'stream', sender_id:9},
})

test('one agent notice after a successful replacement poll, in order while busy', async t => {
  const f = fixture(t)
  await f.enroll('a')
  f.start('a')
  f.busy()
  ;(await f.poll()).resolve(opened())
  ;(await f.poll()).resolve(expired())
  ;(await f.poll()).resolve(opened())
  const first = await f.poll()
  assert.equal(new URL(first.url).searchParams.get('dont_block'), 'true')
  first.resolve(expired())
  ;(await f.poll()).resolve(opened())
  ;(await f.poll()).resolve(expired())
  ;(await f.poll()).resolve(ok({queue_id:'new',events:[event(20)]}))
  const second = await f.poll()
  assert.deepEqual(f.sent,[])
  second.resolve(ok({events:[event(21)]}))
  const live = await f.poll()
  assert.deepEqual(f.sent,[])
  f.settle()
  assert.deepEqual(f.sent[0].details.ids,[20,21])
  assert.deepEqual(f.sent[0].content.split('\n'), [
    'Zulip mention: https://example.invalid/#narrow/id/20',
    'Zulip reconnected. You may have missed messages. Check your work topics.',
    'Zulip mention: https://example.invalid/#narrow/id/21',
  ])
  f.acknowledge()
  live.resolve(expired())
  ;(await f.poll()).resolve(opened())
  const verified = await f.poll()
  assert.equal(f.sent.length,1)
  verified.resolve(ok({events:[]}))
  const end = await f.poll()
  assert.match(f.sent[1].content,/Check your work topics/)
  f.acknowledge()
  end.resolve(ok({events:[event(22)]}))
  const last = await f.poll()
  assert.deepEqual(f.sent[2].details.ids,[22])
  last.resolve(ok({events:[]}))
  await f.stop()
})

test('unbound, switch, same message for different bots, stale poll on resume', async t => {
  const f = fixture(t)
  f.start('new')
  await f.stop()
  assert.equal(f.api.mock.callCount(),0)
  await f.enroll('a')
  f.start('a')
  ;(await f.poll()).resolve(ok({queue_id:'a',events:[event(50)]}))
  const old = await f.poll()
  assert.equal((await f.status()).bot,42)
  const closed = f.stop()
  assert(old.signal.aborted)
  f.setBot(43)
  await f.enroll('b')
  f.start('b')
  ;(await f.poll()).resolve(ok({queue_id:'b',events:[event(50)]}))
  const current = await f.poll()
  assert.equal((await f.status()).bot,43)
  current.resolve(ok({events:[]}))
  await f.stop()
  f.setBot(42)
  f.start('a')
  ;(await f.poll()).resolve(opened())
  const resumed = await f.poll()
  old.resolve(ok({events:[event(51)]}))
  await closed
  resumed.resolve(ok({events:[event(52)]}))
  const end = await f.poll()
  assert.deepEqual(f.sent.map(m=>m.details.ids),[[50],[50],[52]])
  end.resolve(ok({events:[]}))
  await f.stop()
})

test('refuse changed origin before authentication and refuse another bot on resume', async t => {
  const f = fixture(t)
  const binding = await f.enroll('a')
  f.setBot(43)
  f.start('a')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await f.status()).state,'Wrong bot')
  await f.stop()
  const before = f.api.mock.callCount()
  writeFileSync(binding.file,'site=https://other.invalid\nemail=bot\nkey=fixture-key')
  f.start('a')
  await new Promise(resolve=>setImmediate(resolve))
  assert.match((await f.status()).state,/Restore the original Zulip profile/)
  assert.equal(f.api.mock.callCount(),before)
  await f.stop()
})

test('a nested settlement cannot overtake a pending batch', async t => {
  const f = fixture(t)
  await f.enroll('a')
  f.start('a')
  f.busy()
  const first = await f.poll()
  first.resolve(ok({queue_id:'q',events:Array.from({length:21},(_,i)=>event(i+1))}))
  const next = await f.poll()
  f.settle()
  f.settle()
  assert.equal(f.sent.length,1)
  f.acknowledge()
  f.settle()
  assert.deepEqual(f.sent.map(m=>m.details.ids),[Array.from({length:20},(_,i)=>i+1),[21]])
  next.resolve(ok({events:[]}))
  await f.stop()
})

test('the register tool enrolls once and resumes without the helper', async t => {
  const f = fixture(t)
  const dir = join(f.root,'.agents','skills','zulip')
  mkdirSync(dir, {recursive:true})
  const profile = join(f.root,'owned')
  writeFileSync(profile,'site=https://example.invalid\nemail=bot\nkey=fixture-key')
  const name = join(dir,'zulip-name.py')
  const enroll = join(f.root,'zulip-enroll')
  writeFileSync(name,'print("Test Bot")')
  writeFileSync(enroll, [
    '#!/bin/sh',
    'test "$1" = "--session" && test "$2" = "pi:owned" && test "$3" = "Test Bot" || exit 1',
    'echo "$HOME/owned"',
  ].join('\n'), {mode:0o700})
  const path = process.env.PATH
  process.env.PATH = f.root + ':' + path
  try {
    f.start('owned')
    await new Promise(resolve=>setImmediate(resolve))
    const registration = f.command()
    ;(await f.poll()).resolve(opened())
    const result = await registration
    assert.equal(result.details.bot,42)
    assert(!JSON.stringify(result).includes('fixture-key'))
    f.sessions.add('owned')
    const end = await f.poll()
    end.resolve(ok({events:[]}))
    await f.stop()
    unlinkSync(enroll)
    unlinkSync(name)
    for (const folder of [dir,join(f.root,'.agents','skills'),join(f.root,'.agents')]) rmdirSync(folder)
    f.start('owned')
    ;(await f.poll()).resolve(opened())
    const last = await f.poll()
    assert.equal((await f.status()).bot,42)
    last.resolve(ok({events:[]}))
    await f.stop()
  } finally {
    process.env.PATH = path
  }
})
