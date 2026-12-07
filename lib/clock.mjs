// 双电源域记录器 —— 时钟域与真实时间区间数学。
//
// 板上有两路相互独立的计数：
//   * RTC 低速域：名义 8 tick/s，模 256 回绕，跨主处理器睡眠保持，
//     晶振偏移允许在 contract.rtc.ppm 给出的区间内（现场输入具体值）。
//   * 主核定时器：名义 64 tick/s，模 256，速率准但起点在每次唤醒/复位后重建，
//     睡眠期间停摆，唤醒后从 0 重新计数，量化粒度远细于 RTC。
//
// 所有区间计算都返回毫秒半轴 [loMs, hiMs]，表示“该读数对应的真实时刻落在
// 此区间内”的保守约束。区间宽度即该证据能给出的时间不确定度。

export const MS_PER_SECOND = 1000

/** 由名义速率与 ppm 偏移求实际速率（tick/s）。 */
export function effectiveRateHz(ticksPerSec, ppm = 0) {
  return ticksPerSec * (1 + ppm / 1_000_000)
}

/**
 * 两个同一时钟纪元内的整数计数读数之间，目标读数时刻的保守时间区间。
 *
 * 整数计数器读到 c 时，连续相位满足 phi ∈ [c, c + quantizationTicks)
 * （floor 计数时 quantizationTicks = 1）。设锚点读数 c0 对应已知（或带区间的）
 * 现场时刻 t0，则目标读数 c1 的经过时间由相位差区间除以实际速率得到。
 *
 * @param {object} p
 * @param {number} p.c0 锚点计数器读数
 * @param {number} [p.t0Ms] 锚点的现场时刻（毫秒，点值）
 * @param {[number,number]} [p.t0RangeMs] 锚点自身的真实时间区间（如独立参考给出的区间）
 * @param {number} p.c1 目标计数器读数
 * @param {number} p.ticksPerMs 该时钟实际速率（tick/ms）
 * @param {number} [p.quantizationTicks=1] 读数量化宽度（tick）
 * @param {number} [p.mod=256] 计数器模宽
 * @param {number} [p.wraps=0] 目标相对锚点跨越的模回绕次数（已解析）
 * @returns {[number,number]} 目标时刻的保守区间 [lo, hi]（毫秒）
 */
export function intervalBetweenReadings({
  c0,
  t0Ms = 0,
  t0RangeMs = null,
  c1,
  ticksPerMs,
  quantizationTicks = 1,
  mod = 256,
  wraps = 0,
}) {
  const q = quantizationTicks
  const wrapTicks = wraps * mod // 已解析的回绕相位增量
  // 相位差（连续、未取模）的保守上下界。
  const dMin = c1 + wrapTicks - c0 - q
  const dMax = c1 + wrapTicks - c0 + q
  const dtMinMs = dMin / ticksPerMs
  const dtMaxMs = dMax / ticksPerMs
  const baseLo = t0RangeMs ? t0RangeMs[0] : t0Ms
  const baseHi = t0RangeMs ? t0RangeMs[1] : t0Ms
  const lo = baseLo + Math.min(dtMinMs, dtMaxMs)
  const hi = baseHi + Math.max(dtMinMs, dtMaxMs)
  return [Math.min(lo, hi), Math.max(lo, hi)]
}

/** 区间宽度（毫秒），作为不确定度。 */
export function intervalWidth(rangeMs) {
  return Math.max(0, rangeMs[1] - rangeMs[0])
}

/** 区间中点。 */
export function intervalMidpoint(rangeMs) {
  return (rangeMs[0] + rangeMs[1]) / 2
}

/** 两个区间是否相交（端点相接算相交）。 */
export function intervalsOverlap(a, b) {
  return a[0] <= b[1] && b[0] <= a[1]
}

/** 求交集；不相交返回 null。 */
export function intersectRanges(a, b) {
  const lo = Math.max(a[0], b[0])
  const hi = Math.min(a[1], b[1])
  return lo <= hi ? [lo, hi] : null
}

/** 多个约束区间求交；任一不相交返回 null。 */
export function intersectAll(ranges) {
  let out = ranges[0]
  for (const r of ranges.slice(1)) {
    out = intersectRanges(out, r)
    if (!out) return null
  }
  return out
}

/** 区间并集的最小外包（用于归零/回绕歧义下的保守解释）。 */
export function unionBounds(ranges) {
  return [Math.min(...ranges.map(r => r[0])), Math.max(...ranges.map(r => r[1]))]
}

