// 时间复原：从两路独立计数（RTC / 主核定时器）、实际唤醒记录与独立参考锚点，
// 为每一段实测推导真实时间区间，并区分：
//   normal      同一时钟纪元内的正常计数
//   wrap        模 256 回绕（可用纪元计数/速率约束解析回绕次数）
//   reset       备用域短断导致的时钟归零/纪元重建（旧板行为）
//   retention   新板备份域保存：状态与影子仍在，坐标可桥接
//   plan-change 闹钟计划被修改（目标时刻/目标 tick 变化）

import {
  effectiveRateHz,
  intervalBetweenReadings,
  intervalWidth,
  intersectAll,
  unionBounds,
  gradeInterval,
  MS_PER_SECOND,
} from './clock.mjs'

/** 用 contract 给出的 ppm 区间求某时钟的速率保守边界（tick/s 与 tick/ms）。 */
export function rateBounds(spec) {
  const minHz = effectiveRateHz(spec.ticksPerSec, spec.ppm[0])
  const maxHz = effectiveRateHz(spec.ticksPerSec, spec.ppm[1])
  return {
    minHz,
    maxHz,
    minTpm: minHz / MS_PER_SECOND,
    maxTpm: maxHz / MS_PER_SECOND,
  }
}

/**
 * 保守区间：在不知道具体晶振偏移（只知道 contract ppm 区间）时，
 * 取速率边界 × 读数量化的最宽包络。用于校时到来之前的“当前保守时界”。
 */
export function conservativeCounterRange({
  c0,
  t0Ms,
  c1,
  spec,
  mod = spec.mod ?? 256,
  wraps = 0,
  quantizationTicks = 1,
}) {
  const b = rateBounds(spec)
  const ranges = [
    intervalBetweenReadings({ c0, t0Ms, c1, ticksPerMs: b.minTpm, mod, wraps, quantizationTicks }),
    intervalBetweenReadings({ c0, t0Ms, c1, ticksPerMs: b.maxTpm, mod, wraps, quantizationTicks }),
  ]
  return unionBounds(ranges)
}

/**
 * 用已标定的具体 ppm（校时学到的偏移）计算同一纪元内两个读数的区间。
 */
export function calibratedCounterRange({
  c0,
  t0Ms = 0,
  t0RangeMs = null,
  c1,
  spec,
  ppm,
  mod = spec.mod ?? 256,
  wraps = 0,
  quantizationTicks = 1,
}) {
  const tpm = effectiveRateHz(spec.ticksPerSec, ppm) / MS_PER_SECOND
  return intervalBetweenReadings({ c0, t0Ms, t0RangeMs, c1, ticksPerMs: tpm, mod, wraps, quantizationTicks })
}

/**
 * 判别相邻两个计数快照之间的模数变化属于正常、回绕还是归零/断档。
 *
 * @param {object} a 前一快照 { c, tMs }
 * @param {object} b 后一快照 { c, tMs }
 * @param {object} spec 时钟 contract 段（ticksPerSec/mod/ppm）
 * @returns {{kind:'normal'|'wrap'|'reset', impliedWraps:number, expectedDeltaTicks:number, modularDelta:number}}
 */
export function classifyCounterJump(a, b, spec) {
  const mod = spec.mod ?? 256
  const dtSec = (b.tMs - a.tMs) / MS_PER_SECOND
  const midPpm = (spec.ppm[0] + spec.ppm[1]) / 2
  const expected = effectiveRateHz(spec.ticksPerSec, midPpm) * dtSec
  const modularDelta = (b.c - a.c + mod) % mod
  // 允许量化 + 偏移区间带来的偏差（给足 2 tick + 速率边界包络）。
  const bnd = rateBounds(spec)
  const minAdvance = bnd.minHz * dtSec - 2
  const maxAdvance = bnd.maxHz * dtSec + 2
  // 尝试 k 次回绕后的真实相位增量 modularDelta + k*mod。
  for (let k = 0; k <= Math.ceil(maxAdvance / mod) + 1; k += 1) {
    const delta = modularDelta + k * mod
    if (delta >= minAdvance && delta <= maxAdvance) {
      return { kind: k === 0 ? 'normal' : 'wrap', impliedWraps: k, expectedDeltaTicks: expected, modularDelta }
    }
  }
  // 没有任何回绕次数能让增量落在速率可行域 → 计数器被归零/重装/换纪元。
  return { kind: 'reset', impliedWraps: 0, expectedDeltaTicks: expected, modularDelta }
}

/**
 * 双路独立计数联合定区间：RTC（长时保持、粗量化）与主核定时器（精细、
 * 唤醒后重建起点）各自给出同一真实时刻的约束，取交集得到最可信区间。
 * 任一约束因纪元断档不可用（返回 null）时退化为另一路。
 */
export function combineIndependentRanges(ranges) {
  const valid = ranges.filter(Boolean)
  if (valid.length === 0) return null
  return intersectAll(valid) ?? unionBounds(valid)
}

/**
 * 为一段实测生成完整归属结论。
 *
 * @param {object} p
 * @param {[number,number]} p.conservativeRtc 校时前 RTC 保守区间
 * @param {Array<{range:[number,number], basis:string}>} p.refinedConstraints 校时后各路约束
 * @param {object} p.tolerance { maxUncertaintyMs, allowCoarseMs, acceptCoarse }
 * @returns {{atDelivery:object, afterCalibration:object}}
 */
export function attributeSegment({ conservativeRtc, refinedConstraints = [], tolerance }) {
  const atDeliveryRange = conservativeRtc
  const atDeliveryWidth = intervalWidth(atDeliveryRange)
  const atDeliveryGrade = gradeInterval(atDeliveryRange, tolerance)
  const refinedRange = combineIndependentRanges(refinedConstraints.map(c => c.range))
  const after = refinedRange
    ? {
        rangeMs: refinedRange.map(Math.round),
        uncertaintyMs: Math.round(intervalWidth(refinedRange) * 10) / 10,
        grade: gradeInterval(refinedRange, tolerance),
        basis: refinedConstraints.map(c => c.basis),
      }
    : null
  return {
    atDelivery: {
      rangeMs: atDeliveryRange.map(Math.round),
      uncertaintyMs: Math.round(atDeliveryWidth * 10) / 10,
      grade: atDeliveryGrade,
      basis: ['rtc-contract-ppm-bounds', 'integer-counter-quantization'],
    },
    afterCalibration: after,
  }
}

/** 生成一条可读的区间说明（报告/日志用）。 */
export function formatRange(rangeMs) {
  if (!rangeMs) return '—'
  return `[${(rangeMs[0] / 1000).toFixed(3)}s, ${(rangeMs[1] / 1000).toFixed(3)}s]`
}
