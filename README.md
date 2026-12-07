# 双电源域 RTC 的跨休眠观察 —— 模拟板唤醒、时间复原与实测窗口办理服务

储能研究室小型功耗记录器的本地合成台架与办理服务。板卡、各侧测量与存储图均为本地合成材料，
仅使用 Node.js 22.14.0 内置库（无外部依赖）。下层 `bench/board.mjs` 是《接口.md》规定的
TCP 回环模拟板（寄存器 / RAM / NOR Flash / 掉电复电 / 页磨损），本仓库在其上构建记录器
办理服务，完成唤醒编程、备用域掉电注入与标志读回、双路计数时间复原、实测窗口容差分级、
备用域单槽仲裁，以及晚到校时对历史结论的影响判定。

## 快速开始

```text
npm test                 # 全部 27 个测试（含真实拉起 bench 进程的端到端用例）
npm run board -- 7560    # 单独启动模拟板（端口 7560）
npm run scenario         # 跑默认班次场景，打印中文判定摘要并写 reports/scenario-report.json
npm run serve            # 跑完场景后启动记录器 TCP 办理服务（换行 JSON，动态端口）
```

现场输入示例（不同晶振偏移 / 休眠计划 / 掉电来件 / 板卡版本）：

```bash
node bin/recorder.mjs run \
  --rtc-ppm 900 --main-ppm 20 \
  --revision old \
  --loss-at 20 \
  --plan 16,20,24,28,32 \
  --out /tmp/variant.json
node bin/recorder.mjs run --rtc-ppm -800 --revision new --no-cycle
node bin/recorder.mjs serve --port 8765
```

`--data <目录>` 可换用“同目录结构下的另一套合成板数据”（需含 `board.json`、
`contract.json`、`shift.json`、`initial.bin`）。端口 `0` 表示动态分配，启动就绪行回传
`{"role":"recorder","port":<n>}`（`serve`）或板卡的 `{"port":<n>}`（`board`）。

## 默认班次场景讲了什么

`data/shift.json` 是一个班次的独立现场时间线（`at` 为独立现场秒，`fields` 为器件读数，
文件本身不被台架自动回放，由 `lib/scenario.mjs` 按设备类型编排真实协议来件）：

| 现场时刻 | 来件 | 服务动作与结论 |
| --- | --- | --- |
| 5s | `sync` R=250/M=61/E=2 | 新板进程初值与同步读数一致（基线读回） |
| 9s | 请求 `first` 窗口 [13,29] | 开立观察窗口；原观察约定当班给**可证粗范围**、稍后给精确时间 |
| 12s | `sleep` R=34/M=120 | 主核入睡，主定时器停摆；RTC 以 8 tick/s 维持；休眠计划 `[17,21,25,29,31]` 存于保留 RAM 偏移 4–8 |
| 19s | `backup` state=0 | `inject backup 0` + 保留 RAM 标记 + **真实 power-off/power-on**（boot→2，前 16B RAM 与 Flash 留存，寄存器复位）；新板把事件写入 Flash，旧板按“年内秒计数归零”处理 |
| 25s | `gpio` flag=1 R=3 | GPIO **早于闹钟**唤醒：`inject gpio 1` 后 `reg-read gpio` 读到 1、再读为 0（clear-on-read）；建立**独立 GPIO 观测**，不受备用域仲裁影响 |
| 29s | 计划槽到点（编排内部步） | 睡眠间闹钟到点，`inject alarm 1` 锁存标志，暂不读 |
| 31s | `wake` R=50/M=0/E=3 | 实际主恢复唤醒记录 W31；主核定时器从 0 重建；`first` 当班交付粗结论 v1 |
| 32/33s | 请求 `next-ref`（对齐，tol 80ms）、`next-capture`（新传感器 idCode=9，acceptCoarse） | W31 窗口备用域**单槽仲裁**：默认 `capture-first` → 立即按保守时界执行捕获 9；对齐推迟到后续窗口 |
| 38s | `alarm` flag=1 scheduled=49 | **晚读** 29 槽闹钟标志：读到 1→清零，但只证明标志锁存、**不证明采样执行**（无关联捕获）；随后真实 `reg-write alarm 133` 编程 49s 闹钟（参考坐标系 R=8τ−259，−700ppm 下 49s↔tick 133） |
| 45s | `reference` R=101 time=[44.8,45.1] | 被推迟的跨时钟对齐在后续窗口完成；用独立参考锚点重建映射，校时以 v2 修订 `first` 历史与捕获 9 归属，台账逐项给出 `changesHistory` |
| 51s | 请求 `query capture=9` | 返回实际采样、该时刻容差与校时后容差、下一次闹钟 |
| 52s | `sample` id=9 R=157 values=[4,8,5] | 另一仪器对合成负载段的观察与捕获 9 按 id/值对账一致 |
| 53s | （编排追加）面向 60s 未来窗的校时 | 效果登记为 `changesHistory:false`，只对未来窗生效 |