/**
 * 按接收方容差给样段时间质量分级。
 * @returns {'precise'|'coarse'|'rejected'}
 *   precise：宽度 <= maxUncertaintyMs（严格容差）
 *   coarse ：宽度 <= allowCoarseMs 且请求接受粗时间
 *   rejected：超出粗时间上限，不能作为可解释样段保留
 */
export function gradeInterval(rangeMs, { maxUncertaintyMs = 80, allowCoarseMs = 350, acceptCoarse = true } = {}) {
  const width = intervalWidth(rangeMs)
  if (width <= maxUncertaintyMs) return 'precise'
  if (width <= allowCoarseMs && acceptCoarse) return 'coarse'
  return 'rejected'
}

/**
 * 可演进的合成时钟：按给定速率/偏移推进连续相位并产出模计数读数。
 * 场景编排器用它在真实台架寄存器里呈现“硬件计数”，并计算闹钟目标 tick。
 */
export class SimClock {
  /**
   * @param {object} spec
   * @param {number} spec.ticksPerSec 名义速率
   * @param {number} [spec.mod=256] 计数模
   * @param {number} [spec.ppm=0] 实际晶振偏移
   * @param {number} [spec.initial=0] 起始连续相位（tick）
   * @param {number} [spec.startMs=0] 起始虚拟时刻（ms）
   */
  constructor({ ticksPerSec, mod = 256, ppm = 0, initial = 0, startMs = 0 }) {
    this.ticksPerSec = ticksPerSec
    this.mod = mod
    this.ppm = ppm
    this.rateHz = effectiveRateHz(ticksPerSec, ppm)
    this.ticksPerMs = this.rateHz / MS_PER_SECOND
    this.phase = initial
    this.tMs = startMs
    /** @type {{atMs:number,value:number,reason:string}[]} */
    this.resets = []
  }

  /** 推进 deltaMs 毫秒，返回当前模读数。 */
  advance(deltaMs) {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) throw new Error('bad-advance')
    this.tMs += deltaMs
    this.phase += this.ticksPerMs * deltaMs
    return this.read()
  }

  /** 直接走到某虚拟时刻（只能前进）。 */
  seek(ms) {
    return this.advance(ms - this.tMs)
  }

  /** 当前寄存器读数（floor 后取模）。 */
  read() {
    const f = Math.floor(this.phase)
    return ((f % this.mod) + this.mod) % this.mod
  }

  /** 当前未取模连续相位。 */
  continuousPhase() {
    return this.phase
  }

  /** 在当前时刻把计数器重置/重新装载为 value（时钟归零或纪元重建）。 */
  reset(value = 0, reason = 'manual-reset') {
    this.phase = value
    this.resets.push({ atMs: this.tMs, value, reason })
    return this.read()
  }

  /** 求某字段时刻（ms）对应的预期模读数（不改变当前状态）。 */
  readingAt(ms) {
    const phase = this.phase + this.ticksPerMs * (ms - this.tMs)
    const f = Math.floor(phase)
    return ((f % this.mod) + this.mod) % this.mod
  }

  /** 求字段时刻 ms 对应的、用于闹钟比较的模 tick 目标。 */
  alarmTickAt(ms) {
    return this.readingAt(ms)
  }
}

/** 确定性伪随机（合成负载波形用，保证同一 id 每次复现）。 */
function mulberry32(seed) {
  let a = seed >>> 0
  return function next() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 合成负载电流段：一段供另一个仪器观察的确定性电流波形。
 * 关键三个采样通道的代表值固定为 [4, 8, 5]（与班次记录 sample id=9 一致），
 * 其余点由 id 派生的确定性剖面生成（空闲底噪 + 负载脉冲）。
 *
 * @returns {{id:number, durationMs:number, periodMs:number, values:number[], points:{tMs:number,currentMa:number}[]}}
 */
export function synthesizeLoadSegment(id = 9, { durationMs = 350, pointCount = 12 } = {}) {
  const values = [4, 8, 5]
  const rand = mulberry32(id * 7919 + 17)
  const periodMs = durationMs / pointCount
  const points = []
  for (let i = 0; i < pointCount; i += 1) {
    const tMs = Math.round(i * periodMs)
    // 基线 2~4 mA，在中段出现 8 mA 级脉冲，回落 5 mA
    const pulse = i >= 3 && i <= 6 ? 4 : 0
    const tail = i === 7 ? 1 : 0
    const noise = Math.round(rand() * 2)
    const currentMa = Math.max(1, 2 + pulse + tail + (noise % 2))
    points.push({ tMs, currentMa })
  }
  return { id, durationMs, periodMs, values, points }
}
