#!/usr/bin/env node
// 记录器办理服务命令行：
//   node bin/recorder.mjs run [options]    跑完默认班次场景并写 JSON 报告（默认）
//   node bin/recorder.mjs serve [options] 跑完场景后启动 TCP 办理服务（换行 JSON）
//
// 现场可输入：--rtc-ppm / --main-ppm 晶振偏移、--plan "17,21,25,29,31" 休眠计划、
// --loss-at 掉电来件时刻、--revision old|new 板卡版本、--data 数据目录。

import { runScenario, writeReport } from '../lib/scenario.mjs'
import { createRecorderServer } from '../lib/server.mjs'
import { REPO_ROOT } from '../lib/board-client.mjs'
import path from 'node:path'

function parseArgs(argv) {
  if (argv[0] === '--help' || argv[0] === '-h') return { command: 'run', help: true, dataDir: path.join(REPO_ROOT, 'data'), out: path.join(REPO_ROOT, 'reports', 'scenario-report.json'), port: 0 }
  const [command = 'run', ...rest] = argv
  const opts = { command, dataDir: path.join(REPO_ROOT, 'data'), out: path.join(REPO_ROOT, 'reports', 'scenario-report.json'), port: 0 }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    const needValue = () => {
      const value = rest[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`选项 ${arg} 缺少值`)
      i += 1
      return value
    }
    switch (arg) {
      case '--data': opts.dataDir = path.resolve(needValue()); break
      case '--out': opts.out = path.resolve(needValue()); break
      case '--port': opts.port = Number(needValue()); break
      case '--rtc-ppm': opts.rtcPpm = Number(needValue()); break
      case '--main-ppm': opts.mainPpm = Number(needValue()); break
      case '--revision': opts.revision = needValue(); break
      case '--loss-at': opts.lossAtSec = Number(needValue()); break
      case '--mutex-policy': opts.mutexPolicy = needValue(); break
      case '--plan': opts.plan = needValue().split(',').map(s => Number(s.trim())).filter(Number.isFinite); break
      case '--no-cycle': opts.physicalCycle = false; break
      case '--no-future-cal': opts.includeFutureCalibration = false; break
      case '--help': case '-h': opts.help = true; break
      default: throw new Error(`未知参数 ${arg}`)
    }
  }
  return opts
}

const HELP = `用法: node bin/recorder.mjs <run|serve> [选项]
  --data <dir>          板卡/契约/班次数据目录（默认 data/）
  --out <file>          run: JSON 报告输出路径（默认 reports/scenario-report.json）
  --port <n>            serve: TCP 端口（默认 0 动态端口）
  --rtc-ppm <n>         RTC 晶振偏移（contract 允许 [-800,900]，默认 -700）
  --main-ppm <n>        主核定时器偏移（contract 允许 [-15,20]，默认 0）
  --revision <new|old>  板卡版本：new 额外记录备份域状态（默认）；old 短断重置年内秒计数
  --loss-at <sec>       备用域掉电来件时刻（默认取 shift backup 事件 19s）
  --plan <a,b,c,...>    休眠计划唤醒秒表（默认读 initial.bin 保留 RAM 中的 [17,21,25,29,31]）
  --mutex-policy <p>    备用域单槽策略 capture-first（默认）| alignment-first
  --no-cycle            不执行真实 power-off/power-on 整板断电
  --no-future-cal       不追加未来窗校时演示
`

function printSummary(report) {
  const d = report.decisions
  const line = (k, v) => console.log(`  ${k}: ${v}`)
  console.log('\n=== 双电源域 RTC 跨休眠观察 —— 场景办理结果 ===')
  console.log(`数据目录: ${report.dataDir}`)
  console.log(`现场输入: rtcPpm=${report.inputs.rtcPpm} mainPpm=${report.inputs.mainPpm} revision=${report.inputs.revision} policy=${report.inputs.mutexPolicy}`)
  console.log(`台架: boot=${report.board.boot} 协议来件=${report.board.opsCount} 条 Flash 帧=${report.board.flashFrameCount} 磨损=${JSON.stringify(report.board.inspect.wear)}`)
  console.log('\n-- 关键判定 --')
  line('捕获 9 实际执行', d.capture9Executed ? `是（values=${JSON.stringify(d.capture9Values)}）` : '否')
  line('捕获 9 该时刻容差', d.capture9ToleranceAtCapture ? `${d.capture9ToleranceAtCapture.grade} width=${d.capture9ToleranceAtCapture.uncertaintyMs}ms range=${JSON.stringify(d.capture9ToleranceAtCapture.rangeMs)}` : '—')
  line('校时后容差', d.capture9ToleranceAfterCalibration ? `${d.capture9ToleranceAfterCalibration.grade} width=${d.capture9ToleranceAfterCalibration.uncertaintyMs}ms range=${JSON.stringify(d.capture9ToleranceAfterCalibration.rangeMs)}` : '—')
  line('W31 备用域仲裁', d.mutexW31 ? `选中 ${d.mutexW31.selected}，推迟 ${d.mutexW31.deferred}` : '—')
  line('晚读闹钟标志证明采样?', d.staleAlarmReadDoesNotProveSample === true ? '否（仅标志锁存，不证明采样执行）' : d.staleAlarmReadDoesNotProveSample === false ? '是（存在执行证据）' : '—')
  line('独立 GPIO 观测条数', d.gpioIndependentObservations)
  line('晚校时改变 first 历史?', d.firstWindowHistoryChangedByLateCalibration === true ? '是（v1 粗结论 → v2 分段归属）' : String(d.firstWindowHistoryChangedByLateCalibration))
  line('下一次可安排闹钟', d.nextAlarm ? `t=${d.nextAlarm.atSec}s → alarm tick=${d.nextAlarm.rtcTick}（编程=${d.nextAlarm.programmed}）` : '—')
  console.log('\n-- 校验项 --')
  for (const c of report.checks) console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`)
  console.log(`\n报告已写入: ${report.__out ?? ''}`)
  console.log(`全部校验: ${report.allChecksPass ? 'PASS' : 'FAIL'}\n`)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(HELP)
    return
  }
  if (opts.command !== 'run' && opts.command !== 'serve') throw new Error(`未知命令 ${opts.command}（支持 run|serve）`)

  const log = msg => process.stderr.write(`${msg}\n`)
  const { report, service, stop } = await runScenario({ ...opts, log })
  report.__out = opts.out

  if (opts.command === 'run') {
    const outPath = await writeReport(report, opts.out)
    report.__out = outPath
    printSummary(report)
    await stop()
    if (!report.allChecksPass) process.exitCode = 2
    return
  }

  // serve：报告已生成，启动 TCP 办理服务并保持。
  const recorder = await createRecorderServer({ service, report, port: opts.port, onShutdown: () => shutdown(0) })
  console.log(JSON.stringify({ role: 'recorder', port: recorder.port }))
  let shutting = false
  async function shutdown(code) {
    if (shutting) return
    shutting = true
    await recorder.close().catch(() => {})
    await stop().catch(() => {})
    process.exit(code)
  }
  process.on('SIGINT', () => shutdown(0))
  process.on('SIGTERM', () => shutdown(0))
}

main().catch(error => {
  console.error(`recorder failed: ${error.stack || error.message}`)
  process.exit(1)
})
