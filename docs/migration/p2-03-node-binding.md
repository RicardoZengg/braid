# P2-03 · Node 薄绑定与只读回退

基线 `e55c966`。沿用 [P1-03 契约](p1-03-core-contract.md) 和
[P2-01 构建方式](p2-01-rust-workspace.md)。默认实现仍是 JS。当前真实扩展只提供握手、
版本检测和固定输入探针，**没有声明或执行 Rust 时间线**。没有改动 npm 依赖、发布清单、
事件归一化、分块解析或写入路径。

## 同步入口与回退边界

`readJobEventTimeline(eventsFile, options)` 保持同步。内部调用方可以用 `options.mode`
覆盖 `BRAID_CORE_BACKEND`，用 `options.nodePath` 覆盖 `BRAID_RUST_NODE_PATH`。
两个开关只接受可信部署配置或测试输入，不能从外部请求转发。路径指向本地可执行代码，
不是授权信息；`eventsFile` 仍须是调用方已定域的事件文件。

- `js`（缺省或未知值）：直接走原 JS 逻辑，不定位扩展、不调用 `createRequire`，
  不序列化时间线。ESM 桥接模块静态导入，避免改变 Node 20.6 上的同步接口。
- `auto`：仅在调用前，缺文件、加载失败、握手无效、版本不符、缺能力或缺导出时回到
  原 JS 读取路径。两端不共享时间线缓存，桥接层不缓存查询结果。
- `rust`：同样的门禁失败直接抛出 `capability_unavailable / not_applied`，不读 JS。
- 一旦选定原生查询，非法输入、业务错误、调用异常和损坏的响应都不会触发 JS 重试。
  版本不符报 `capability_unavailable`，合法失败保留 `category` 和 `effect`。异常及无效
  结果报 `execution_failed`，不转发底层异常正文，不向 MCP stdout 打印诊断。

首次显式选择原生路径时，[加载器](../../src/native-core.mjs) 默认从模块位置解析
`rust/target/release/braid_node.node`。相对覆盖路径基于进程 cwd。只加载确切的 `.node`
普通文件，不搜索包目录或替代后缀。按绝对路径缓存最近一次加载和握手（含失败），
替换同路径二进制后应重启进程。`resetNativeCoreForTest()` 只清除桥接层状态，不卸载扩展。

`getNativeCoreStatus()` 返回最近一次时间线选择的独立快照：`backend` 是 `js`、`rust`
或 `null`（未调用任何实现），`reason` 是门禁原因或 `null`，`handshake` 是握手快照或
`null`。握手成功不等于调用了 Rust。状态不包含事件、路径或异常原文。

## 探针与 P2-02 接口

[薄绑定](../../rust/crates/braid-node/src/lib.rs) 的 `echoQueryProbeJson` 只接收如下
测试信封，不在业务 `operations` 中注册，不读写文件，也不代替时间线能力：

```json
{
  "version": 1,
  "kind": "query",
  "operation": "echoQueryProbe",
  "payload": { "byteOffset": 9007199254740991 }
}
```

`braid-core::validate_byte_offset` 检查安全整数，成功时 `result` 回显该偏移。错误通过
`core_failure_json` 返回 v1 失败信封，效果为 `not_applied`。未知操作、版本不符为
`capability_unavailable`；非法 JSON、类别错误或越界为 `invalid_input`。

接入 P2-02 时，真实扩展必须同时满足以下两点，不需要再改 JS 路由：

1. `getHandshakeJson()` 的 `version` 严格等于 `CORE_CONTRACT_VERSION`，字符串数组
   `operations` 包含 `readJobEventTimeline`。同步更新 P2-01 中限定空能力的测试。
2. 导出同步 `readJobEventTimelineJson(requestJson)`，即 Rust 的
   `read_job_event_timeline_json`。请求的 `kind` 为 `query`，`operation` 为上述名称，
   `payload` 仅带 `eventsFile`、`maxItems`（默认 250）、`byteOffset`（默认 0）。
   返回 JSON 文本：成功为 `{version, ok:true, result, reasons, evidenceVersion}`，
   失败为 `{version, ok:false, error:{category, effect}}`。调用方只拿到原时间线形状的
   `result`；超出 4096 KiB 预算不会静默截断或换后端重试。

## 本机复测（Windows x64，Node v26.15.0，Rust 1.101.0）

先按 P2-01 运行 Cargo 检查和 `--release --locked` 构建。在仓库根目录执行：

```powershell
Copy-Item rust/target/release/braid_node.dll rust/target/release/braid_node.node
$env:BRAID_REQUIRE_RUST_NODE = '1'
node tests/run.mjs runtime/migration-p2-node-binding.test.mjs `
  runtime/migration-p2-workspace.test.mjs hosts/job-events-stream.test.mjs `
  runtime/migration-p1-core-contract.test.mjs runtime/migration-p0-contracts.test.mjs
node scripts/migration/p0-contracts.mjs --verify
```

- 真机探针在独立 Node 进程中往返最大安全整数并验证失败信封，stdout 为 0 字节。
  真实握手是 `{version:1, operations:[]}`，`auto` 的实际后端为 `js`，原因为
  `missing_operation`；强制 `rust` 失败。未构建时允许跳过，设上述变量则必须真加载。
- 仅在测试进程的 `.node` 模块缓存注入替身，检查两个模式的成功投影和业务拒绝，
  不把替身计作 Rust 实测。损坏扩展回退后，真实 MCP 入口只输出单条 `ping` 回复。
- 60 KiB 固定输入（240 条 `thinking`）与基线同进程交替热读，各预热 3 次、采样 100 次。
  基线和默认 JS 结果一致，p90 分别为 0.0803 ms、0.0885 ms。此项只检查 JS 热读，
  不代表冷启动、P2-02 跨平台等价性或大文件性能验收。
- Cargo fmt、Clippy（`-D warnings`）、5 个核心测试和 release 构建均通过。上述五组
  Node 测试 52/52 通过，无跳过；P0 重放 2 轮、10 个场景，未解释差异为 0。
  `hosts/mcp-fast-path.test.mjs` 16/16 通过，包括热调用中位数低于 15 ms 的断言。
- 仅在离线测试子进程移除继承的 `BRAID_ROUTING_DEPTH` 后运行 `npm test`：1177 通过、
  0 失败、3 跳过。当前 worktree 未安装开发依赖，直接 lint 无法解析 `@eslint/js`；
  复用主工作树工具与内容相同的 ESLint 配置，全仓 lint、Prettier 和 UI 同步检查通过。
