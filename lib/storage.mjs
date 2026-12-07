// 合成存储：在台架的 NOR Flash（64B，页 16B，扇区 32B，只能 1->0）上
// 追加 8 字节紧凑记录帧，并在保留 RAM（前 retainRamBytes=16B 不掉电）中
// 维护计划/备份域影子。所有读写都走《接口.md》的 read/write/erase 来件。

export const REC = {
  REQUEST: 1,
  PLAN: 2,
  BACKUP: 3,
  GPIO: 4,
  WAKE: 5,
  SAMPLE: 6,
  CAL: 7,
}

export const FRAME_MAGIC = 0xa5
export const FRAME_LEN = 8
const RAM_PLAN_MAGIC = 0x50
const RAM_PLAN_OFFSET = 16

function xorChecksum(bytes) {
  let x = 0
  for (let i = 0; i < FRAME_LEN - 1; i += 1) x ^= bytes[i]
  return x & 0xff
}

/** 编码一条 8 字节帧：[magic,type,atSec,code,p0,p1,p2,xor]。 */
export function encodeFrame({ type, atSec = 0, code = 0, p = [0, 0, 0] }) {
  const frame = new Array(FRAME_LEN).fill(0)
  frame[0] = FRAME_MAGIC
  frame[1] = type & 0xff
  frame[2] = Math.round(atSec) & 0xff
  frame[3] = Math.round(code) & 0xff
  for (let i = 0; i < 3; i += 1) frame[4 + i] = (p[i] ?? 0) & 0xff
  frame[7] = xorChecksum(frame)
  return frame
}

/** 解码；magic/校验/类型不合法返回 null。 */
export function decodeFrame(bytes, offset = 0) {
  if (offset + FRAME_LEN > bytes.length) return null
  const f = bytes.subarray ? bytes.subarray(offset, offset + FRAME_LEN) : Buffer.from(bytes.slice(offset, offset + FRAME_LEN))
  if (f[0] !== FRAME_MAGIC) return null
  if (xorChecksum(f) !== f[7]) return null
  if (!Object.values(REC).includes(f[1])) return null
  return {
    type: f[1],
    atSec: f[2],
    code: f[3],
    p: [f[4], f[5], f[6]],
    checksumOk: true,
    raw: [...f],
  }
}

/**
 * Flash 追加日志。帧长 8B，每页可放两帧；若下一帧会跨页则跳到下一页首
 * （页内剩余字节保持 FF，不写）。只向 erased(FF) 区域追加，满足 NOR 1->0。
 */
export class FlashLog {
  /**
   * @param {import('./board-client.mjs').BoardClient} client
   * @param {object} spec board.json（page/flash）
   */
  constructor(client, spec) {
    this.client = client
    this.size = spec.flash
    this.page = spec.page ?? 16
    this.offset = 0
    /** @type {{offset:number,frame:number[],record:object}[]} */
    this.written = []
  }

  /** 从 Flash 当前内容扫描出全部有效帧（并把追加指针放到末尾）。 */
  async scan() {
    const reply = await this.client.readArea('flash', 0, this.size)
    const bytes = Buffer.from(reply.bytes)
    const frames = []
    let highestEnd = 0
    for (let o = 0; o + FRAME_LEN <= bytes.length; o += 1) {
      const decoded = decodeFrame(bytes, o)
      if (decoded) {
        frames.push({ offset: o, ...decoded })
        highestEnd = Math.max(highestEnd, o + FRAME_LEN)
      }
    }
    // 追加位置：最后一帧之后；若落在页中间也允许（同页第二帧），
    // 但为简单与稳妥，指针取最高有效帧末尾（编排器只追加一次运行）。
    this.offset = highestEnd
    this.scanned = frames
    return frames
  }

  /** 追加一帧记录。 */
  async append(type, rec) {
    const frame = encodeFrame({ type, ...rec })
    let offset = this.offset
    if (offset + FRAME_LEN > this.size) throw new Error('flash-log-full')
    // 不跨页：若本帧跨越页边界，对齐到下一页首。
    const pageOfStart = Math.floor(offset / this.page)
    const pageOfEnd = Math.floor((offset + FRAME_LEN - 1) / this.page)
    if (pageOfStart !== pageOfEnd) offset = (pageOfStart + 1) * this.page
    if (offset + FRAME_LEN > this.size) throw new Error('flash-log-page-align-full')
    const reply = await this.client.writeArea('flash', offset, frame)
    if (!reply.ok) throw new Error(reply.error || 'flash-write-failed')
    this.offset = offset + FRAME_LEN
    const saved = { offset, frame, type, rec }
    this.written.push(saved)
    return saved
  }

  async wear() {
    const info = await this.client.inspect()
    return info.wear
  }
}

/** 保留 RAM 影子与计划读写（RAM 无 NOR 限制；前 retainRamBytes 字节断电保留）。 */
export class RamShadow {
  constructor(client, spec) {
    this.client = client
    this.retainBytes = spec.retainRamBytes ?? 16
  }

  /** 读取初始镜像中的 16B 影子/计划表：[ver, rtc, main, epoch, s0..s4, a, b, backup, x,y,z]。 */
  async readShadow() {
    const reply = await this.client.readArea('ram', 0, this.retainBytes)
    const b = reply.bytes
    return {
      raw: [...b],
      version: b[0],
      rtcShadow: b[1],
      mainShadow: b[2],
      epochShadow: b[3],
      planSlots: [b[4], b[5], b[6], b[7], b[8]],
      byte9: b[9],
      planMarker: b[10],
      byte11: b[11],
      backupState: b[12],
      tail: [b[13], b[14], b[15]],
    }
  }

  /** 在保留区记录备用域状态（掉电来件时写入，power-off/on 后仍在）。 */
  async writeBackupState(state) {
    const reply = await this.client.writeArea('ram', 12, [state & 0xff])
    return reply
  }

  /** 在保留区之后的普通 RAM 写“下一次闹钟计划”标记（t=38 之后无再断电）。 */
  async writeNextPlan({ atSec, rtcTick }) {
    const bytes = [RAM_PLAN_MAGIC, Math.round(atSec) & 0xff, rtcTick & 0xff, 0, 0, 0, 0, 0]
    return this.client.writeArea('ram', RAM_PLAN_OFFSET, bytes)
  }

  async readNextPlan() {
    const reply = await this.client.readArea('ram', RAM_PLAN_OFFSET, 8)
    const b = reply.bytes
    if (b[0] !== RAM_PLAN_MAGIC) return null
    return { atSec: b[1], rtcTick: b[2] }
  }
}

/** 组合存储门面。 */
export class RecorderStore {
  constructor(client, boardSpec) {
    this.client = client
    this.spec = boardSpec
    this.flash = new FlashLog(client, boardSpec)
    this.ram = new RamShadow(client, boardSpec)
  }

  async init() {
    await this.flash.scan()
    this.shadow = await this.ram.readShadow()
    return this
  }

  append(type, rec) {
    return this.flash.append(type, rec)
  }

  writeBackupState(state) {
    return this.ram.writeBackupState(state)
  }

  writeNextPlan(plan) {
    return this.ram.writeNextPlan(plan)
  }

  async readFlashFrames() {
    return this.flash.scan()
  }

  async inspect() {
    return this.client.inspect()
  }
}
