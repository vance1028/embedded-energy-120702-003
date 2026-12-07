import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  effectiveRateHz,
  intervalBetweenReadings,
  intervalWidth,
  gradeInterval,
  SimClock,
  synthesizeLoadSegment,
} from '../lib/clock.mjs'

const rtcSpec = { mod: 256, ppm: [-800, 900], ticksPerSec: 8 }
const mainSpec = { mod: 256, ppm: [-15, 20], ticksPerSec: 64 }

test('ppm 偏移按比例改变实际速率且落在契约边界内', () => {
  assert.equal(effectiveRateHz(8, 0), 8)
  assert.ok(Math.abs(effectiveRateHz(8, -700) - 7.9944) < 1e-9)
  assert.ok(effectiveRateHz(8, rtcSpec.ppm[0]) < 8)
  assert.ok(effectiveRateHz(8, rtcSpec.ppm[1]) > 8)
  assert.ok(effectiveRateHz(64, mainSpec.ppm[1]) > 64)
})

test('整数计数量化给出 ±1 tick 的保守区间', () => {
  // 锚点 c0=50@31000ms，目标 c1=65，名义 8Hz（0.008 tick/ms）。
  const range = intervalBetweenReadings({ c0: 50, t0Ms: 31_000, c1: 65, ticksPerMs: 0.008 })
  assert.deepEqual(range.map(Math.round), [32_750, 33_000])
  assert.equal(Math.round(intervalWidth(range)), 250) // 2 tick 的 RTC 量化宽度
})

test('已解析回绕次数把跨模相位增量补回', () => {
  // 主核 M=0@31s -> M=64@52s，实际经过 1344 tick = 5*256+64。
  const range = intervalBetweenReadings({ c0: 0, t0Ms: 31_000, c1: 64, ticksPerMs: 64 / 1000, wraps: 5 })
  assert.ok(range[0] > 51_980 && range[1] < 52_020, JSON.stringify(range))
  assert.ok(intervalWidth(range) < 32)
})

test('参考区间锚点会把自身不确定度传播进目标区间', () => {
  const range = intervalBetweenReadings({
    c0: 101,
    t0RangeMs: [44_800, 45_100],
    c1: 157,
    ticksPerMs: 7.9944 / 1000,
  })
  assert.ok(range[0] < 52_000 && range[1] > 52_000)
  assert.ok(intervalWidth(range) > 500) // 300ms 参考读窗 + 量化
})

test('容差分级：80ms 精确 / 350ms 粗 / 超出拒绝 / 不接受粗', () => {
  const tol = { maxUncertaintyMs: 80, allowCoarseMs: 350, acceptCoarse: true }
  assert.equal(gradeInterval([0, 64], tol), 'precise')
  assert.equal(gradeInterval([0, 253], tol), 'coarse')
  assert.equal(gradeInterval([0, 400], tol), 'rejected')
  assert.equal(gradeInterval([0, 253], { ...tol, acceptCoarse: false }), 'rejected')
})

test('规范偏移 -700ppm 同时复现班次 RTC 读数链', () => {
  // E2：参考 R=101 对应 t≈44.9s（在 [44.8,45.1] 内），样点 R=157@52s。
  const e2 = new SimClock({ ticksPerSec: 8, mod: 256, ppm: -700, initial: 101, startMs: 44_900 })
  assert.equal(e2.readingAt(45_000), 101)
  assert.equal(e2.readingAt(52_000), 157)
  assert.equal(e2.alarmTickAt(49_000), 133) // nextWakeAt=49 -> alarm tick
  // E1：GPIO R=3@25（相位取 3.01）-> W31 R=50@31。
  const e1 = new SimClock({ ticksPerSec: 8, mod: 256, ppm: -700, initial: 3.01, startMs: 25_000 })
  assert.equal(e1.read(), 3)
  assert.equal(e1.readingAt(31_000), 50)
})

test('SimClock 回绕与重置行为', () => {
  const clk = new SimClock({ ticksPerSec: 8, mod: 256, ppm: 0, initial: 250 })
  assert.equal(clk.advance(1000), 2) // 250 + 8 tick = 258，模 256 回绕到 2
  assert.equal(clk.read(), 2)
  clk.reset(0, 'backup-loss')
  assert.equal(clk.read(), 0)
  assert.equal(clk.resets[0].reason, 'backup-loss')
})

test('合成负载段确定性且关键值为 [4,8,5]', () => {
  const a = synthesizeLoadSegment(9, { durationMs: 350 })
  const b = synthesizeLoadSegment(9, { durationMs: 350 })
  assert.deepEqual(a.values, [4, 8, 5])
  assert.deepEqual(a.points, b.points)
  assert.equal(a.durationMs, 350)
  assert.ok(a.points.length >= 3)
  assert.ok(a.points.every(p => Number.isFinite(p.currentMa) && p.currentMa > 0))
})
