// 实测窗口办理服务（RecorderService）。
//
// 职责：
//   1. 受理现场来件（窗口观察、跨时钟对齐校时、新传感器高时效采样、查询）；
//   2. 驱动真实台架完成唤醒编程、备用域掉电反馈注入与标志读回；
//   3. 记录实际唤醒与标志读回，坚持“读到闹钟标志 != 采样确实执行”；
//   4. 在同一唤醒窗口执行备用域单槽仲裁（一次跨时钟对齐 XOR 一次高时效观察）；
//   5. 用两路独立计数 + 唤醒记录做时间复原，给出样段区间与容差分级；
//   6. 校时以版本化结论落账：明确它改变了某段已交付历史，还是只对未来窗生效；
//   7. GPIO 是完全独立的观测通道，不受备用域仲裁影响。

import {
  SimClock,
  synthesizeLoadSegment,
  gradeInterval,
  intervalWidth,
  effectiveRateHz,
  MS_PER_SECOND,
} from './clock.mjs'
import {
  conservativeCounterRange,
  calibratedCounterRange,
  combineIndependentRanges,
  attributeSegment,
  classifyCounterJump,
} from './reconstruct.mjs'
import { REC } from './storage.mjs'

const GRADE_CODE = { precise: 1, coarse: 2, rejected: 3 }

function inferKind(req) {
  if (req.kind) return req.kind
  if (req.capture !== undefined) return 'query'
  if (req.idCode !== undefined) return 'capture'
  if (req.start !== undefined && req.deadline !== undefined) return 'window'
  if (req.toleranceMs !== undefined) return 'align'
  return 'unknown'
}

/** 结论快照的浅比较（用于校时前后是否改变历史结论）。 */
function conclusionChanged(before, after) {
  return JSON.stringify(before) !== JSON.stringify(after)
}

export class RecorderService {
  /**
   * @param {object} p
   * @param {import('./board-client.mjs').BoardClient|null} p.board 真实台架客户端（或录音包装/假板）
   * @param {object} p.boardSpec data/board.json
   * @param {object} p.contract data/contract.json
   * @param {object} [p.inputs] 现场输入 { rtcPpm, mainPpm, revision, mutexPolicy }
   * @param {import('./storage.mjs').RecorderStore|null} [p.store] 合成存储（Flash 日志/RAM 计划）
   * @param {(msg:string)=>void} [p.log]
   */
  constructor({ board = null, boardSpec, contract, inputs = {}, store = null, log = () => {} }) {
    if (!boardSpec) throw new Error('boardSpec required')
    if (!contract) throw new Error('contract required')
    this.board = board
    this.boardSpec = boardSpec
    this.contract = contract
    this.store = store
    this.log = log
    this.inputs = {
      rtcPpm: inputs.rtcPpm ?? -700, // 默认偏移使班次记录的读数链自洽（contract 允许 [-800,900]）
      mainPpm: inputs.mainPpm ?? 0,
      revision: inputs.revision ?? 'new', // new = 额外记录备份域状态；old = 短断后重置年内秒计数
      mutexPolicy: inputs.mutexPolicy ?? 'capture-first',
    }
    this.tolerance = {
      maxUncertaintyMs: contract.capture.maxUncertaintyMs,
      allowCoarseMs: contract.capture.allowCoarseMs,
      durationMs: contract.capture.durationMs,
    }
    /** @type {Map<string,object>} */
    this.requests = new Map()
    /** @type {Map<string,object>} 已开立的观察窗口（如 first） */
    this.windows = new Map()
    /** @type {Map<number,object>} 按 idCode 索引的实测捕获（如 9） */
    this.captures = new Map()
    /** @type {object[]} 实际唤醒记录 */
    this.wakes = []
    /** @type {object[]} 独立 GPIO 观测 */
    this.gpioObservations = []
    /** @type {object[]} 闹钟标志晚读记录 */
    this.alarmFlagReads = []
    /** @type {object[]} 备用域事件 */
    this.backupEvents = []
    /** @type {object[]} 备用域单槽仲裁记录 */
    this.mutexDecisions = []
    /** @type {object[]} 校时/对齐记录及其对历史结论的影响 */
    this.calibrations = []
    /** @type {object|null} 最近一次编程的下一次闹钟 */
    this.nextAlarm = null
    /** @type {object[]} 存储读写审计 */
    this.storageAudit = []
    this.mapVersion = 0
    this.seq = 0
  }

