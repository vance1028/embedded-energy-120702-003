import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { REPO_ROOT } from '../lib/board-client.mjs'
import { RecorderService } from '../lib/service.mjs'
import { createFakeBoard } from '../lib/fake-board.mjs'

const spec = JSON.parse(await readFile(path.join(REPO_ROOT, 'data', 'board.json'), 'utf8'))
const contract = JSON.parse(await readFile(path.join(REPO_ROOT, 'data', 'contract.json'), 'utf8'))

function makeService(inputs = {}, board = createFakeBoard()) {
  const svc = new RecorderService({ board, boardSpec: spec, contract, inputs: { rtcPpm: -700, mainPpm: 0, ...inputs }, store: null })
  return { svc, board }
}

test('备用域单槽：capture-first 把槽位给新传感器采样，对齐推迟', async () => {
  const { svc } = makeService()
  const decision = svc.resolveBackupSlot({
    windowId: 'W31', atSec: 33,
    contenders: [
      { requestId: 'next-ref', kind: 'align' },
      { requestId: 'next-capture', kind: 'capture' },
    ],
  })
  assert.equal(decision.selected.requestId, 'next-capture')
  assert.equal(decision.selected.kind, 'capture')
  assert.equal(decision.deferred.requestId, 'next-ref')
  assert.equal(svc.mutexDecisions.length, 1)
})

test('备用域单槽：alignment-first 时先对齐，捕获被推迟且不会被校时复造', async () => {
  const { svc } = makeService({ mutexPolicy: 'alignment-first' })
  const decision = svc.resolveBackupSlot({
    windowId: 'W31', atSec: 33,
    contenders: [
      { requestId: 'next-ref', kind: 'align' },
      { requestId: 'next-capture', kind: 'capture' },
    ],
  })
  assert.equal(decision.selected.requestId, 'next-ref')
  assert.equal(decision.deferred.requestId, 'next-capture')
  // 没有任何捕获被执行；之后即使到达校时，也不得凭空生成样段。
  assert.equal(svc.captures.size, 0)
  await svc.applyReferenceCalibration({ atSec: 45, rtc: 101, timeRangeSec: [44.8, 45.1] })
  assert.equal(svc.captures.size, 0, '校时触发不能复造未执行的采样')
})

