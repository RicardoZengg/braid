# 05 · 多工作区刷新、状态同步与详情连续性

## 核心场景

工作台当前展示 13 行任务，用户正阅读项目 B 的某一轮对话，草稿尚未发送。项目 A 刷新或任务终态发生变化时，B 的列表、选中轮次、Tab、滚动、焦点和草稿应保持。若 B 的当前任务确实被删除，侧栏、详情和操作区应一起切换或清空。

依赖[阶段 01](01-session-monitoring.md)的身份与终态判定、[阶段 02](02-session-deletion.md)的删除回执与防乱序规则。先实现正确的快照与失效，再验证减少请求和传输量的效果。

## 05-A · 工作区快照

1. 在 [workbench-workspaces.js](../../src/ui/parts/workbench-workspaces.js) 的 `fetchTrajectoryBoards`、`loadBoard` 和 [workbench.js](../../src/ui/parts/workbench.js) 的 `refreshBoard` 追踪首批、局部和完整响应。每个工作区保存最近成功快照、请求代次、当前视图与读取状态。快照按工作区和任务 ID 更新，轮次与父会话归属另行保留。
2. 首批优先当前项目、运行中、待处理和当前选中任务。历史按需加载。局部响应只更新声明覆盖的范围，未加载的工作区、分页外的任务和暂时失败的项目保留旧快照。只有经确认的删除或相同范围的完整结果能证明某项消失。
3. 列表使用稳定键更新节点。每次刷新以前一份完整快照比较状态，运行转完成只通知一次。新请求先返回、旧请求迟到时按视图和代次丢弃后者。关闭视图、改筛选、跨项目切换后旧结果不得抢回焦点。
4. 按工作区、父会话、任务和轮次恢复阅读位置。只在用户仍停留于底部时跟随追加内容。所选任务被删除时优先保留仍存在的选中轮次或定位相邻可见项。最后一项消失后，清空 Inspector、命令、续问和待执行动作，取消旧详情订阅。

## 05-B · 条件请求和实时状态

[Sidecar 路由](../../src/sidecar/routes.mjs) 已能对成品响应的 `etag` 返回 304。优化目标是在版本可靠且未变化时跳过完整列表构造，并让[客户端](../../src/sidecar/sidecar-bridge.js)复用同一视图的有效响应。保留原访问控制和 `Cache-Control: no-store`，不依赖浏览器自动缓存任务正文。

| 情况                                     | 客户端与服务端约定                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 首次读取                                 | 先核验工作区、会话和访问范围。返回完整响应及版本，客户端配对保存快照和 ETag。                                       |
| 视图未变                                 | 当前视图有快照才发送 `If-None-Match`。服务端确认版本有效后提前 304。客户端复用原快照，不把空响应解释成空列表。      |
| 单任务、配置、归档、审批、投递或删除变化 | 使相关工作区与视图失效。按现有增量能力更新，无法确定完整性时回读。不要只监测 `state.json`，还要覆盖进度和终态文件。 |
| worker 消失但文件没有变化                | 对运行中条目执行有界的身份复查，复查到期不能仅用旧 ETag 返回 304。新结论触发正确的状态更新。                        |
| SSE 断开、驱逐、重连或事件缺口           | 降级到已有可见视图轮询，重连后补查。版本不可靠时发一次无条件全量请求，合并短时间重复事件。                          |
| 304 对应快照已被释放                     | 清除该视图的条件头并补读一次，禁止 304 无限循环。                                                                   |
| 跨项目、换宿主会话、筛选或切换历史范围   | 版本键隔离工作区、访问范围、宿主会话与视图参数。不同视图不能复用正文。缓存有界，退出后释放。                        |

核对 [SSE 监听](../../src/sidecar/sse-watch.mjs)、[桥接契约](../../src/ui/parts/ui-bridge-contract.js)、[DSH](../../dsh/index.mjs) 与 [Codex](../../src/mcp/codex-view.mjs)。不支持 HTTP 条件请求的适配器沿用原读取方式，遵守相同的状态和隔离规则。隐藏或折叠的视图不新增轮询。恢复可见后只做必要补查。

## 05-C · 详情与可访问性

在 [inspector.js](../../src/ui/parts/inspector.js)、[inspector-conversation.js](../../src/ui/parts/inspector-conversation.js) 和 [inspector-render.js](../../src/ui/parts/inspector-render.js) 统一五种读取状态。