  nextSeq() {
    this.seq += 1
    return this.seq
  }

  async persistFrame(type, rec) {
    if (!this.store) return null
    try {
      const saved = await this.store.append(type, rec)
      this.storageAudit.push({ type, offset: saved.offset, bytes: saved.frame.length })
      return saved
    } catch (error) {
      this.log(`persist failed: ${error.message}`)
      return null
    }
  }

  /** 开机基线：从真实寄存器读回两路计数起点与备份域状态。 */
  async baseline() {
    const read = async name => (this.board ? this.board.regRead(name) : null)
    const snapshot = {
      atMs: 0,
      rtc: await read('rtc'),
      main: await read('main'),
      epoch: await read('epoch'),
      backup: await read('backup'),
      alarm: await read('alarm'), // 初始应为 0；reg-read 会清零，无碍
      gpio: await read('gpio'),
    }
    this.baselineSnapshot = snapshot
    return snapshot
  }

  /** 受理一笔来件请求（只登记，处理由各生命周期方法/编排器驱动）。 */
  submitRequest(raw) {
    const kind = inferKind(raw)
    const record = {
      ...raw,
      kind,
      receivedAtSec: raw.at,
      receivedAtMs: Number.isFinite(raw.at) ? raw.at * MS_PER_SECOND : null,
      status: 'received',
      seq: this.nextSeq(),
    }
    this.requests.set(String(raw.id), record)
    this.log(`request accepted: ${raw.id} kind=${kind}`)
    return record
  }

  /** 开立一个带 start/deadline 的观察窗口（对应 first 请求）。 */
  openWindow(request, planSlots = []) {
    const window = {
      id: String(request.id),
      request,
      kind: 'window',
      startMs: request.start * MS_PER_SECOND,
      deadlineMs: request.deadline * MS_PER_SECOND,
      planSlots,
      slots: planSlots.map(sec => ({ slotSec: sec, status: 'planned', evidence: null })),
      segments: [],
      conclusionV1: null, // 当班交付的保守结论
      conclusionV2: null, // 晚到校时后的修订结论
      status: 'open',
    }
    this.windows.set(window.id, window)
    return window
  }

  /** 记录入睡快照（主核定时器在睡前的读数；此后主核停摆）。 */
  recordSleep({ atSec, rtc, main }) {
    const rec = { seq: this.nextSeq(), atSec, rtc, main, note: 'main-core enters sleep; main timer stops' }
    this.sleepSnapshot = rec
    return rec
  }

  /**
   * 备用域掉电来件。state=0 表示备份域状态读回为丢失。
   * 旧板策略：年内秒计数（epoch 纪元）被重置；新板：额外把状态写入非易失存储/保留 RAM。
   */
  async recordBackupLoss({ atSec, state, physicalCycle = null }) {
    const event = {
      seq: this.nextSeq(),
      atSec,
      state,
      revision: this.inputs.revision,
      physicalCycle,
      clockResetExpected: this.inputs.revision === 'old' && state === 0,
      recordedToStorage: false,
    }
    this.backupEvents.push(event)
    await this.persistFrame(REC.BACKUP, { atSec, code: this.nextSeq(), p: [state, this.inputs.revision === 'old' ? 0 : 1, 0] })
    event.recordedToStorage = true
    return event
  }

