// 记录器办理服务的库入口：纯数学、台架客户端、复原引擎、服务与场景编排。
// CLI（bin/recorder.mjs）与测试均从这些模块组合；外部也可直接引用本桶文件。

export * from './clock.mjs'
export * from './reconstruct.mjs'
export { BoardClient, BoardProtocolError, spawnBoard, REPO_ROOT, DEFAULT_DATA_DIR } from './board-client.mjs'
export { RecorderService } from './service.mjs'
export { RecorderStore, FlashLog, RamShadow, REC, encodeFrame, decodeFrame } from './storage.mjs'
export { runScenario, writeReport, createRecordingBoard } from './scenario.mjs'
export { createRecorderServer } from './server.mjs'
export { createFakeBoard } from './fake-board.mjs'