test('完整办理链：GPIO 独立读回、晚读闹钟标志不证明采样、捕获 9 粗→精、校时改历史', async () => {
  const { svc, board } = makeService()
  await svc.baseline()

  // first 窗口当班开立并交付粗结论。
  const firstReq = { id: 'first', at: 9, start: 13, deadline: 29 }
  svc.submitRequest(firstReq)
  svc.openWindow(firstReq, [17, 21, 25, 29, 31])
  svc.deliverFirstWindowV1()

  // t=25 GPIO 早唤醒：注入标志后服务读回 1 再读为 0。
  board.registers.rtc = 3
  board.registers.main = 0
  await board.inject('gpio', 1)
  const gpio = await svc.handleGpioWake({ atSec: 25, fieldRtc: 3 })
  assert.equal(gpio.wake.flagRead, 1)
  assert.equal(gpio.wake.flagAfterClearRead, 0)
  assert.equal(gpio.wake.executionProven, true)
  assert.equal(svc.gpioObservations.length, 1)

  // t=31 主恢复唤醒。
  board.registers.rtc = 50
  board.registers.main = 0
  board.registers.epoch = 3
  const w31 = await svc.handleMainWake({ atSec: 31, source: 'rtc-alarm', field: { rtc: 50, main: 0, epoch: 3 } })
  assert.equal(w31.window.id, 'W31')

  // t=38 晚读 29 槽闹钟标志。
  await board.inject('alarm', 1)
  const stale = await svc.readStaleAlarmFlag({ atSec: 38, dueSlotSec: 29 })
  assert.equal(stale.flagRead, 1)
  assert.equal(stale.flagAfterClearRead, 0)
  assert.equal(stale.provesSampleExecution, false)

  // W31 仲裁 + 执行捕获 9（校时前保守容差）。
  const capReq = { id: 'next-capture', at: 33, idCode: 9, acceptCoarse: true }
  svc.submitRequest(capReq)
  svc.resolveBackupSlot({
    windowId: 'W31', atSec: 33,
    contenders: [{ requestId: 'next-ref', kind: 'align' }, { requestId: 'next-capture', kind: 'capture' }],
  })
  const cap = await svc.executeCapture(capReq, { atSec: 33, rtcAtCapture: 65, mainAtCapture: 128 })
  assert.equal(cap.id, 9)
  assert.deepEqual(cap.values, [4, 8, 5])
  assert.equal(cap.attributionAtDelivery.grade, 'coarse')
  assert.ok(cap.attributionAtDelivery.uncertaintyMs <= 350)
  assert.ok(cap.attributionAtDelivery.uncertaintyMs > 80)

  // 编程下一次闹钟 49s/tick133。
  const nextAlarm = await svc.programNextAlarm({ atSec: 38, targetSec: 49, rtcTick: 133 })
  assert.equal(nextAlarm.atSec, 49)
  assert.equal(nextAlarm.rtcTick, 133)
  assert.equal(nextAlarm.programmed, true)
  assert.ok(board.calls.some(c => c[0] === 'reg-write' && c[1].name === 'alarm' && c[1].value === 133))

  // t=45 参考校时 → 捕获收紧到 precise，first 历史被改变。
  const cal = await svc.applyReferenceCalibration({ requestId: 'next-ref', atSec: 45, rtc: 101, timeRangeSec: [44.8, 45.1] })
  const capAfter = svc.captures.get(9).attributionAfterCalibration
  assert.equal(capAfter.grade, 'precise')
  assert.ok(capAfter.uncertaintyMs <= 80)
  const firstEffect = cal.effects.find(e => e.target === 'window:first')
  assert.equal(firstEffect.changesHistory, true)
  assert.ok(firstEffect.changeSummary.includes('first'))

  // query 与另一仪器对账。
  const q = svc.queryCapture(9)
  assert.equal(q.values.join(','), '4,8,5')
  assert.equal(q.nextAlarm.atSec, 49)
  const observer = svc.registerObserverSample({ atSec: 52, id: 9, rtc: 157, values: [4, 8, 5] })
  assert.equal(observer.matchedCapture, true)
  assert.equal(observer.valuesMatch, true)

  // 面向未来窗的校时只生效未来。
  const future = svc.registerFutureCalibration({ atSec: 53, targetWindowSec: 60 })
  assert.equal(future.effects[0].changesHistory, false)

  const d = svc.decisions()
  assert.equal(d.capture9Executed, true)
  assert.equal(d.capture9ToleranceAtCapture.grade, 'coarse')
  assert.equal(d.capture9ToleranceAfterCalibration.grade, 'precise')
  assert.equal(d.nextAlarm.atSec, 49)
  assert.equal(d.mutexW31.selected, 'next-capture')
  assert.equal(d.staleAlarmReadDoesNotProveSample, true)
  assert.equal(d.gpioIndependentObservations, 1)
  assert.equal(d.firstWindowHistoryChangedByLateCalibration, true)
})

test('acceptCoarse=false 时超严格容差的样段不被当作粗时间保留（分级 rejected）', async () => {
  const { svc } = makeService()
  const req = { id: 'strict-cap', at: 33, idCode: 11, acceptCoarse: false }
  svc.submitRequest(req)
  // 取一个 RTC 差值很大、保守宽度超过 350ms 的锚点场景：直接构造执行读数。
  const cap = await svc.executeCapture(req, { atSec: 33, rtcAtCapture: 200, mainAtCapture: 128, rtcAnchor: { c: 50, tMs: 31_000 } })
  assert.equal(cap.attributionAtDelivery.grade, 'rejected')
})

test('请求类型推断覆盖四种来件形态', () => {
  const { svc } = makeService()
  assert.equal(svc.submitRequest({ id: 'a', at: 1, start: 1, deadline: 2 }).kind, 'window')
  assert.equal(svc.submitRequest({ id: 'b', at: 2, toleranceMs: 80 }).kind, 'align')
  assert.equal(svc.submitRequest({ id: 'c', at: 3, idCode: 9, acceptCoarse: true }).kind, 'capture')
  assert.equal(svc.submitRequest({ id: 'd', at: 4, capture: 9 }).kind, 'query')
})