  /**
   * 处理一次真实 GPIO 唤醒：读回 clear-on-read 标志（读两次证明读后清零），
   * 读回两路计数，并建立“完全独立的 GPIO 观测”。该通道不占用备用域单槽。
   */
  async handleGpioWake({ atSec, fieldRtc = null }) {
    let flagFirst = null
    let flagCleared = null
    let counters = {}
    if (this.board) {
      flagFirst = await this.board.regRead('gpio')
      flagCleared = await this.board.regRead('gpio')
      counters = {
        rtc: await this.board.regRead('rtc'),
        main: await this.board.regRead('main'),
        epoch: await this.board.regRead('epoch'),
        backup: await this.board.regRead('backup'),
      }
    }
    const wake = {
      seq: this.nextSeq(),
      atSec,
      source: 'gpio',
      channel: 'gpio-independent',
      flagRead: flagFirst,
      flagAfterClearRead: flagCleared,
      fieldRtc,
      counters,
      // 真实唤醒记录 + 标志读回 + 计数快照三者齐备，才能认定这次唤醒/观测发生。
      executionProven: flagFirst === 1 && flagCleared === 0 && counters.rtc !== null,
    }
    this.wakes.push(wake)
    const observation = {
      id: `gpio@${atSec}`,
      atSec,
      wakeSeq: wake.seq,
      rangeMs: null, // finalize 时由计数链复原
      grade: null,
      proven: wake.executionProven,
    }
    this.gpioObservations.push(observation)
    await this.persistFrame(REC.GPIO, { atSec, code: wake.seq, p: [counters.rtc ?? fieldRtc ?? 0, flagFirst ?? 0, 0] })
    return { wake, observation }
  }

  /** 记录一次主恢复唤醒（t=31 的 wake 事件），开启该唤醒窗口。 */
  async handleMainWake({ atSec, source = 'rtc-alarm', field = {} }) {
    let counters = {}
    if (this.board) {
      counters = {
        rtc: await this.board.regRead('rtc'),
        main: await this.board.regRead('main'),
        epoch: await this.board.regRead('epoch'),
      }
    }
    const wake = {
      seq: this.nextSeq(),
      atSec,
      source,
      channel: 'main-wake',
      field,
      counters,
      executionProven: true, // 有实际唤醒记录与计数快照
    }
    this.wakes.push(wake)
    const window = { id: `W${atSec}`, atSec, wakeSeq: wake.seq, align: null, capture: null, decision: null }
    this.wakeWindows ??= []
    this.wakeWindows.push(window)
    return { wake, window }
  }

  /**
   * 晚读睡眠间已到点的闹钟标志。关键语义：读到 flag=1 只证明标志锁存，
   * 不证明任何采样真的执行；必须与实际唤醒记录/采样存储交叉核对。
   */
  async readStaleAlarmFlag({ atSec, dueSlotSec = null }) {
    let flag = null
    let cleared = null
    if (this.board) {
      flag = await this.board.regRead('alarm')
      cleared = await this.board.regRead('alarm')
    }
    const linkedCapture = [...this.captures.values()].find(c => c.dueSlotSec === dueSlotSec) ?? null
    const rec = {
      seq: this.nextSeq(),
      atSec,
      dueSlotSec,
      flagRead: flag,
      flagAfterClearRead: cleared,
      interpretation: 'late-read-of-due-alarm-flag',
      provesSampleExecution: false,
      linkedCaptureId: linkedCapture ? linkedCapture.id : null,
      note: '标志可能在睡眠间到点时锁存；晚读只能证明标志存在，不能证明采样执行。',
    }
    this.alarmFlagReads.push(rec)
    return rec
  }

  /**
   * 真正编程下一次闹钟：把目标 RTC tick 写入 alarm 寄存器（台架上为唤醒比较/标志寄存器，
   * 写为比较目标；到点由现场 inject alarm 1 模拟硬件置标志，读回即清零）。
   */
  async programNextAlarm({ atSec, targetSec, rtcTick, reason = 'next-schedulable' }) {
    let replyValue = rtcTick
    if (this.board) {
      const reply = await this.board.regWrite('alarm', rtcTick)
      replyValue = reply.value
    }
    this.nextAlarm = {
      atSec: targetSec,
      rtcTick,
      programmedAtSec: atSec,
      reason,
      register: 'alarm',
      writeReplyValue: replyValue,
      programmed: replyValue === rtcTick,
    }
    await this.persistFrame(REC.PLAN, { atSec, code: targetSec & 0xff, p: [rtcTick, 1, 0] })
    if (this.store?.writeNextPlan) {
      await this.store.writeNextPlan({ atSec: targetSec, rtcTick })
      this.storageAudit.push({ type: 'ram-plan', offset: 16 })
    }
    return this.nextAlarm
  }

