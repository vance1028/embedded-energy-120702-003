// 台架板卡的 TCP 换行 JSON 客户端，并负责拉起独立的 bench/board.mjs 进程。
// 所有唤醒编程、备用域注入、标志读回与存储读写都经由《接口.md》规定的真实协议。

import { connect } from 'node:net'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_BOARD_PATH = path.join(REPO_ROOT, 'bench', 'board.mjs')
export const DEFAULT_DATA_DIR = path.join(REPO_ROOT, 'data')

export class BoardProtocolError extends Error {
  constructor(reply) {
    super(reply.error || 'board-error')
    this.name = 'BoardProtocolError'
    this.reply = reply
  }
}

/** 与 bench/board.mjs 对话的客户端；一个 socket 一条请求/应答流。 */
export class BoardClient {
  /** @param {import('node:net').Socket} socket */
  constructor(socket) {
    this.socket = socket
    this.lines = createInterface({ input: socket, crlfDelay: Infinity })
    this.nextId = 0
    /** @type {Map<number,{resolve:Function,reject:Function,timer:NodeJS.Timeout}>} */
    this.pending = new Map()
    this.closed = false
    this.lines.on('line', (line) => this.#onLine(line))
    socket.on('error', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error('socket-error'))
      }
      this.pending.clear()
    })
    socket.on('close', () => {
      this.closed = true
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error('socket-closed'))
      }
      this.pending.clear()
    })
  }

  #onLine(line) {
    if (!line.trim()) return
    let reply
    try {
      reply = JSON.parse(line)
    } catch {
      return
    }
    const slot = this.pending.get(reply.id)
    if (!slot) return
    this.pending.delete(reply.id)
    clearTimeout(slot.timer)
    slot.resolve(reply)
  }

  static connect(port, host = '127.0.0.1', { timeoutMs = 4000 } = {}) {
    return new Promise((resolve, reject) => {
      const socket = connect(port, host)
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('connect-timeout'))
      }, timeoutMs)
      socket.once('connect', () => {
        clearTimeout(timer)
        resolve(new BoardClient(socket))
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  /**
   * 发送一条来件并返回完整应答。ok:false 时默认抛出 BoardProtocolError；
   * 传 `{ raw: true }` 则返回原始应答（用于断言 error 字段）。
   */
  async call(op, fields = {}, { timeoutMs = 5000, raw = false } = {}) {
    const id = ++this.nextId
    const request = JSON.stringify({ id, op, ...fields }) + '\n'
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`request-timeout:${op}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.socket.write(request)
    })
    if (!reply.ok && !raw) throw new BoardProtocolError(reply)
    return reply
  }

  /** 便捷读寄存器（返回实际值；clear 类寄存器由台架读后清零）。 */
  async regRead(name) {
    const reply = await this.call('reg-read', { name })
    return reply.value
  }

  /** 便捷写寄存器（真实写入）。 */
  async regWrite(name, value) {
    return this.call('reg-write', { name, value })
  }

  /** 现场注入独立器件反馈（可与写操作分开）。 */
  async inject(name, value) {
    return this.call('inject', { name, value })
  }

  async advance(delta) {
    return this.call('advance', { delta })
  }

  async inspect() {
    return this.call('inspect')
  }

  async readArea(area, offset, count) {
    return this.call('read', { area, offset, count })
  }

  async writeArea(area, offset, bytes, extra = {}) {
    return this.call('write', { area, offset, bytes, ...extra })
  }

  async erase(offset) {
    return this.call('erase', { offset })
  }

  async powerOff() {
    return this.call('power-off')
  }

  async powerOn() {
    return this.call('power-on')
  }

  close() {
    this.closed = true
    try {
      this.lines.close()
    } catch {}
    this.socket.destroy()
  }
}

/**
 * 拉起一个独立的模拟板进程并连接。返回 { child, client, port, stop }。
 * 端口传 0 时由台架动态分配（就绪行回传实际端口）。
 */
export async function spawnBoard({
  dataDir = DEFAULT_DATA_DIR,
  port = 0,
  boardPath = DEFAULT_BOARD_PATH,
  timeoutMs = 6000,
  stdio = 'inherit',
} = {}) {
  const child = spawn(process.execPath, [boardPath, String(port), dataDir], {
    stdio: ['ignore', 'pipe', stdio],
  })
  const stdout = createInterface({ input: child.stdout })
  let readyLine
  try {
    ;[readyLine] = await once(stdout, 'line', { signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    child.kill()
    throw new Error(`board-start-failed: ${error.message}`)
  }
  const ready = JSON.parse(readyLine)
  if (!Number.isInteger(ready.port)) throw new Error('board-ready-without-port')
  const client = await BoardClient.connect(ready.port)
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    client.close()
    stdout.close()
    if (child.exitCode === null) {
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(3000) }).catch(() => {})
      child.kill()
      await exited
    }
  }
  return { child, client, port: ready.port, stop }
}