默认输入 `rtcPpm=-700`（在 `contract.rtc.ppm=[-800,900]` 内）使材料读数链自洽：
参考锚点 R=101@≈44.9s 与样点 R=157@52s 精确吻合，GPIO→W31 的 R=3@25→R=50@31
也与 7.9944 tick/s 一致。该偏移是**现场可输入参数**，测试覆盖 ±边界与旧板变体。

### 关键结果（默认运行，`reports/scenario-report.json`）

- 捕获 9 真实执行：合成负载段关键值 `[4,8,5]`，样帧写入 Flash 偏移 16（8B 紧凑帧；
  五帧依次位于偏移 0/8/16/24/32：backup/gpio/sample/plan/cal）。
- **该时刻容差（校时前保守）**：RTC 契约 ppm 全边界 + 整数量化 → 区间
  `[32748,33002]ms`，宽 **253.2ms → grade=coarse**（80 < w ≤ 350，`acceptCoarse` 保留）。
- **校时后容差**：标定 RTC 速率 + 主核 64Hz 细计数（W31 M=0 起点）联合求交 →
  `[32984,33001]ms`，宽 **17ms → grade=precise**（≤80ms 严格容差）。
- 晚校时对 `window:first` 与 `capture:9` 均 `changesHistory=true`；追加的未来校时为
  `changesHistory=false`。
- 下一次可安排闹钟：**t=49s → alarm tick=133，已真实写入并回读计划到 RAM**。
- 22 项内置校验全部 PASS；协议来件约 72 条；Flash 5 帧，页磨损 `[[0,2],[1,2],[2,1]]`，
  掉电复电 `boot=2` 且保留 RAM 计划表/备份标记与 Flash 记录均读回成功。

## 代码结构

```text
bench/board.mjs            既有模拟板 TCP 服务器（未改动；《接口.md》协议）
data/board.json            寄存器/内存/页/扇区/保留 RAM 布局
data/contract.json         双时钟速率·模·ppm 区间、容差 80/350ms、参考读窗、掉电窗
data/shift.json            班次事件与四笔请求（独立现场时间）
data/initial.bin           64B RAM + 64B Flash 镜像；RAM[0..15] 为影子/计划表/备份标志
lib/clock.mjs              时钟域速率/漂移/模回绕、区间数学、容差分级、SimClock、合成负载波形
lib/reconstruct.mjs        回绕/归零/正常跳变判别、保守/标定区间、双路独立计数联合定界
lib/storage.mjs            8B NOR 追加帧日志（校验和）、保留 RAM 影子/计划读写
lib/board-client.mjs       板卡 TCP 客户端 + 拉起 bench/board.mjs 进程
lib/service.mjs            RecorderService：受理/唤醒记录/单槽仲裁/捕获/校时台账/查询
lib/scenario.mjs           时间线编排、审计包装、22 项校验、报告装配
lib/server.mjs             记录器 TCP 办理服务（ping/status/report/query/submit/calibrate）
lib/fake-board.mjs         服务级测试用内存板替身
lib/index.mjs              库桶导出
bin/recorder.mjs           CLI：run（批处理场景）/ serve（TCP 服务）
test/clock.test.mjs        时钟与区间数学（8）
test/reconstruct.test.mjs  跳变分类与双路定界（9）
test/service.test.mjs      仲裁策略/完整链/校时台账（5）
test/scenario.e2e.test.mjs 真实台架场景 + CLI 子进程 + TCP 服务（3）
test/board.test.mjs        既有台架协议测试（2）
reports/scenario-report.json  最近一次默认场景的完整结构化报告（运行产物）
```