| 读取状态 | 显示和操作                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------- |
| 加载中   | 首次显示占位，已有内容刷新时保留阅读位置。                                                         |
| 成功     | 运行中突出最近有效进展、活动和耗时。完成时优先结果与交付物。失败或待处理时显示阶段 06 的恢复入口。 |
| 空       | 明确无内容、尚无事件或已删除，清除不适用的命令。                                                   |
| 失败     | 显示脱敏原因和针对当前任务的重试，失败的请求不覆盖其他轮次。                                       |
| 过期     | 显示最近成功时间和刷新入口。过期数据不得直接授权取消、删除或纠偏。                                 |

合并重复的复制和移交入口。Fork、导出、复制命令进入更多菜单。续问区固定在底部，正文不被遮挡。建议正文约 15 px、状态 11 至 12 px、次要操作 12 至 13 px。普通文字对比度至少 4.5:1。

[详情弹窗](../../src/ui/parts/inspector-modal.js)应有可访问名称、`aria-modal`、初始焦点、Tab 循环和关闭后焦点恢复。原触发项已删除时回退到下一可用控件。侧栏折叠后隐藏控件不可聚焦，抽屉打开时约束背景焦点。分隔条支持方向键调宽、边界限制及当前宽度播报。

## 验收与证据

- [x] W01 构造 A、B 两个项目共 13 行，让 A 先返回、B 晚返回，再令旧请求最后到达。全程记录可见行、选中轮次、焦点、Tab、草稿和滚动位置。
- [x] W02 复用 M01、M06、M07。即使无文件事件或 SSE 暂停，状态复查也能发现旧 worker 消失。不同入口展示同一任务的真实终态与回执。
- [x] W03 复用[阶段 02](02-session-deletion.md) 的 D01、D02、D05。挂起后台核对，确认回执后的首帧移除（T3）不等待核对完成（T4）。删除最后一行后详情为空，旧请求和缓存命中都不能恢复已删任务。归档、配置变化、跨工作区与重连可正确回补。
- [x] W04 记录完整列表构造次数、文件访问次数、传输字节数和可见更新延迟。有效 304 路径跳过完整构造。首次加载、单项变更、版本不确定和缓存缺失各有回归。
- [x] W05 慢响应、错误重试、详情切换、追加事件、弹窗开关、折叠及键盘调宽均有浏览器操作记录。销毁后无悬挂定时器、订阅和全局监听。

```bash
npm run sync:ui
npm test -- hosts/workbench-multi-workspace-batch.test.mjs
npm test -- hosts/board-cache-and-incremental.test.mjs
npm test -- hosts/sidecar-sse.test.mjs
npm test -- hosts/inspector-incremental-merge.test.mjs
npm test -- hosts/p2-14-a11y-responsive.test.mjs
```

## 实施与验证记录

2026-12-26，Windows 11 10.0.26300、Ryzen 7 7840H、31.2 GiB、Node v26.15.0、Chrome Headless 159。使用 `eba48f5` 上的工作区生成包、临时目录和模拟任务。下列计时为单次观测，不是性能承诺。

### W01、W03、W05 · 浏览器操作

