// 实测窗口办理服务的 TCP 回环入口（与模拟板同款换行分隔 JSON 来件）。
// 启动时可先跑完一个场景得到当班状态，之后对外提供 query/report/submit/
// calibrate 等办理操作；也可直接挂在已运行的 RecorderService 上。

import { createServer } from 'node:net'
import { createInterface } from 'node:readline'

export function createRecorderServer({ service, report = null, port = 0, host = '127.0.0.1', onShutdown = null } = {}) {
  if (!service) throw new Error('service required')
  const server = createServer(socket => {
    const lines = createInterface({ input: socket, crlfDelay: Infinity })
    socket.on('error', () => socket.destroy())
    lines.on('line', async line => {
      if (line.length > 256 * 1024) {
        socket.destroy()
        return
      }
      let id = null
      let reply
      try {
        const req = JSON.parse(line)
        id = req.id
        if (!Number.isSafeInteger(id)) throw new Error('invalid-id')
        reply = await handle(req)
        socket.write(JSON.stringify({ id, ok: true, ...reply }) + '\n')
      } catch (error) {
        socket.write(JSON.stringify({ id, ok: false, error: error.message }) + '\n')
      }
    })
  })

  async function handle(req) {
    switch (req.op) {
      case 'ping':
        return { pong: true, mapVersion: service.mapVersion }
      case 'status':
        return { inputs: service.inputs, decisions: service.decisions() }
      case 'report':
        return { report: report ?? service.exportState() }
      case 'query': {
        const result = service.queryCapture(req.capture)
        if (!result) throw new Error(`capture-${req.capture}-not-found`)
        return { capture: result }
      }
      case 'submit': {
        if (!req.request || typeof req.request !== 'object') throw new Error('request-required')
        const record = service.submitRequest(req.request)
        return { accepted: true, request: { id: record.id, kind: record.kind, status: record.status } }
      }
      case 'calibrate': {
        const cal = await service.applyReferenceCalibration({
          requestId: req.requestId ?? 'api-cal',
          atSec: req.atSec ?? 0,
          rtc: req.rtc,
          timeRangeSec: req.timeRangeSec,
          readMs: req.readMs,
        })
        return { calibration: cal }
      }
      case 'future-calibrate': {
        const cal = service.registerFutureCalibration({
          requestId: req.requestId ?? 'api-future-cal',
          atSec: req.atSec ?? 0,
          targetWindowSec: req.targetWindowSec,
        })
        return { calibration: cal }
      }
      case 'shutdown':
        setImmediate(() => {
          server.close()
          onShutdown?.()
        })
        return { shuttingDown: true }
      default:
        throw new Error('invalid-op')
    }
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      resolve({
        server,
        port: address.port,
        close: () =>
          new Promise(resolveClose => {
            server.close(() => resolveClose())
          }),
      })
    })
  })
}