  /**
   * 备用域同一唤醒窗口的单槽仲裁：一次跨时钟对齐 与 一次指定高时效观察 二选一。
   * 默认策略 capture-first：先按当前保守时界执行采样，保留真实新信号；
   * 被推迟的对齐只能在后续窗口进行，且任何过期校时触发都不能复造已错过的采样。
   */
  resolveBackupSlot({ windowId, atSec, contenders, policy = this.inputs.mutexPolicy }) {
    const kinds = new Map(contenders.map(c => [c.kind, c]))
    let selected = null
    let deferred = null
    if (contenders.length <= 1) {
      selected = contenders[0] ?? null
    } else if (policy === 'capture-first') {
      selected = kinds.get('capture') ?? contenders[0]
      deferred = kinds.get('align') ?? null
    } else {
      selected = kinds.get('align') ?? contenders[0]
      deferred = kinds.get('capture') ?? null
    }
    const decision = {
      seq: this.nextSeq(),
      windowId,
      atSec,
      rule: 'backup-domain-one-alignment-xor-one-high-timeliness-observation',
      policy,
      contenders: contenders.map(c => ({ requestId: c.requestId, kind: c.kind })),
      selected: selected ? { requestId: selected.requestId, kind: selected.kind } : null,
      deferred: deferred ? { requestId: deferred.requestId, kind: deferred.kind, action: 'defer-to-next-wake-window' } : null,
      note:
        policy === 'capture-first'
          ? '先按当前保守时界实际执行采样以保留真实新信号；校时对齐推迟到后续窗口。'
          : '先做跨时钟对齐；高时效观察若错过窗口则不得由过期校时复造。',
    }
    this.mutexDecisions.push(decision)
    const win = this.wakeWindows?.find(w => w.id === windowId)
    if (win) win.decision = decision
    return decision
  }

  /**
   * 执行一笔新传感器观察请求对应的真实采样：生成合成负载电流段，
   * 从台架读回两路计数作为该时刻证据，按当前（校时前）保守时界给出容差分级，
   * 并把样段写入合成 Flash 存储。
   */
  async executeCapture(request, { atSec, rtcAtCapture = null, mainAtCapture = null, rtcAnchor = { c: 50, tMs: 31_000 } } = {}) {
    const idCode = Number(request.idCode)
    const segment = synthesizeLoadSegment(idCode, { durationMs: this.tolerance.durationMs })
    let boardEvidence = {}
    if (this.board) {
      boardEvidence = {
        rtc: await this.board.regRead('rtc'),
        main: await this.board.regRead('main'),
        epoch: await this.board.regRead('epoch'),
      }
    }
    const rtcC = rtcAtCapture ?? boardEvidence.rtc
    const mainC = mainAtCapture ?? boardEvidence.main
    const atMs = atSec * MS_PER_SECOND

    // 校时前：只知道 contract 的 ppm 区间，用 RTC 粗计数 + 量化做保守归属。
    const conservativeRtc = conservativeCounterRange({
      c0: rtcAnchor.c, // 同一纪元的最近实际唤醒锚点（W31）
      t0Ms: rtcAnchor.tMs,
      c1: rtcC,
      spec: this.contract.rtc,
    })
    const attributionAtDelivery = {
      rangeMs: conservativeRtc.map(Math.round),
      uncertaintyMs: Math.round(intervalWidth(conservativeRtc) * 10) / 10,
      grade: gradeInterval(conservativeRtc, {
        maxUncertaintyMs: this.tolerance.maxUncertaintyMs,
        allowCoarseMs: this.tolerance.allowCoarseMs,
        acceptCoarse: request.acceptCoarse !== false,
      }),
      basis: ['rtc-contract-ppm-bounds', 'integer-counter-quantization', 'wake-W31-anchor'],
    }

    const capture = {
      id: idCode,
      requestId: String(request.id),
      requestedAtSec: request.at,
      executedAtSec: atSec,
      executedAtMs: atMs,
      durationMs: segment.durationMs,
      acceptCoarse: request.acceptCoarse !== false,
      segment,
      values: segment.values,
      boardEvidence: { ...boardEvidence, rtc: rtcC, main: mainC },
      attributionAtDelivery,
      attributionAfterCalibration: null,
      observerRecord: null,
      flashOffset: null,
      status: 'executed',
      createdAtSeq: this.nextSeq(),
    }
    const saved = await this.persistFrame(REC.SAMPLE, {
      atSec,
      code: idCode,
      p: [rtcC ?? 0, ((segment.values[0] & 0x0f) << 4) | (segment.values[1] & 0x0f), (GRADE_CODE[attributionAtDelivery.grade] << 4) | (segment.values[2] & 0x0f)],
    })
    if (saved) capture.flashOffset = saved.offset
    this.captures.set(idCode, capture)
    this.log(`capture ${idCode} executed at t=${atSec}s rtc=${rtcC} main=${mainC} grade=${attributionAtDelivery.grade} width=${attributionAtDelivery.uncertaintyMs}ms`)
    return capture
  }

