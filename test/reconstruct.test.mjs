import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { REPO_ROOT } from '../lib/board-client.mjs'
import { gradeInterval } from '../lib/clock.mjs'
import {
  classifyCounterJump,
  conservativeCounterRange,
  calibratedCounterRange,
  combineIndependentRanges,
  attributeSegment,
  rateBounds,
} from '../lib/reconstruct.mjs'

const contract = JSON.parse(await readFile(path.join(REPO_ROOT, 'data', 'contract.json'), 'utf8'))
const rtc = contract.rtc
const main = contract.main

test('RTC 相邻快照：同纪元正常增量被识别为 normal', () => {
  const verdict = classifyCounterJump({ c: 50, tMs: 31_000 }, { c: 65, tMs: 33_000 }, rtc)
  assert.equal(verdict.kind, 'normal')
  assert.equal(verdict.impliedWraps, 0)
})

test('主核 0→64 跨越 5 个模周期被识别为 wrap 并解析回绕数', () => {
  const verdict = classifyCounterJump({ c: 0, tMs: 31_000 }, { c: 64, tMs: 52_000 }, main)
  assert.equal(verdict.kind, 'wrap')
  assert.equal(verdict.impliedWraps, 5)
})

test('备用域短断后的 RTC 跳变无法用任何回绕解释 → reset（时钟归零）', () => {
  // 班次记录 t=12 R=34 → t=25 R=3，中间 19s 备用域掉电。
  const verdict = classifyCounterJump({ c: 34, tMs: 12_000 }, { c: 3, tMs: 25_000 }, rtc)
  assert.equal(verdict.kind, 'reset')
})

test('R=250@5 → R=34@12 的起点装载断档同样判为 reset/换纪元', () => {
  const verdict = classifyCounterJump({ c: 250, tMs: 5_000 }, { c: 34, tMs: 12_000 }, rtc)
  assert.equal(verdict.kind, 'reset')
})

test('保守区间使用契约 ppm 全边界，捕获时刻宽度落在粗时间桶（80<w<=350）', () => {
  const range = conservativeCounterRange({ c0: 50, t0Ms: 31_000, c1: 65, spec: rtc })
  const width = range[1] - range[0]
  assert.ok(width > 80 && width <= 350, `width=${width}`)
  assert.equal(gradeInterval(range, contract.capture), 'coarse')
  // 区间应覆盖实际执行时刻 33.0s。
  assert.ok(range[0] <= 33_000 && range[1] >= 33_000, JSON.stringify(range))
})

test('标定偏移 + 主核细计数把捕获归属收紧到 80ms 精确桶', () => {
  const rtcRange = calibratedCounterRange({ c0: 50, t0Ms: 31_000, c1: 65, spec: rtc, ppm: -700 })
  const mainRange = calibratedCounterRange({ c0: 0, t0Ms: 31_000, c1: 128, spec: main, ppm: 0 })
  const combined = combineIndependentRanges([rtcRange, mainRange])
  const width = combined[1] - combined[0]
  assert.ok(width <= contract.capture.maxUncertaintyMs, `width=${width}`)
  assert.equal(gradeInterval(combined, contract.capture), 'precise')
  assert.ok(combined[0] <= 33_000 && combined[1] >= 33_000)
})

test('参考锚点链复现 49s 闹钟 tick=133 与 52s 样点 R=157', () => {
  const range49 = calibratedCounterRange({ c0: 101, t0RangeMs: [44_800, 45_100], c1: 133, spec: rtc, ppm: -700 })
  // R=133 对应区间应包含 49s。
  assert.ok(range49[0] <= 49_000 && range49[1] >= 49_000, JSON.stringify(range49))
  const range52 = calibratedCounterRange({ c0: 101, t0RangeMs: [44_800, 45_100], c1: 157, spec: rtc, ppm: -700 })
  assert.ok(range52[0] <= 52_000 && range52[1] >= 52_000, JSON.stringify(range52))
})

test('attributeSegment 同时给出当班保守结论与校时后结论', () => {
  const conservative = conservativeCounterRange({ c0: 50, t0Ms: 31_000, c1: 65, spec: rtc })
  const refinedMain = calibratedCounterRange({ c0: 0, t0Ms: 31_000, c1: 128, spec: main, ppm: 0 })
  const attr = attributeSegment({
    conservativeRtc: conservative,
    refinedConstraints: [{ range: refinedMain, basis: 'main' }],
    tolerance: contract.capture,
  })
  assert.equal(attr.atDelivery.grade, 'coarse')
  assert.ok(attr.atDelivery.uncertaintyMs <= 350)
  assert.equal(attr.afterCalibration.grade, 'precise')
  assert.ok(attr.afterCalibration.uncertaintyMs <= 80)
  assert.deepEqual(attr.afterCalibration.basis, ['main'])
})

test('rateBounds 单调且包含名义速率', () => {
  const b = rateBounds(rtc)
  assert.ok(b.minHz < 8 && b.maxHz > 8)
  assert.ok(b.minTpm < 0.008 && b.maxTpm > 0.008)
})
