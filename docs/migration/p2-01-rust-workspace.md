# P2-01 · Rust Workspace 与构建检查

状态：已完成（`p2/rust-workspace`）。本任务建立 P2 的 Rust 工程边界、契约基础和
最小 N-API 握手，不接线现有 JS 运行时，也不预建 P3–P6 的空模块。

## 工程落点

`rust/Cargo.toml` 是独立 workspace，成员只有两个：

- `crates/braid-core`：纯 Rust 库，仅依赖 `serde` 与 `serde_json`，不依赖 Node、N-API、
  宿主 SDK 或 UI。库内实现 `CORE_CONTRACT_VERSION`、`Handshake`、七类 `ErrorCategory`、
  三类 `EffectState`、`CoreError`/失败响应、`EncodedValue`、严格 `DurationSpec` 和
  安全整数校验。
- `crates/braid-node`：`cdylib` + `rlib` 薄绑定，仅导出 `getHandshakeJson()` 与
  `isCompatibleVersion()`。业务类型和版本常量来自 `braid-core`；绑定不读取文件、
  不启动进程、不向 stdout 输出诊断信息。

从 `rust/` 目录运行时，`rust/rust-toolchain.toml` 固定 Rust `1.101.0`、`rustfmt`、
`clippy` 和 `x86_64-pc-windows-msvc` 目标。workspace 固定 edition 2024、MSRV `1.101`、
统一 lint 和 release profile（thin LTO、单 codegen unit、剥离符号）。`rust/Cargo.lock`
已提交。任务书的 `--manifest-path rust/Cargo.toml` 根目录命令使用当前 rustup 默认工具链；
本机默认工具链也是 `1.101.0`，进入 `rust/` 后实测由该文件覆盖并自动安装精确通道。

直接依赖使用精确版本：

- `serde 1.0.230`、`serde_json 1.0.157`；
- `napi 3.18.0`、`napi-derive 3.9.0`、`napi-build 2.8.0`。

没有 git 依赖或未锁定的构建依赖。N-API 使用 `napi` 的 `napi8` + `dyn-symbols`
特性和 `napi-derive` 的 `strict` 特性。本机实测 `napi-build` 不引入 C 编译器；
Windows MSVC 目标由 Cargo 配置中的 `rust-lld`、CRT 和 Windows SDK 库完成链接，
无需 `cl.exe` 或 `lib.exe`。

## 跨平台构建指引

在仓库根目录执行：

```text
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace
cargo build --manifest-path rust/Cargo.toml --workspace --release
```

Windows x64 的 `cdylib` 输出为 `rust/target/release/braid_node.dll`。Node 原生扩展
加载器按 `.node` 后缀查找，因此构建后复制为：

```powershell
Copy-Item rust/target/release/braid_node.dll `
  rust/target/release/braid_node.node
```

使用 `createRequire(import.meta.url)` 加载 `.node`，不要用 ESM `import()`，后者在当前
Node 版本会产生实验性警告。macOS/Linux 应使用本机 Rust target 和对应的 Node-API
`.dylib`/`.so` 输出，再按 Node 扩展部署规范放置为 `.node`；本提交只对本机
Windows x64 MSVC 做了真机链接与 Node 加载验证，未宣称其他平台已通过。

`rust/target/` 和原型期的 `*.node` 已加入 `.gitignore`，不会进入提交或 npm 包。
`package.json` 未修改，继续保持零 runtime `dependencies`，`files` 也未加入 `rust/`。

## 契约和测试覆盖

`braid-core` 单元测试覆盖：

- 握手版本和空操作列表的精确 JSON；
- 七种错误类别、三种效果状态以及版本化失败响应；
- `absent`、`null`、布尔、整数、浮点和字符串的 `EncodedValue` 形态；
- 六种可重放值顺序、额外字段、null、数组、非安全整数和非有限值拒绝；
- `ms`/`infinite` 严格字段集合、负数、浮点、超安全整数和夹带字段拒绝；
- 所有错误/效果枚举的精确 wire 名称，以及时间戳、字节偏移、PID 和允许为 0 的父 PID
  边界。

`tests/runtime/migration-p2-workspace.test.mjs` 不提供 JS 回退。它会：

1. 用 `cargo metadata` 断言 workspace 成员只有 `braid-core` 和 `braid-node`，并断言
   核心依赖不包含 N-API；
2. 运行 `npm.cmd pack --dry-run --json`（Windows 通过 `cmd.exe /c npm.cmd ...`，
   同时设置 `windowsHide: true`），断言包清单不含 `rust/`、`.rs`、`Cargo.toml` 或
   `.node`；
3. 若存在预构建的 `rust/target/release/braid_node.node`，就用 `createRequire` 真加载并
   调用 `getHandshakeJson()`/`isCompatibleVersion()`；没有产物时默认清晰跳过，不提供
   JS 回退。设置 `BRAID_REQUIRE_RUST_NODE=1` 会把缺少产物变为带构建/复制命令的失败，
   供原生验收门禁使用。

## 本机实测证据（Windows x64）

环境：`rustc 1.101.0`、`cargo 1.101.0`、`stable-x86_64-pc-windows-msvc`、
Node `v26.15.0`、npm `12.2.3`。当前 worktree 未运行 `npm install`。

以下结果均在本 worktree 取得：

- `cargo fmt --manifest-path rust/Cargo.toml --all -- --check`：通过。
- `cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings`：
  通过。
- `cargo test --manifest-path rust/Cargo.toml --workspace --locked`：通过，5 个
  `braid-core` 测试，0 失败；两个绑定 crate 测试目标均通过。
- `cargo build --manifest-path rust/Cargo.toml --workspace --release --locked`：通过，
  release 构建约 17 秒。
- 复制 DLL 为 `.node`，并用 Node `createRequire` 加载：通过。握手为 `version === 1`、
  空操作数组，版本校验 1/2 分别为 true/false。
- `node tests/run.mjs runtime/migration-p2-workspace.test.mjs`：通过，3 项，
  0 失败、0 跳过。
- `npm.cmd pack --dry-run --json`：通过，清单不含 Rust 源码、Cargo 清单或 `.node`。
- 通过主 worktree 的现有工具运行 `eslint` 和 `prettier --check .`：均通过。当前 worktree
  没有 `node_modules`，因此没有安装依赖；直接执行 `npm run lint` 会因缺少 `@eslint/js`
  失败，等价的显式配置检查已通过。
- `npm test` 全量结果为 1174 项中 1165 通过、6 失败、3 跳过。失败均在未修改的 routing
  测试（`routing-panel` 与 `runtime/routing`），P2 定向、P1、P0 测试均通过；该环境项不
  阻塞本任务的 Rust 构建和绑定验收。

`git diff --check`、行宽 ≤100 和 LF 检查均通过。未验证 Node 20.6、macOS、Linux、其他
架构、真实宿主或真实业务操作；这些属于后续跨平台和 P2-02/P2-03 联测范围，不属于本最小
握手提交。