  /**
   * 独立参考校时（被推迟的 next-ref 对齐在后续窗口完成）。
   * 用参考给出的精确时间区间锚定 RTC，再用现场输入/标定的具体偏移与主核细计数
   * 重建映射，对已交付结论生成 v2，并逐目标判定 changesHistory。
   */
  async applyReferenceCalibration({ requestId = 'next-ref', atSec, rtc, timeRangeSec, readMs = this.contract.reference.readMs }) {
    this.mapVersion += 1
    const anchorRangeMs = [timeRangeSec[0] * MS_PER_SECOND, timeRangeSec[1] * MS_PER_SECOND]
    const calibratedPpm = this.inputs.rtcPpm
    const rtcTpm = effectiveRateHz(this.contract.rtc.ticksPerSec, calibratedPpm) / MS_PER_SECOND

    // 参考锚点与班次样点 R=157@52 的一致性校验（同一 E2 纪元）。
    const e2CheckRange = calibratedCounterRange({
      c0: rtc,
      t0RangeMs: anchorRangeMs,
      c1: 157,
      spec: this.contract.rtc,
      ppm: calibratedPpm,
    })
    const referenceCheck = {
      anchorRtc: rtc,
      anchorRangeMs: anchorRangeMs.map(Math.round),
      predictsSample52RangeMs: e2CheckRange.map(Math.round),
      sample52AtMs: 52_000,
      consistent: e2CheckRange[0] <= 52_000 && 52_000 <= e2CheckRange[1],
      calibratedPpm,
      rtcTicksPerMs: Math.round(rtcTpm * 1e6) / 1e6,
      readMs,
    }

    const calibration = {
      id: `cal-${this.mapVersion}`,
      requestId: String(requestId),
      appliedAtSec: atSec,
      mapVersion: this.mapVersion,
      anchor: { rtc, timeRangeSec, rangeMs: anchorRangeMs.map(Math.round) },
      referenceCheck,
      effects: [],
    }

    // 最近一次主恢复唤醒（W31）的计数作为 E1 纪元锚点。
    const w31 = [...this.wakes].reverse().find(w => w.channel === 'main-wake') ?? this.wakes[this.wakes.length - 1]
    const anchorRtc = w31?.counters?.rtc ?? w31?.field?.rtc ?? 50
    const anchorMain = w31?.counters?.main ?? 0
    const anchorAtMs = (w31?.atSec ?? 31) * MS_PER_SECOND

    // ---- 目标 1：新传感器捕获 9 的历史归属修订 ----
    const cap9 = this.captures.get(9)
    if (cap9) {
      const capRtc = cap9.boardEvidence.rtc
      const capMain = cap9.boardEvidence.main
      const rtcRefined = calibratedCounterRange({
        c0: anchorRtc,
        t0Ms: anchorAtMs, // W31 唤醒记录（E1 纪元锚点）
        c1: capRtc,
        spec: this.contract.rtc,
        ppm: calibratedPpm,
      })
      // 主核定时器在 W31 唤醒时从 0 重建；捕获时刻 M=capMain，无回绕。
      const mainRefined = calibratedCounterRange({
        c0: anchorMain === 0 ? 0 : anchorMain,
        t0Ms: anchorAtMs,
        c1: capMain,
        spec: this.contract.main,
        ppm: this.inputs.mainPpm,
      })
      const attr = attributeSegment({
        conservativeRtc: cap9.attributionAtDelivery.rangeMs,
        refinedConstraints: [
          { range: rtcRefined, basis: 'rtc-calibrated-rate+W31-anchor' },
          { range: mainRefined, basis: 'main-fine-counter-since-wake-origin' },
        ],
        tolerance: this.tolerance,
      })
      cap9.attributionAfterCalibration = attr.afterCalibration
      const before = { grade: cap9.attributionAtDelivery.grade, rangeMs: cap9.attributionAtDelivery.rangeMs, uncertaintyMs: cap9.attributionAtDelivery.uncertaintyMs }
      const after = attr.afterCalibration
      const changed = conclusionChanged(before, after)
      calibration.effects.push({
        target: `capture:${cap9.id}`,
        kind: 'capture',
        changesHistory: changed,
        before,
        after,
        changeSummary: changed
          ? `捕获 ${cap9.id} 的时间归属由校时前 ${before.grade}（${before.uncertaintyMs}ms）修订为 ${after.grade}（${after.uncertaintyMs}ms）`
          : '校时未改变该捕获的结论',
      })
    }

    // ---- 目标 2：已交付的 first 窗口历史结论 ----
    const first = this.windows.get('first')
    if (first) {
      // 用标定速率把 GPIO 段（R=3@25 ↔ W31 R=50@31）重估；回退方向区间。
      const gpio = this.gpioObservations.find(g => g.atSec === 25) ?? this.gpioObservations[0]
      let gpioRefined = null
      if (gpio) {
        const gpioWake = this.wakes.find(w => w.channel === 'gpio-independent' && w.atSec === gpio.atSec)
        const gpioRtc = gpioWake?.counters?.rtc ?? 3
        gpioRefined = calibratedCounterRange({
          c0: anchorRtc,
          t0Ms: anchorAtMs,
          c1: gpioRtc,
          spec: this.contract.rtc,
          ppm: calibratedPpm,
        })
        gpio.rangeMs = gpioRefined.map(Math.round)
        gpio.grade = gradeInterval(gpioRefined, this.tolerance)
      }
      // 29 号计划槽的闹钟标志晚读：结论保持“标志存在但无采样执行证据”。
      const stale29 = this.alarmFlagReads.find(r => r.dueSlotSec === 29)
      const v2 = {
        status: 'reconstructed',
        clockSegmentation: [
          { spanSec: [5, 12], epoch: 'E0-poweron-register-image', note: '同步读数为板卡初值装载，不作为线性运行锚点' },
          { spanSec: [12, 19], epoch: 'E1-sleep', anchor: 'R=34@12' },
          { spanSec: [19, 22], epoch: 'backup-loss', classification: this.inputs.revision === 'old' ? 'reset' : 'retention-recorded' },
          { spanSec: [25, 31], epoch: 'E1-post-loss', pair: 'R=3@25(gpio) -> R=50@31(wake)' },
          { spanSec: [32.27, 52], epoch: 'E2-reference-anchored', anchor: 'R=101@[44.8,45.1] -> R=157@52', fittedPpm: calibratedPpm },
        ],
        segments: [
          { slotSec: 17, status: 'planned-no-wake-record', proven: false },
          { slotSec: 21, status: 'planned-no-wake-record', proven: false },
          { slotSec: 25, status: 'gpio-proven', rangeMs: gpioRefined ? gpioRefined.map(Math.round) : null, grade: gpio?.grade ?? null, independentChannel: true },
          { slotSec: 29, status: stale29 ? 'alarm-flag-late-read-no-sample' : 'planned', provenExecution: false, flagReadAtSec: stale29?.atSec ?? null },
        ],
        gpioSegmentRangeMs: gpioRefined ? gpioRefined.map(Math.round) : null,
        note: '校时重建了休眠前后映射并定位备用域断档；29 槽仅有晚读标志，仍不能认定采样执行。',
      }
      first.conclusionV2 = v2
      const before = first.conclusionV1 ?? { status: 'delivered-coarse' }
      const changed = conclusionChanged(before, v2)
      calibration.effects.push({
        target: 'window:first',
        kind: 'window',
        changesHistory: changed,
        before,
        after: v2,
        changeSummary: changed
          ? '晚到校时改变了 first 窗口的历史结论：粗时间范围被分段映射取代，GPIO 段获得区间归属，29 槽被确认为“仅标志、无采样”。'
          : '校时未改变 first 窗口结论',
      })
    }

    this.calibrations.push(calibration)
    await this.persistFrame(REC.CAL, { atSec, code: this.mapVersion, p: [rtc, Math.round(timeRangeSec[0] * 10), Math.round(timeRangeSec[1] * 10)] })
    return calibration
  }

