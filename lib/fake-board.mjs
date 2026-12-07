// 测试/离线用的内存板卡替身：实现 RecorderService/RecorderStore 用到的
// BoardClient 子集（寄存器、clear-on-read、调用审计）。与 bench/board.mjs 的
// 寄存器语义保持一致；端到端测试仍会拉起真实 bench 进程走 TCP。

export function createFakeBoard({
  regs = { rtc: 250, main: 61, backup: 1, alarm: 0, gpio: 0, epoch: 2 },
  clear = ['alarm', 'gpio'],
} = {}) {
  const registers = { ...regs }
  /** @type {Array<[string, ...any]>} */
  const calls = []
  return {
    calls,
    registers,
    async call(op, fields = {}) {
      calls.push([op, fields])
      if (op === 'reg-read') {
        const name = fields.name
        const value = registers[name]
        if (clear.includes(name)) registers[name] = 0
        return { id: 1, ok: true, value }
      }
      if (op === 'reg-write' || op === 'inject') {
        registers[fields.name] = fields.value
        return { id: 1, ok: true, value: fields.value }
      }
      if (op === 'advance') return { id: 1, ok: true, tick: 0 }
      if (op === 'inspect') return { id: 1, ok: true, powered: true, ram: 64, flash: 64, wear: [] }
      if (op === 'power-off') return { id: 1, ok: true, powered: false }
      if (op === 'power-on') return { id: 1, ok: true, boot: 2, powered: true }
      return { id: 1, ok: true }
    },
    async regRead(name) {
      const reply = await this.call('reg-read', { name })
      return reply.value
    },
    async regWrite(name, value) {
      return this.call('reg-write', { name, value })
    },
    async inject(name, value) {
      return this.call('inject', { name, value })
    },
    async advance(delta) {
      return this.call('advance', { delta })
    },
    async inspect() {
      return this.call('inspect')
    },
    async readArea() {
      return { ok: true, bytes: [] }
    },
    async writeArea() {
      return { ok: true, written: 0 }
    },
    async powerOff() {
      return this.call('power-off')
    },
    async powerOn() {
      return this.call('power-on')
    },
    close() {},
  }
}