## 记录器 TCP 办理服务协议（`npm run serve`）

换行分隔 UTF-8 JSON，每条请求带整数 `id` 与 `op`，应答带原 `id`、`ok`，错误附 `error`：

| op | 参数 | 说明 |
| --- | --- | --- |
| `ping` | — | 连通性 |
| `status` | — | 当前输入与 `decisions()` 关键判定 |
| `report` | — | 完整场景报告（含审计轨迹/校验/台账） |
| `query` | `capture`（idCode） | 返回捕获的采样、该时刻与校时后容差、下一次闹钟 |
| `submit` | `request`（shift 形态） | 登记一笔来件（按字段推断 window/align/capture/query） |
| `calibrate` | `rtc`、`timeRangeSec:[lo,hi]`、`atSec` | 应用一次独立参考校时并产出历史影响台账 |
| `future-calibrate` | `atSec`、`targetWindowSec` | 登记只对未来窗生效的校时 |
| `shutdown` | — | 关闭服务 |

示例：

```bash
node bin/recorder.mjs serve --port 8765 &
printf '%s\n' '{"id":1,"op":"query","capture":9}' | nc 127.0.0.1 8765
```

## 时间复原方法学（要点）

1. **证据分级**：实际唤醒记录（来源 gpio/alarm、标志读回值、计数快照）高于单纯标志锁存；
   clear-on-read 标志晚读只产生 `alarmFlagRead` 记录，`provesSampleExecution=false`。
2. **时钟纪元 segmentation**：`classifyCounterJump` 用速率边界（含 ppm 区间）+ 量化，
   尝试 `modularDelta + k·mod` 是否落在可行相位增量内：命中 k=0 为 normal、k>0 为 wrap
   （解析回绕数），无可行 k 为 reset（备用域归零/纪元重建）。备份域保存由 Flash 事件帧 +
   保留 RAM 影子 + 复电读回佐证；计划修改由 `alarm` 比较目标与 RAM 计划帧留痕。
3. **区间而非点时间**：整数读数 `c` 对应连续相位 `[c,c+1)`，结合实际速率把相位差换算为
   毫秒区间；校时前用契约 ppm 全边界取最宽包络（保守时界），校时后用标定偏移与主核细计数
   求交。宽度即不确定度，按 `maxUncertaintyMs=80` / `allowCoarseMs=350` 分
   `precise / coarse / rejected`。
4. **校时版本化**：每个已交付窗口/捕获保存 v1 结论；校时生成 mapVersion 与 v2，
   逐目标深比较得出 `changesHistory` 与中文变更摘要；没有已交付目标被触及的校时登记为
   future-only。校时只重新归属**已存在**的证据，绝不生成新采样。
5. **备用域单槽**：同一唤醒窗口内对齐与高时效观察互斥；策略可配，默认
   `capture-first`（先保真实信号），被推迟的对齐只在后续窗口执行；`alignment-first`
   变体下被推迟的捕获不会被随后的校时复造（有测试锁定）。

## 测试与复现

```text
npm test
# 或单独运行：
node --test test/clock.test.mjs test/reconstruct.test.mjs test/service.test.mjs
node --test test/scenario.e2e.test.mjs
```

端到端测试会为每个用例在随机端口拉起独立的 `bench/board.mjs` 进程（使用默认 `data/`），
测试结束自动停止；CLI 用例在临时目录写报告；TCP 用例通过回环套接字验证办理协议。
所有运行均无网络外部依赖、无真实等待（时间推进全部是虚拟毫秒与本地协议往返）。