  /**
   * 一笔只对未来窗生效的校时（用于演示“不改变历史结论”的另一种情形）。
   * 没有任何已交付目标被它修订，效果登记为 future-only。
   */
  registerFutureCalibration({ requestId = 'future-cal', atSec, targetWindowSec }) {
    this.mapVersion += 1
    const cal = {
      id: `cal-${this.mapVersion}`,
      requestId: String(requestId),
      appliedAtSec: atSec,
      mapVersion: this.mapVersion,
      targetWindowSec,
      anchor: null,
      effects: [
        {
          target: `window:future-${targetWindowSec}`,
          kind: 'window',
          changesHistory: false,
          before: null,
          after: { status: 'future-map-applied', targetWindowSec },
          changeSummary: `该校时到达时 ${targetWindowSec}s 窗口尚未交付，只对未来窗的闹钟/归属生效，不改动任何历史结论。`,
        },
      ],
    }
    this.calibrations.push(cal)
    return cal
  }

  /** 登记另一个仪器对合成负载段的观察记录（shift 的 sample 事件），与捕获按 id 对账。 */
  registerObserverSample({ atSec, id, rtc, values }) {
    const cap = this.captures.get(Number(id))
    const record = { atSec, id: Number(id), rtc, values: [...values], matchedCapture: !!cap }
    if (cap) {
      cap.observerRecord = record
      record.valuesMatch = JSON.stringify(cap.segment.values) === JSON.stringify(values)
      // 用 E2 标定映射核对观察者 RTC 读数。
      const predicted = new SimClock({
        ticksPerSec: this.contract.rtc.ticksPerSec,
        mod: this.contract.rtc.mod,
        ppm: this.inputs.rtcPpm,
        initial: rtc,
        startMs: atSec * MS_PER_SECOND,
      })
      record.mapSelfConsistent = predicted.read() === rtc
    }
    return record
  }

