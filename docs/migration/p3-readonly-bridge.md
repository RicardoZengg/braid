# P3 · Node 只读查询桥

`braid-node` 将 [reader](p3-01-job-reader.md)、[observation](p3-02-observation.md) 和
[board](p3-03-board-index.md) 接到 [v1 契约](p1-03-core-contract.md)。这是内部同步接口，
不改变 CLI、MCP 或工作台默认实现，不引入写操作，也不把原生模块加入 npm 包。

## 调用与信任边界

[`invokeNativeReadonlyQuery(operation, payload, options)`](../../src/native-core.mjs)
只接受宿主已经定域的路径和固定事实。不得把客户端 JSON 直接转发到这里；先由宿主核实
工作区、身份、会话和可读范围。固定快照只用于可信重放，不能作为执行授权。进程、Git、
模型探测和时钟事实由调用方提供；桥不启动命令、不登记轨迹、不修复数据、不扣路由额度。

```js
const result = invokeNativeReadonlyQuery('policy.effective', { home, root }, { mode: 'auto' });
const config = result ?? loadEffectiveConfig({ workspaceRoot: root });
```

这里的 `home` 是宿主已解析的 Braid 数据目录，须与 JS 回读使用的 `BRAID_HOME` 一致。
`root` 是绝对工作区根目录，不是进程 cwd。`options.mode` / `options.nodePath` 分别覆盖
`BRAID_CORE_BACKEND` / `BRAID_RUST_NODE_PATH`。

- `js`（默认）：直接返回 `null`，不加载绑定、不编码请求。
- `auto`：加载或握手失败、版本不符、未声明所需操作或缺少对应导出时，清空本地时间线
  镜像和此次绑定选择，返回 `null`。调用方必须从权威文件重新读取，不能复用旧结果。
  `rust` 遇到同类问题抛 `capability_unavailable / not_applied`。
- 只有调用前的能力检查可以触发回退。已调用后保留业务错误的 `category` 和 `effect`，
  不捕获后换 JS 重试。响应版本不符、异常、畸形响应和超预算也直接失败，不传播内部异常原文。

[N-API](../../rust/crates/braid-node/src/lib.rs) 的 `invokeReadonlyQueryJson` 接受严格四字段
`{version:1, kind:'query', operation, payload}` JSON 文本。成功信封为
`{version:1, ok:true, result, reasons:[], evidenceVersion:null}`；JS 只返回对象 `result`。
失败信封为 `{version:1, ok:false, error:{category,effect}}`。预算按 `CORE_OPERATIONS`
对结果的 UTF-8 JSON 计数，不含内部信封；`query.observe` 的 8,192 B 包含公开输出的末尾 LF。
裁剪由核心完成，JS 不静默截断。

## 握手声明的操作

保留 `readJobEventTimeline`（`eventsFile, maxItems, byteOffset`）及原有专用导出和 delta 快路。
其余 17 项从同一张分发表生成握手。未实现的查询、写操作和 `echoQueryProbe` 都不声明。

| 操作                           | `payload` 与返回范围                                                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `query.status`                 | 任务来源及可选 `facts, compact`；返回检查后的任务                                              |
| `query.observe`                | 任务来源及 `facts`（含 `observed_at`、进度或终态事实）；返回有界观测                           |
| `query.result`                 | 任务来源及 `facts`；只判定 `{result_available}`，不读正文                                      |
| `recovery.preview`             | 任务来源及 `facts`；返回恢复动作资格和阻止原因                                                 |
| `query.trajectories`           | `home, root`；返回 `{trajectories}` 仓库族路径，即使尚未建目录也能解析主轨迹                   |
| `query.board` / `query.detail` | `workspace` 或 `trajectory`、ISO `now`、`entries` 及宿主视图事实；仅详情传 `detail:{id,...}`   |
| `query.context`                | `target, model, usage, officialContext`；返回 `{context_window}`，未知水位为 `null`            |
| `query.diff`                   | `row, facts, mode`（`workspace`、`branch` 或 `turn`）；返回变更归因与内容                      |
| `query.export`                 | `entries, id` 及可选 `thread`；返回脱敏导出证据，不落盘                                        |
| `query.handoff`                | `row` 及可选 `limit`；返回交接摘要                                                             |
| `query.usage`                  | `jobs, workspace, now`（ISO），可选 `all, days`；仅显式 `all:true` 可省略工作区                |
| `policy.effective`             | `home, root` 及可选绝对文件路径 `legacy, explicit`、`includeRoutingLayers`；返回生效配置与来源 |
| `policy.models`                | `target, facts, now`（毫秒）及可选 `cache`；返回单目标模型目录                                 |
| `policy.route`                 | `request, facts`；返回路由预览                                                                 |
| `workspace.preflight`          | 含 `name` 的固定工作树和 Git 事实；返回合并预检                                                |
| `admin.diagnose`               | `jobs` 及锁、工作树等固定事实；返回只读诊断                                                    |

任务来源二选一：`job` 快照，或 `home, root` 加可选 `id`。后者走 `Workspace` 复核归属；
不传 ID 只取本地最近任务，指定 `trajectory` 必须同时传 `id`，不会改查其他轨迹。
单任务缺失为 `not_found`，错属为 `unauthorized`，损坏状态为 `corrupt_state`，均非空仓成功。
`entries` 是已授权的 `row` 数组，每行含 `job` 及相应证据。看板索引每次按快照构建，不跨请求保存。

## Windows 复验

```powershell
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
cargo build --manifest-path rust/Cargo.toml --workspace --release --locked
Copy-Item rust/target/release/braid_node.dll rust/target/release/braid_node.node
$env:BRAID_REQUIRE_RUST_NODE = '1'
node tests/run.mjs runtime/migration-p3-readonly-bridge.test.mjs runtime/migration-p2-node-binding.test.mjs runtime/migration-p2-workspace.test.mjs hosts/mcp-fast-path.test.mjs
```

强制加载 release 绑定时四组共 33 项通过、0 跳过。测试逐项调用握手操作，比较 JS 配置及路由，
验证空仓零写入、8,192 B 边界和多字节裁剪。故障注入时，delta 版本从 `0 → 42` 预热，
回退后的下一次读取重新传 `0`；MCP 子进程的 fd 1 逐字节匹配唯一的 `ping` 响应。
切回 `js` 即可停用桥，无需迁移或清理轨迹。
