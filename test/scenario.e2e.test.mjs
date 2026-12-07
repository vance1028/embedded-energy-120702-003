import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { connect } from 'node:net'
import { REPO_ROOT } from '../lib/board-client.mjs'
import { runScenario } from '../lib/scenario.mjs'
import { createRecorderServer } from '../lib/server.mjs'

const BIN = path.join(REPO_ROOT, 'bin', 'recorder.mjs')

test('默认班次场景：真实台架上全程办理，22 项校验全部通过', { timeout: 45000 }, async () => {
  const ctx = await runScenario({ log: () => {} })
  try {
    const { report } = ctx
    assert.equal(report.allChecksPass, true, report.checks.filter(c => !c.pass).map(c => c.name).join(','))
    for (const c of report.checks) assert.ok(c.pass, `${c.name}: ${JSON.stringify(c.detail)}`)

    const d = report.decisions
    assert.equal(d.capture9Executed, true)
    assert.deepEqual(d.capture9Values, [4, 8, 5])
    assert.equal(d.capture9ToleranceAtCapture.grade, 'coarse')
    assert.ok(d.capture9ToleranceAtCapture.uncertaintyMs <= 350)
    assert.ok(d.capture9ToleranceAtCapture.uncertaintyMs > 80)
    assert.equal(d.capture9ToleranceAfterCalibration.grade, 'precise')
    assert.ok(d.capture9ToleranceAfterCalibration.uncertaintyMs <= 80)
    assert.deepEqual(d.nextAlarm, { atSec: 49, rtcTick: 133, programmed: true })
    assert.equal(d.mutexW31.selected, 'next-capture')
    assert.equal(d.mutexW31.deferred, 'next-ref')
    assert.equal(d.staleAlarmReadDoesNotProveSample, true)
    assert.equal(d.gpioIndependentObservations, 1)
    assert.equal(d.firstWindowHistoryChangedByLateCalibration, true)

    // 真实协议轨迹：编程闹钟、注入备用域/GPIO、读回标志、掉电复电 boot=2。
    const ops = report.board.ops
    assert.ok(ops.some(o => o.op === 'reg-write' && o.name === 'alarm' && o.value === 133), 'alarm 49s/tick133 被真实写入')
    assert.ok(ops.some(o => o.op === 'inject' && o.name === 'backup' && o.value === 0), '备用域掉电被注入')
    assert.ok(ops.some(o => o.op === 'inject' && o.name === 'gpio' && o.value === 1), 'GPIO 唤醒被注入')
    assert.ok(ops.some(o => o.op === 'reg-read' && o.name === 'gpio'), 'GPIO 标志被读回')
    assert.ok(ops.some(o => o.op === 'power-off' && o.ok), '执行了停电')
    assert.equal(report.board.boot, 2, '复电后 boot=2')

    // 合成存储：5 帧（backup/gpio/sample/plan/cal）落 Flash，磨损计数非零。
    assert.equal(report.board.flashFrameCount, 5)
    assert.ok(report.board.inspect.wear.length >= 2)
    assert.deepEqual(report.board.ramNextPlan, { atSec: 49, rtcTick: 133 })

    // 校时台账包含“改变历史”与“仅未来”两类效果。
    const targets = report.calibrations.flatMap(c => c.effects.map(e => `${c.requestId}:${e.target}:${e.changesHistory}`))
    assert.ok(targets.some(t => t.includes('window:first:true')))
    assert.ok(targets.some(t => t.includes('future-cal:window:future-60:false')))
  } finally {
    await ctx.stop()
  }
})

test('CLI 子进程支持现场偏移/旧板版本/自定义来件并产出报告', { timeout: 45000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'recorder-cli-'))
  const out = path.join(dir, 'report.json')
  try {
    const child = spawn(process.execPath, [BIN, 'run', '--rtc-ppm', '-800', '--main-ppm', '-15', '--revision', 'old', '--loss-at', '20', '--out', out], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(40000) })
    assert.equal(code, 0, 'CLI 应成功退出')
    const report = JSON.parse(await readFile(out, 'utf8'))
    assert.equal(report.allChecksPass, true, report.checks.filter(c => !c.pass).map(c => c.name).join(','))
    assert.equal(report.inputs.rtcPpm, -800)
    assert.equal(report.inputs.mainPpm, -15)
    assert.equal(report.inputs.revision, 'old')
    assert.equal(report.decisions.nextAlarm.atSec, 49)
    assert.equal(report.decisions.nextAlarm.rtcTick, 133)
    // 旧板场景下备用域事件按 clockResetExpected 标记。
    assert.equal(report.backupEvents[0].clockResetExpected, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('TCP 办理服务：query/status/report 与错误应答可用', { timeout: 45000 }, async () => {
  const ctx = await runScenario({ log: () => {} })
  const recorder = await createRecorderServer({ service: ctx.service, report: ctx.report, port: 0 })
  try {
    const socket = connect(recorder.port, '127.0.0.1')
    await once(socket, 'connect')
    let buffer = ''
    const waitLine = () =>
      new Promise((resolve, reject) => {
        const onData = chunk => {
          buffer += chunk.toString()
          const idx = buffer.indexOf('\n')
          if (idx >= 0) {
            socket.removeListener('data', onData)
            const line = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 1)
            resolve(JSON.parse(line))
          }
        }
        socket.on('data', onData)
        setTimeout(() => reject(new Error('reply-timeout')), 5000)
      })
    let id = 0
    const send = async (op, fields = {}) => {
      const myId = ++id
      const pending = waitLine()
      socket.write(JSON.stringify({ id: myId, op, ...fields }) + '\n')
      return pending
    }
    const ping = await send('ping')
    assert.equal(ping.ok, true)
    assert.equal(ping.pong, true)

    const q = await send('query', { capture: 9 })
    assert.equal(q.ok, true)
    assert.equal(q.capture.id, 9)
    assert.deepEqual(q.capture.values, [4, 8, 5])
    assert.equal(q.capture.toleranceAtCapture.grade, 'coarse')
    assert.equal(q.capture.toleranceAfterCalibration.grade, 'precise')

    const status = await send('status')
    assert.equal(status.ok, true)
    assert.equal(status.decisions.capture9Executed, true)
    assert.equal(status.decisions.mutexW31.selected, 'next-capture')

    const missing = await send('query', { capture: 999 })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /not-found/)

    socket.destroy()
    await recorder.close()
  } finally {
    await ctx.stop()
  }
})