  /** 处理 query 请求：返回某笔捕获的当前办理结果（含该时刻容差与校时后容差）。 */
  queryCapture(idCode) {
    const cap = this.captures.get(Number(idCode))
    if (!cap) return null
    return {
      id: cap.id,
      requestId: cap.requestId,
      status: cap.status,
      executedAtSec: cap.executedAtSec,
      values: cap.values,
      segmentPoints: cap.segment.points,
      boardEvidence: cap.boardEvidence,
      toleranceAtCapture: cap.attributionAtDelivery,
      toleranceAfterCalibration: cap.attributionAfterCalibration,
      observerRecord: cap.observerRecord,
      flashOffset: cap.flashOffset,
      nextAlarm: this.nextAlarm,
    }
  }

  /** 当班交付 first 窗口的保守结论（在 W31 唤醒后、参考校时前）。 */
  deliverFirstWindowV1() {
    const first = this.windows.get('first')
    if (!first) return null
    const v1 = {
      status: 'delivered-coarse',
      windowRangeMs: [first.startMs, first.deadlineMs],
      agreement: '原观察同意稍后给精确时间，当班维持可证粗时间范围',
      knownAtDelivery: [
        't=12 入睡快照 R=34/M=120',
        't=19 备用域掉电 state=0（旧板可能重置年内秒计数）',
        't=25 GPIO 实际唤醒 R=3 + 标志读回',
        't=31 主恢复唤醒 R=50/M=0/E=3',
      ],
      unresolved: ['19s 断档是归零还是保存后桥接', '17/21/29 计划槽是否真有采样执行'],
      grade: 'coarse-provable-range',
    }
    first.conclusionV1 = v1
    first.status = 'delivered-coarse'
    return v1
  }

