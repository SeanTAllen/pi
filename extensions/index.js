import { registerTasks } from '../src/tasks.mjs'
import { registerSubagents } from '../src/subagent.mjs'
import { registerZulip } from '../src/zulip.mjs'

export default function extensions(pi) {
  const start = registerTasks(pi)
  registerSubagents(pi, start)
  registerZulip(pi)
}
