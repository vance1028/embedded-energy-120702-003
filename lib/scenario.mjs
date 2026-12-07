// 场景编排器：读取 data/ 下的 board.json / contract.json / shift.json，
// 拉起真实 bench/board.mjs 进程，按班次时间线（events + requests）执行：
//   基线同步 → first 窗口受理 → 入睡与计划 → 备用域掉电注入/真实断电复电/保留读回
//   → GPIO 早唤醒与标志读回 → 29 槽闹钟到点置标志 → 31 主唤醒记录
//   → W31 窗口备用域单槽仲裁（capture-first）→ 真实执行捕获 9（保守容差）
//   → 38 晚读闹钟标志（不证明采样）+ 编程 49s 闹钟（tick=133）
//   → 45 独立参考校时（修订 first 历史与捕获归属）
//   → 51 query → 52 另一仪器样点对账 → 53 未来窗校时（only-future）
// 全程对台架发出真实协议来件并记录审计轨迹与校验项。

import { readFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawnBoard, DEFAULT_DATA_DIR } from './board-client.mjs'
import { RecorderStore } from './storage.mjs'
import { RecorderService } from './service.mjs'
import { SimClock } from './clock.mjs'

/** 给 BoardClient 包一层审计记录（服务/存储使用的方法全部透传，记录原始来件与应答）。 */
export function createRecordingBoard(client, getAtMs) {
  const ops = []
  let seq = 0

  function buildEntry(seqNo, atMs, op, fields, reply) {
    const entry = {
      seq: seqNo,
      atMs,
      op,
      ok: reply.ok !== false,
      error: reply.error ?? null,
      boot: reply.boot ?? null,
      tick: reply.tick ?? null,
    }
    if (fields.name !== undefined) entry.name = fields.name
    if (op === 'reg-read') entry.readValue = reply.value ?? null
    if (op === 'reg-write' || op === 'inject') {
      entry.requestValue = fields.value
      entry.value = reply.value ?? fields.value
    }
    if (op === 'advance') entry.delta = fields.delta
    if (op === 'read') {
      entry.area = fields.area
      entry.offset = fields.offset
      entry.count = fields.count
    }
    if (op === 'write') {
      entry.area = fields.area
      entry.offset = fields.offset
      entry.bytesLen = Array.isArray(fields.bytes) ? fields.bytes.length : null
      entry.cutAfter = fields.cutAfter ?? null
      entry.written = reply.written ?? null
      entry.powered = reply.powered ?? null
    }
    if (op === 'erase') {
      entry.offset = fields.offset
      entry.erased = reply.erased ?? null
    }
    if (op === 'power-off' || op === 'power-on') entry.powered = reply.powered ?? null
    if (op === 'inspect') entry.wear = reply.wear ?? null
    return entry
  }

  async function logged(op, fields) {
    const atMs = getAtMs()
    const reply = await client.call(op, fields)
    seq += 1
    ops.push(buildEntry(seq, atMs, op, fields, reply))
    return reply
  }

  return {
    ops,
    client,
    call: (op, fields = {}) => client.call(op, fields),
    regRead: async name => (await logged('reg-read', { name })).value,
    regWrite: (name, value) => logged('reg-write', { name, value }),
    inject: (name, value) => logged('inject', { name, value }),
    advance: delta => logged('advance', { delta }),
    inspect: () => logged('inspect', {}),
    readArea: (area, offset, count) => logged('read', { area, offset, count }),
    writeArea: (area, offset, bytes, extra = {}) => logged('write', { area, offset, bytes, ...extra }),
    erase: offset => logged('erase', { offset }),
    powerOff: () => logged('power-off', {}),
    powerOn: () => logged('power-on', {}),
    close: () => client.close(),
  }
}

async function loadJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

/**
 * 运行默认（或自定义数据目录/现场输入）的完整场景。
 * @returns {Promise<{report:object, service:RecorderService, store:RecorderStore, stop:Function}>}
 */
