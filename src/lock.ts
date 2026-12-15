import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, rm, stat } from "node:fs/promises"
import { hostname } from "node:os"
import { dirname } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

interface Owner {
  pid: number
  host: string
  token: string
}

export interface LockOptions {
  /** How long to wait for another process's lock. */
  timeout?: number
  /** A lock older than this is assumed abandoned. Locks are held for milliseconds. */
  stale?: number
}

async function owner(lock: string): Promise<Owner | undefined> {
  try {
    return JSON.parse(await readFile(lock, "utf8")) as Owner
  } catch {
    return undefined
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * A lock whose process died on this host, or that is older than `stale`, with its
 * token (undefined when unreadable). Recent unreadable locks may be mid-write.
 */
async function abandoned(lock: string, stale: number): Promise<{ token: string | undefined } | undefined> {
  const current = await owner(lock)
  let age: number
  try {
    age = Date.now() - (await stat(lock)).mtimeMs
  } catch {
    return undefined
  }
  if ((current && current.host === hostname() && !alive(current.pid)) || age > stale) return { token: current?.token }
  return undefined
}

/**
 * Run `work` while holding `${path}.lock`, shared by every process that changes
 * `path` (the plugin and the terminal CLI), so a read-modify-write never loses
 * another process's update. Editors that write the file directly do not take it.
 */
export async function withLock<T>(path: string, work: () => Promise<T>, { timeout = 5000, stale = 30_000 }: LockOptions = {}): Promise<T> {
  const lock = `${path}.lock`
  const me: Owner = { pid: process.pid, host: hostname(), token: randomUUID() }
  const deadline = Date.now() + timeout
  await mkdir(dirname(path), { recursive: true })
  for (;;) {
    try {
      const handle = await open(lock, "wx", 0o600)
      try {
        await handle.writeFile(JSON.stringify(me))
      } finally {
        await handle.close()
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    const left = await abandoned(lock, stale)
    // Remove an abandoned lock only if it is still the one judged abandoned.
    if (left && (await owner(lock))?.token === left.token) {
      await rm(lock, { force: true })
      continue
    }
    if (Date.now() > deadline) throw new Error(`Another process is changing ${path}. If none is, delete ${lock}.`)
    await delay(10 + Math.random() * 40)
  }
  try {
    return await work()
  } finally {
    if ((await owner(lock))?.token === me.token) await rm(lock, { force: true })
  }
}