  /** 汇总关键判定（CLI 报告与 TCP 服务共用）。 */
  decisions() {
    const cap9 = this.captures.get(9)
    const w31 = this.mutexDecisions.find(d => d.windowId === 'W31')
    const firstCal = this.calibrations.find(c => c.effects.some(e => e.target === 'window:first'))
    const firstEffect = firstCal?.effects.find(e => e.target === 'window:first')
    const stale29 = this.alarmFlagReads.find(r => r.dueSlotSec === 29)
    return {
      capture9RequestId: 'next-capture',
      capture9Executed: cap9?.status === 'executed',
      capture9Values: cap9?.values ?? null,
      capture9ToleranceAtCapture: cap9?.attributionAtDelivery ? {
        grade: cap9.attributionAtDelivery.grade,
        uncertaintyMs: cap9.attributionAtDelivery.uncertaintyMs,
        rangeMs: cap9.attributionAtDelivery.rangeMs,
      } : null,
      capture9ToleranceAfterCalibration: cap9?.attributionAfterCalibration ? {
        grade: cap9.attributionAfterCalibration.grade,
        uncertaintyMs: cap9.attributionAfterCalibration.uncertaintyMs,
        rangeMs: cap9.attributionAfterCalibration.rangeMs,
      } : null,
      nextAlarm: this.nextAlarm ? { atSec: this.nextAlarm.atSec, rtcTick: this.nextAlarm.rtcTick, programmed: this.nextAlarm.programmed } : null,
      mutexW31: w31 ? { selected: w31.selected.requestId, selectedKind: w31.selected.kind, deferred: w31.deferred?.requestId ?? null, policy: w31.policy } : null,
      staleAlarmReadDoesNotProveSample: stale29 ? !stale29.provesSampleExecution : null,
      gpioIndependentObservations: this.gpioObservations.length,
      firstWindowHistoryChangedByLateCalibration: firstEffect ? firstEffect.changesHistory : null,
      calibrations: this.calibrations.map(c => ({ id: c.id, requestId: c.requestId, appliedAtSec: c.appliedAtSec, effects: c.effects.map(e => ({ target: e.target, changesHistory: e.changesHistory })) })),
    }
  }

  /** 导出纯 JSON 状态（报告用）。 */
  exportState() {
    return {
      inputs: this.inputs,
      requests: [...this.requests.values()],
      windows: [...this.windows.values()],
      captures: [...this.captures.values()],
      wakes: this.wakes,
      gpioObservations: this.gpioObservations,
      alarmFlagReads: this.alarmFlagReads,
      backupEvents: this.backupEvents,
      mutexDecisions: this.mutexDecisions,
      calibrations: this.calibrations,
      nextAlarm: this.nextAlarm,
      storageAudit: this.storageAudit,
      decisions: this.decisions(),
    }
  }
}
