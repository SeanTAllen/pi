import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { registerTasks } from '../src/tasks.mjs'

function attach(id, idle = true) {
  const events = {}, tools = {}, notices = []
  const start = registerTasks({
    on: (k, h) => { events[k] = h },
    registerTool: t => { tools[t.name] = t },
    sendMessage: m => notices.push(m),
  })
  const ctx = {
    sessionManager: { getSessionId: () => id, getEntries: () => [] },
    cwd: process.cwd(), isIdle: () => idle,
  }
  events.session_start({}, ctx)
  return {
    start, notices,
    command: async command => (await tools.background.execute('', { command }, null, null, ctx)).details.id,
    inspect: async (id, action = 'inspect') => (await tools.tasks.execute('', { id, action })).details,
    stop: reason => events.session_shutdown({ reason }),
    compact: () => { events.session_compact({reason:"manual"}); idle = true },
    settle: () => { idle = true; events.agent_settled() },
  }
}

test('a task belongs to one conversation across replacement and resume', async () => {
  const a = attach('a', false)
  const work = Promise.withResolvers()
  const id = a.start('agent', 'test assignment', async (_, write) => write(await work.promise)).details.id
  await a.stop('new')
  const b = attach('b')
  work.resolve('done')
  await tick()
  assert.deepEqual(a.notices, [])
  assert.deepEqual(b.notices, [])
  await assert.rejects(b.inspect(id), /Unknown task/)
  await b.stop('resume')
  const resumed = attach('a')
  await tick()
  assert.equal(resumed.notices.length, 1)
  assert.equal(resumed.notices[0].details.id, id)
  assert.equal((await resumed.inspect(id)).output, 'done')
  await resumed.stop('quit')
})

test('running output, cancellation and exit codes', async () => {
  const s = attach('shell', false)
  try {
    const id = await s.command('printf ready; sleep 30')
    while (!(await s.inspect(id)).output) await tick()
    assert.equal((await s.inspect(id)).state, 'running')
    const bad = await s.command('echo failure >&2; exit 7')
    while ((await s.inspect(bad)).state === 'running') await tick()
    const failed = await s.inspect(bad)
    assert.equal(failed.exitCode, 7)
    assert.equal(failed.output, 'failure\n')
    assert.equal((await s.inspect(id, 'cancel')).state, 'cancelled')
    assert.equal((await s.inspect(null, 'list')).length, 2)
    assert.deepEqual(s.notices, [])
    s.settle()
    assert.equal(s.notices[0].details.id, bad)
  } finally { await s.stop('quit') }
})

test('a child failure does not stop a sibling or mix outputs', async () => {
  const s = attach('children')
  const failure = s.start('agent','failure',async () => { throw Error('no model') }).details.id
  const ok = s.start('agent','success',async (_,write) => write('x'.repeat(70000)+'end')).details.id
  await tick()
  assert.equal((await s.inspect(failure)).state,'failed')
  const result = await s.inspect(ok)
  assert.equal(result.state,'completed')
  assert.equal(result.truncated,true)
  assert(result.output.endsWith('end'))
  await s.stop('quit')
})

test('a completion during manual compaction wakes the agent afterwards', async () => {
  const s = attach('compaction', false)
  const id = s.start('agent','report',async (_,write) => write('done')).details.id
  await tick()
  assert.deepEqual(s.notices,[])
  s.compact()
  await tick()
  assert.equal(s.notices.length,1)
  assert.equal(s.notices[0].details.id,id)
  await s.stop('quit')
})
