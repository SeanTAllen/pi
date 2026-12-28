import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { client, profile } from './listener.mjs'

export class EnrollmentError extends Error {}

const exec = promisify(execFile)
const skills = () => join(homedir(), '.agents', 'skills', 'zulip')

export function bindingFile(session) {
  const id = createHash('sha256').update(session).digest('hex')
  return join(homedir(), '.config', 'pony-zulip', 'pi', id + '.json')
}

export function savedBot(session) {
  try {
    const binding = JSON.parse(readFileSync(bindingFile(session), 'utf8'))
    if (binding.session !== session || !Number.isSafeInteger(binding.bot) || !isAbsolute(binding.file)) {
      throw Error()
    }
    return binding
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw new EnrollmentError('Restore the saved Pi bot binding.')
  }
}

async function enroll(session, signal) {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const options = { signal, timeout: 30000 }
  try {
    const { stdout } = await exec(python, [join(skills(), 'zulip-name.py')], options)
    const args = ['--session', 'pi:' + session, stdout.trim()]
    let response
    try {
      response = await exec('zulip-enroll', args, options)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      response = await exec(python, [join(skills(), 'zulip-enroll.py'), ...args], options)
    }
    const file = response.stdout.trim()
    if (!isAbsolute(file)) throw Error()
    return file
  } catch {
    throw new EnrollmentError('Enrollment failed. Check the Zulip skill and machine enrollment setup.')
  }
}

export async function register(session, signal, issue = enroll) {
  const existing = savedBot(session)
  if (existing) return existing
  const file = await issue(session, signal)
  const auth = profile(file)
  const me = await client(auth, signal)('users/me')
  signal.throwIfAborted()
  if (!me.is_bot || !Number.isSafeInteger(me.user_id)) throw new EnrollmentError('Expected a Zulip bot.')
  const binding = { session, file, site: auth.site, email: auth.email, bot: me.user_id, name: me.full_name }
  mkdirSync(join(homedir(), '.config', 'pony-zulip', 'pi'), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(bindingFile(session), JSON.stringify(binding), { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return savedBot(session)
  }
  return binding
}

export function credentials(binding) {
  let auth
  try { auth = profile(binding.file) } catch {
    throw new EnrollmentError('Restore the saved Zulip profile.')
  }
  if (auth.site !== binding.site || auth.email !== binding.email) {
    throw new EnrollmentError('Restore the original Zulip profile.')
  }
  return auth
}