export async function runScenario(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? DEFAULT_DATA_DIR)
  const spec = await loadJson(path.join(dataDir, 'board.json'))
  const contract = await loadJson(path.join(dataDir, 'contract.json'))
  const shift = await loadJson(path.join(dataDir, 'shift.json'))

  const inputs = {
    rtcPpm: options.rtcPpm ?? -700,
    mainPpm: options.mainPpm ?? 0,
    revision: options.revision ?? 'new',
    mutexPolicy: options.mutexPolicy ?? 'capture-first',
  }
  const physicalCycle = options.physicalCycle !== false
  const includeFutureCal = options.includeFutureCalibration !== false

  const handle = options.boardHandle ?? (await spawnBoard({ dataDir, port: options.port ?? 0 }))
  const recBoard = createRecordingBoard(handle.client, () => simMs)
  let simMs = 0
  const stepLog = []
  const checks = []
  const check = (name, pass, detail = null) => {
    checks.push({ name, pass: !!pass, detail })
    if (!pass) options.log?.(`CHECK-FAIL ${name}: ${JSON.stringify(detail)}`)
  }
  const step = (atSec, title, extra = {}) => {
    const entry = { atSec, title, ...extra }
    stepLog.push(entry)
    options.log?.(`[t=${atSec}s] ${title}`)
    return entry
  }
  const advanceTo = async sec => {
    const target = Math.round(sec * 1000)
    const delta = target - simMs
    if (delta > 0) await recBoard.advance(delta)
    simMs = target
  }

  const store = new RecorderStore(recBoard, spec)
  await store.init()
  const seededPlan = store.shadow.planSlots
  const planSlots = options.plan ?? seededPlan
  const planBytes = Array.from({ length: 5 }, (_, i) => Number.isFinite(planSlots[i]) ? planSlots[i] : 0)
  if (options.plan) {
    await recBoard.writeArea('ram', 4, planBytes)
    step(null, '应用现场休眠计划输入', { planSlots: planBytes })
  }

  const service = new RecorderService({ board: recBoard, boardSpec: spec, contract, inputs, store, log: options.log ?? (() => {}) })

  const eventsByDevice = {}
  for (const e of shift.events) (eventsByDevice[e.device] ??= []).push(e)
  const reqById = Object.fromEntries(shift.requests.map(r => [r.id, r]))
  const syncEv = eventsByDevice.sync?.[0]
  const sleepEv = eventsByDevice.sleep?.[0]
  const backupEv = eventsByDevice.backup?.[0]
  const gpioEv = eventsByDevice.gpio?.[0]
  const wakeEv = eventsByDevice.wake?.[0]
  const alarmEv = eventsByDevice.alarm?.[0]
  const refEv = eventsByDevice.reference?.[0]
  const sampleEv = eventsByDevice.sample?.[0]
  const lossAtSec = options.lossAtSec ?? backupEv?.at ?? (contract.backupLoss ? (contract.backupLoss[0] + contract.backupLoss[1]) / 2 : 19)

  // ---- S0 同步基线：新板寄存器初值应与 sync 来件一致 ----
  if (syncEv) {
    await advanceTo(syncEv.at)
    const baseline = await service.baseline()
    const f = syncEv.fields
    const match = baseline.rtc === f.rtc && baseline.main === f.main && baseline.epoch === f.epoch
    check('sync-baseline-registers-match', match, { baseline, expected: f })
    step(syncEv.at, '开机同步：读回两路计数起点与备份域状态', { baseline, match })
  }

  // ---- S1 first 观察请求（窗口 [start, deadline]）----
  const reqFirst = reqById['first']
  if (reqFirst) {
    await advanceTo(reqFirst.at)
    service.submitRequest(reqFirst)
    service.openWindow(reqFirst, planSlots)
    step(reqFirst.at, `受理原始观察 ${reqFirst.id}：窗口 [${reqFirst.start},${reqFirst.deadline}]，约定当班粗范围、稍后精确`)
  }

  // ---- S2 入睡：呈现睡前计数快照 ----
  if (sleepEv) {
    await advanceTo(sleepEv.at)
    const f = sleepEv.fields
    await recBoard.regWrite('rtc', f.rtc)
    await recBoard.regWrite('main', f.main)
    service.recordSleep({ atSec: sleepEv.at, rtc: f.rtc, main: f.main })
    step(sleepEv.at, `主核入睡：RTC=${f.rtc} main=${f.main}（主核定时器此后停摆，RTC 维持）`, { fields: f })
  }

  // ---- S3 备用域掉电来件：注入 backup=0、保留 RAM 标记、真实断电/复电、读回留存 ----
  if (backupEv) {
    await advanceTo(lossAtSec)
    const state = backupEv.fields.state ?? 0
    await recBoard.inject('backup', state)
    await store.ram.writeBackupState(state)
    let cycleInfo = null
    let shadowAfter = null
    let flashBefore = null
    if (physicalCycle) {
      const off = await recBoard.powerOff()
      const on = await recBoard.powerOn()
      cycleInfo = { powerOff: { powered: off.powered }, powerOn: { boot: on.boot, powered: on.powered } }
      // 复电后：保留 RAM 前 16B（含计划表与 backup 标记）与 Flash 实写内容必须还在；寄存器复位。
      shadowAfter = await store.ram.readShadow()
      flashBefore = await store.readFlashFrames()
      const resetRegs = {
        rtc: await recBoard.regRead('rtc'),
        main: await recBoard.regRead('main'),
        epoch: await recBoard.regRead('epoch'),
        backup: await recBoard.regRead('backup'),
      }
      check('backup-power-cycle-boot-incremented', on.boot === 2, { boot: on.boot })
      check('registers-reset-to-board-spec-after-power-on',
        resetRegs.rtc === spec.regs.rtc && resetRegs.main === spec.regs.main && resetRegs.epoch === spec.regs.epoch && resetRegs.backup === spec.regs.backup,
        { resetRegs, expected: { rtc: spec.regs.rtc, main: spec.regs.main, epoch: spec.regs.epoch, backup: spec.regs.backup } })
      check('retained-ram-plan-survives-cycle', JSON.stringify(shadowAfter.planSlots) === JSON.stringify(planBytes), {
        planSlots: shadowAfter.planSlots,
        expected: planBytes,
      })
      check('retained-ram-backup-marker', shadowAfter.backupState === state, { backupState: shadowAfter.backupState, state })
      step(lossAtSec, `注入备用域掉电 state=${state} 并执行真实断电/复电`, { cycleInfo, shadowAfter: { planSlots: shadowAfter.planSlots, backupState: shadowAfter.backupState }, resetRegs })
    } else {
      step(lossAtSec, `注入备用域掉电 state=${state}（未做整板断电）`)
    }
    const backupEvent = await service.recordBackupLoss({ atSec: lossAtSec, state, physicalCycle: cycleInfo })
    // 掉电记录帧在复电后写入 Flash；再扫一次确认。
    const flashFramesAfterBackup = await store.readFlashFrames()
    check('backup-event-persisted-to-flash', flashFramesAfterBackup.some(f => f.type === 3), { frames: flashFramesAfterBackup.length })
    step(lossAtSec, `备用域事件入账（revision=${inputs.revision}）`, { clockResetExpected: backupEvent.clockResetExpected })
  }

  // ---- S4 GPIO 早唤醒（独立通道）：写计数快照 → 注入 gpio 标志 → 服务读回清零 ----
  if (gpioEv) {
    await advanceTo(gpioEv.at)
    const f = gpioEv.fields
    if (f.rtc !== undefined) await recBoard.regWrite('rtc', f.rtc)
    await recBoard.regWrite('main', 0) // GPIO 唤醒同样恢复主核，主定时器起点重建
    await recBoard.inject('gpio', f.flag ?? 1)
    const { wake, observation } = await service.handleGpioWake({ atSec: gpioEv.at, fieldRtc: f.rtc })
    check('gpio-flag-readback-1-then-cleared', wake.flagRead === 1 && wake.flagAfterClearRead === 0, wake)
    check('gpio-wake-execution-proven', wake.executionProven === true, { wake })
    step(gpioEv.at, `GPIO 早于闹钟唤醒：标志读回 ${wake.flagRead}→${wake.flagAfterClearRead}，RTC=${wake.counters.rtc}；独立 GPIO 观测照常`, {
      wake: { source: wake.source, flagRead: wake.flagRead, counters: wake.counters },
      observationId: observation.id,
    })
  }

  // ---- S5 29 号计划槽闹钟在睡眠间到点：硬件锁存 alarm 标志（此时不读）----
  const dueSlotSec = 29
  await advanceTo(dueSlotSec)
  await recBoard.inject('alarm', 1)
  step(dueSlotSec, `计划槽 ${dueSlotSec}s 闹钟在睡眠间到点，alarm 标志锁存（暂不读）`)

  // ---- S6 t=31 主恢复唤醒：计数快照 + 实际唤醒记录，开启 W31 窗口 ----
  let w31 = null
  if (wakeEv) {
    await advanceTo(wakeEv.at)
    const f = wakeEv.fields
    if (f.rtc !== undefined) await recBoard.regWrite('rtc', f.rtc)
    if (f.main !== undefined) await recBoard.regWrite('main', f.main)
    if (f.epoch !== undefined) await recBoard.regWrite('epoch', f.epoch)
    const out = await service.handleMainWake({ atSec: wakeEv.at, source: 'rtc-alarm', field: f })
    w31 = out.window
    await service.deliverFirstWindowV1()
    check('w31-wake-counters', out.wake.counters.rtc === f.rtc && out.wake.counters.main === f.main && out.wake.counters.epoch === f.epoch, out.wake.counters)
    step(wakeEv.at, `主恢复唤醒 W${wakeEv.at}：RTC=${f.rtc} main=${f.main} epoch=${f.epoch}；first 窗口当班交付粗结论`, { windowId: w31.id })
  }

  // ---- S7 next-ref 校时请求到达（32）----
  const reqRef = reqById['next-ref']
  if (reqRef) {
    await advanceTo(reqRef.at)
    service.submitRequest(reqRef)
    step(reqRef.at, `校时/跨时钟对齐请求 ${reqRef.id} 到达（toleranceMs=${reqRef.toleranceMs}），进入 W31 备用域单槽竞争`)
  }

  // ---- S8 next-capture 新传感器请求（33）：仲裁 → capture-first → 真实采样 ----
  let capture9 = null
  const reqCap = reqById['next-capture']
  if (reqCap && w31) {
    await advanceTo(reqCap.at)
    service.submitRequest(reqCap)
    const decision = service.resolveBackupSlot({
      windowId: w31.id,
      atSec: reqCap.at,
      contenders: [
        { requestId: 'next-ref', kind: 'align' },
        { requestId: 'next-capture', kind: 'capture' },
      ],
    })
    check('mutex-selects-capture-first', decision.selected.requestId === 'next-capture' && decision.deferred.requestId === 'next-ref', decision)

    // 用现场输入偏移的时钟模型呈现捕获时刻的两路计数（E1 RTC 锚 W31 R=50；main 锚 W31 M=0）。
    const rtcRig = new SimClock({ ticksPerSec: contract.rtc.ticksPerSec, mod: contract.rtc.mod, ppm: inputs.rtcPpm, initial: 50, startMs: 31_000 })
    const mainRig = new SimClock({ ticksPerSec: contract.main.ticksPerSec, mod: contract.main.mod, ppm: inputs.mainPpm, initial: 0, startMs: 31_000 })
    const capAtMs = reqCap.at * 1000
    const rtcCap = rtcRig.readingAt(capAtMs)
    const mainCap = mainRig.readingAt(capAtMs)
    await recBoard.regWrite('rtc', rtcCap)
    await recBoard.regWrite('main', mainCap)

    capture9 = await service.executeCapture(reqCap, {
      atSec: reqCap.at,
      rtcAtCapture: rtcCap,
      mainAtCapture: mainCap,
      rtcAnchor: { c: wakeEv?.fields?.rtc ?? 50, tMs: (wakeEv?.at ?? 31) * 1000 },
    })
    check('capture9-executed-with-values', capture9.status === 'executed' && JSON.stringify(capture9.values) === '[4,8,5]', {
      values: capture9.values,
      evidence: capture9.boardEvidence,
      grade: capture9.attributionAtDelivery.grade,
      uncertaintyMs: capture9.attributionAtDelivery.uncertaintyMs,
    })
    check('capture9-conservative-grade-coarse-within-350', capture9.attributionAtDelivery.grade === 'coarse' && capture9.attributionAtDelivery.uncertaintyMs <= contract.capture.allowCoarseMs, capture9.attributionAtDelivery)
    step(reqCap.at, `仲裁结果：${decision.selected.requestId} 获得备用域槽位，先按保守时界执行捕获 9（${capture9.segment.durationMs}ms 合成负载段）`, {
      decision: { selected: decision.selected, deferred: decision.deferred },
      capture: { id: 9, values: capture9.values, rtc: rtcCap, main: mainCap, atDelivery: capture9.attributionAtDelivery },
      flashOffset: capture9.flashOffset,
    })
  }

  // ---- S9 t=38 晚读闹钟标志 + 编程下一次闹钟 49s ----
  let staleAlarm = null
  if (alarmEv) {
    await advanceTo(alarmEv.at)
    staleAlarm = await service.readStaleAlarmFlag({ atSec: alarmEv.at, dueSlotSec: 29 })
    check('stale-alarm-flag-read-1-cleared', staleAlarm.flagRead === 1 && staleAlarm.flagAfterClearRead === 0, staleAlarm)
    check('stale-flag-does-not-prove-sample', staleAlarm.provesSampleExecution === false, staleAlarm)

    const targetSec = alarmEv.fields.scheduled ?? contract.capture.nextWakeAt
    // 用参考锚点坐标系（R=101@44.9s，偏移=现场输入）求 49s 的 RTC 比较 tick。
    const e2 = new SimClock({ ticksPerSec: contract.rtc.ticksPerSec, mod: contract.rtc.mod, ppm: inputs.rtcPpm, initial: refEv?.fields?.rtc ?? 101, startMs: 44_900 })
    const rtcTick = e2.alarmTickAt(targetSec * 1000)
    const nextAlarm = await service.programNextAlarm({ atSec: alarmEv.at, targetSec, rtcTick, reason: 'next-schedulable-alarm' })
    check('next-alarm-is-49-tick-133', nextAlarm.atSec === contract.capture.nextWakeAt && nextAlarm.rtcTick === 133 && nextAlarm.programmed, nextAlarm)
    const ramPlan = await store.ram.readNextPlan()
    check('next-alarm-plan-written-to-ram', ramPlan && ramPlan.atSec === targetSec && ramPlan.rtcTick === rtcTick, ramPlan)
    step(alarmEv.at, `晚读闹钟标志 flag=${staleAlarm.flagRead}（读后清零）：不证明 29 槽采样；随即编程下一次闹钟 t=${targetSec}s → alarm tick=${rtcTick}`, {
      staleAlarm: { flagRead: staleAlarm.flagRead, dueSlotSec: 29, provesSample: false },
      nextAlarm,
      ramPlan,
    })
  }

  // ---- S10 t=45 独立参考读：被推迟的跨时钟对齐在后续窗口完成，校时入账并修订历史 ----
  let calibration = null
  if (refEv) {
    await advanceTo(refEv.at)
    const f = refEv.fields
    await recBoard.regWrite('rtc', f.rtc)
    calibration = await service.applyReferenceCalibration({
      requestId: 'next-ref',
      atSec: refEv.at,
      rtc: f.rtc,
      timeRangeSec: f.time,
      readMs: contract.reference.readMs,
    })
    const cap9After = service.captures.get(9)?.attributionAfterCalibration
    check('calibration-refines-capture9-to-precise', cap9After && cap9After.grade === 'precise' && cap9After.uncertaintyMs <= contract.capture.maxUncertaintyMs, cap9After)
    const firstEffect = calibration.effects.find(e => e.target === 'window:first')
    check('late-calibration-changes-first-history', firstEffect?.changesHistory === true, firstEffect?.changeSummary)
    check('reference-map-consistent-with-sample52', calibration.referenceCheck.consistent === true, calibration.referenceCheck)
    step(refEv.at, `读独立参考 R=${f.rtc} ↔ 真实时间 [${f.time[0]},${f.time[1]}]s：重建休眠前后映射，修订 first 历史与捕获 9 归属`, {
      calibrationId: calibration.id,
      referenceCheck: calibration.referenceCheck,
      effects: calibration.effects.map(e => ({ target: e.target, changesHistory: e.changesHistory, summary: e.changeSummary })),
    })
  }

  // ---- S11 t=51 query 查询捕获 9 ----
  let queryResult = null
  const reqQuery = reqById['query']
  if (reqQuery) {
    await advanceTo(reqQuery.at)
    service.submitRequest(reqQuery)
    queryResult = service.queryCapture(reqQuery.capture)
    check('query-returns-capture-9', !!queryResult && queryResult.id === 9 && queryResult.values.join(',') === '4,8,5', {
      id: queryResult?.id,
      values: queryResult?.values,
      gradeAtCapture: queryResult?.toleranceAtCapture?.grade,
      gradeAfter: queryResult?.toleranceAfterCalibration?.grade,
      nextAlarm: queryResult?.nextAlarm,
    })
    step(reqQuery.at, `查询请求 ${reqQuery.id} → 捕获 ${reqQuery.capture}：实际采样、该时刻容差、校时后容差、下一次闹钟`, {
      query: {
        id: queryResult?.id,
        values: queryResult?.values,
        toleranceAtCapture: queryResult?.toleranceAtCapture,
        toleranceAfterCalibration: queryResult?.toleranceAfterCalibration,
        nextAlarm: queryResult?.nextAlarm,
      },
    })
  }

  // ---- S12 t=52 另一仪器的样点来件对账 ----
  let observer = null
  if (sampleEv) {
    await advanceTo(sampleEv.at)
    const f = sampleEv.fields
    await recBoard.regWrite('rtc', f.rtc)
    const mainRig = new SimClock({ ticksPerSec: contract.main.ticksPerSec, mod: contract.main.mod, ppm: inputs.mainPpm, initial: 0, startMs: 31_000 })
    await recBoard.regWrite('main', mainRig.readingAt(sampleEv.at * 1000))
    observer = service.registerObserverSample({ atSec: sampleEv.at, id: f.id, rtc: f.rtc, values: f.values })
    check('observer-sample-matches-capture9', observer.matchedCapture === true && observer.valuesMatch === true, observer)
    step(sampleEv.at, `另一仪器观察到合成负载段样点 id=${f.id} RTC=${f.rtc} values=${JSON.stringify(f.values)}，与捕获 9 对账一致`, { observer })
  }

  // ---- S13 追加一笔只对未来窗生效的校时，展示另一种影响 ----
  let futureCal = null
  if (includeFutureCal) {
    const atSec = 53
    await advanceTo(atSec)
    futureCal = service.registerFutureCalibration({ requestId: 'future-cal', atSec, targetWindowSec: 60 })
    check('future-calibration-is-future-only', futureCal.effects[0].changesHistory === false, futureCal.effects[0])
    step(atSec, '晚到校时（面向 60s 未来窗）：不改动任何已交付历史，只对未来窗生效')
  }

  // ---- S14 存储与板卡状态汇总 ----
  const flashFrames = await store.readFlashFrames()
  const inspect = await recBoard.inspect()
  const ramPlan = await store.ram.readNextPlan()
  const allChecksPass = checks.every(c => c.pass)

  const report = {
    schema: 'rtc-recorder-scenario-report/v1',
    generatedAt: new Date().toISOString(),
    dataDir,
    inputs: service.inputs,
    constants: {
      rtc: contract.rtc,
      main: contract.main,
      reference: contract.reference,
      capture: contract.capture,
      availableMs: contract.availableMs,
      backupLoss: contract.backupLoss,
    },
    board: {
      port: handle.port ?? null,
      boot: recBoard.ops.filter(o => o.op === 'power-on').at(-1)?.boot ?? null,
      inspect: { ram: inspect.ram, flash: inspect.flash, wear: inspect.wear },
      opsCount: recBoard.ops.length,
      ops: recBoard.ops,
      ramNextPlan: ramPlan,
      flashFrames: flashFrames.map(f => ({ offset: f.offset, type: f.type, atSec: f.atSec, code: f.code, p: f.p })),
      flashFrameCount: flashFrames.length,
    },
    timeline: stepLog,
    checks,
    allChecksPass,
    ...service.exportState(),
    queryResult: queryResult ? {
      id: queryResult.id,
      values: queryResult.values,
      toleranceAtCapture: queryResult.toleranceAtCapture,
      toleranceAfterCalibration: queryResult.toleranceAfterCalibration,
      nextAlarm: queryResult.nextAlarm,
    } : null,
  }

  return {
    report,
    service,
    store,
    recBoard,
    handle,
    stop: async () => {
      try {
        recBoard.close()
      } catch {}
      if (handle?.stop) await handle.stop()
    },
  }
}

/** 写报告 JSON 并确保目录存在。 */
export async function writeReport(report, outPath) {
  const resolved = path.resolve(outPath)
  await mkdir(path.dirname(resolved), { recursive: true })
  await writeFile(resolved, JSON.stringify(report, null, 2) + '\n', 'utf8')
  return resolved
}