- **跨项目刷新**：[工作区快照](../../src/ui/parts/workbench-workspaces.js)将主项目首批结果与其他项目上次成功的列表合并。Chrome 加载生成包，A 有 12 行，B 有 1 行、2 轮。在刷新前、A 已返回而 B 仍挂起、B 返回后三次采样，均为 [13 行，选中 B 的 `prev` 轮](evidence-05/reading.png)，Tab 为 `conversation`，焦点在续问框，草稿为 `draft B`，正文 `scrollTop=123`。另一次切到 C 再放行旧 B 请求，仍只有 C 的 `a4`。空局部分页、历史按需加载、读取失败与同轮次完成只通知一次见[多工作区回归](../../tests/hosts/workbench-multi-workspace-batch.test.mjs)。
- **删除**：沿用[阶段 02 的计时定义](02-session-deletion.md#d05--回执到首帧)，在假适配器返回删除回执后挂起列表核对 250 ms。无截图计时轮中，T3−T2 为 9.7 ms，T4 放行后的首帧为 268.6 ms；两帧均为 [0 行、空详情](evidence-05/empty.png)，续问框已移除。另测删除前发出的旧响应晚到、归档、配置更新与缓存失效。
- **详情**：挂起 `a1`，切换至 `a2` 并抛错，再放行 `a1`，界面仍为 [a2 读取失败](evidence-05/failed.png)，不显示原始异常。重试后为 `success`。已有内容刷新失败时显示上次成功时间并禁用删除。底部续问框与正文不重叠。45 条工具事件后追加一条，距底部 0 px；向上阅读再追加一条，[原节点保留](evidence-05/timeline.png)，`scrollTop=0`，距底部 958 px。
- **键盘与销毁**：1200 × 720 容器按 Home、右箭头、End，侧栏实宽和 `aria-valuenow` 均为 180、190、420 px；800 px 容器上限 260 px。[详情弹窗](evidence-05/dialog.png)有名称和初始焦点，正反 Tab 循环，Escape 返回分隔条，移除触发项后回退到可用按钮。折叠使侧栏 `inert`，[600 px 抽屉](evidence-05/drawer.png)打开时背景 `inert`，Escape 解除。两次销毁后适配器订阅与共享监听均归零；[40 次挂载与销毁测试](../../tests/hosts/p1-wave4-perf-and-cleanup.test.mjs)另查计时器、全局监听及观察器。

### W02 · 无事件复查与断线补读

- [列表版本检查](../../src/sidebar-state.mjs)不对运行中任务提前返回 304。文件不变、携带旧 ETag，将模拟 worker 从 `alive` 改为 `exited` 后，列表返回 `crashed / pid_absent`，`state.json` 未改写。M06 用受控时钟验证 SSE 在线时的 10 秒复查；M07 核对 CLI、MCP、工作台的执行轮次与投递回执。
- 收尾时新增断言复现两个遗漏：`ready` 后每条时间线事件都再次报告连接成功，反复推迟列表复查；短时断线仅追加事件时，列表未变，详情请求总数仍为 3 而不是 4。现在[订阅器](../../src/ui/parts/ui-bridge-contract.js)只在首次就绪和断线恢复时报告连接成功，[Inspector](../../src/ui/parts/inspector.js)按原偏移补读当前运行任务。另复现从隐藏恢复后重复读取，现由可见性回调完成一次补查。见[桥接契约](../../tests/hosts/bridge-contract.test.mjs)与[增量刷新回归](../../tests/hosts/ui-keyed-patch-and-throttle.test.mjs)。

### W04 · 条件请求与可见更新

在[单条已完成任务的 W04 测试](../../tests/hosts/board-cache-and-incremental.test.mjs)上用临时 Node 探针统计 `buildSessionTree` 调用和同步 `fs` API 调用。顺序为目录枚举、存在性检查、读文件、stat、打开、分段读；不是操作系统调用总数。耗时从发起本机请求到读取完响应体，字节数不含 HTTP 头。

| 同进程请求           | HTTP | 完整构造 | 文件访问（上述顺序）    | 正文 B | 耗时 ms |
| -------------------- | ---: | -------: | ----------------------- | -----: | ------: |
| 首次 A               |  200 |        1 | 3 / 21 / 9 / 11 / 1 / 1 |   3104 |   51.73 |
| A 版本有效           |  304 |        0 | 0 / 8 / 3 / 5 / 0 / 0   |      0 |   10.60 |
| 进度文件版本不可核验 |  304 |        1 | 0 / 8 / 3 / 7 / 0 / 0   |      0 |   11.96 |
| 切换宿主会话 B       |  200 |        1 | 0 / 8 / 3 / 10 / 0 / 0  |   3104 |    9.69 |
| A 结果文件变化       |  200 |        1 | 0 / 8 / 3 / 10 / 1 / 1  |   3112 |   10.31 |

版本不可核验时先完整构造，再比较正文版本。客户端没有配对快照时只无条件补读一次。另起真实本机 Sidecar，Chrome 打开 `/sidebar`，列表连续三次请求为 `200 → 304 → 200`。304 后正文仍可见；改写临时结果文件后约 648 ms 看到新内容（每 40 ms 检查 DOM），仍为 1 行、详情 `success`。此轮使用近期完成时间，避免测试样本被保留策略清除。

### 验证范围

`npm run sync:ui` 复跑为 `Up-to-date`。以下定向测试 123/123 通过，无跳过。

```bash
npm test -- --test-concurrency=1 \
  hosts/workbench-multi-workspace-batch.test.mjs hosts/board-cache-and-incremental.test.mjs \
  hosts/sidecar-sse.test.mjs hosts/inspector-incremental-merge.test.mjs \
  hosts/p2-14-a11y-responsive.test.mjs hosts/braid-board-workbench.test.mjs \
  hosts/bridge-contract.test.mjs hosts/ui-keyed-patch-and-throttle.test.mjs \
  hosts/ui-guardrails.test.mjs hosts/p1-wave4-perf-and-cleanup.test.mjs \
  hosts/sidebar-delete-and-diff.test.mjs
```

[阶段 08](08-performance-validation.md)仍需同机多轮对照、不同规模列表、三宿主窗口和主题对比度实测。这里的 Chrome 与本机 Sidecar 结果不能替代真实 AGY、DSH 和 Codex Desktop。
