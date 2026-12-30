# P4-01 · 互认目录锁与单文件事务

2026-12-30，`p4/state-lock`，基于 `9afa2f3`。`braid_core::lock` 与
[`src/state-lock.mjs`](../../src/state-lock.mjs) 直接竞争同一个目录。没有新增 crate、
原生绑定或运行时开关；本阶段只提供 Rust 内部写入基础，不切换生产写入入口。

## P4-02 / P4-03 调用约定

调用者先确定受信任的路径并准备父目录。下列接口均为同步操作，使用 `std::io::Result`。
`LockOptions::default()` 等待 10 秒；可传 `LockOptions { timeout: Duration::from_millis(…) }`。

- `state_lock_path(dir)` 返回 `<dir>/state.lock`。`named_lock_path(file)` **追加** `.lock`，
  例如 `config.json.lock`、`routing-state.json.lock`；两者与任务锁互不替代。
- `acquire_lock(lock: &Path, options)` 返回 `LockGuard`；持有至 `drop`，不可重入。
  `with_lock(lock, options, || -> io::Result<T> { … })` 封装临界区。超时为 `TimedOut`；
  回调出错或 panic 展开也释放。提交后释放失败只告警，不能据此重放已生效的事务。
- `write_atomic(file: &Path, data: &[u8])` 只替换单文件，不隐式加锁。
- `read_modify_write_json(file, lock, options, change)` 在锁内重读原始 JSON 对象，只有
  `NotFound` 才以 `{}` 开始。读失败、损坏 JSON 或非对象均中止，不把查询投影写回。
  `change: FnOnce(&mut serde_json::Value) -> io::Result<Option<T>>`：`Ok(Some(t))` 提交，
  `Ok(None)` 跳过（对应 `skipNull`），`Err` 放弃。返回值同回调，提交失败返回 I/O 错误。
  提交保留未改动的扩展值，使用两空格缩进和末尾 LF，不承诺原键序或空白。
- `update_trajectory_state(dir, options, change)` 在**绝对轨迹目录**下使用 `state.lock` 和
  `state.json`，为缺失或为 `null` 的 `jobs`、`sessions` 补 `[]`、`{}`。历史轨迹不要求
  `workspace_root`，不回退到当前仓库。普通工作区更新也传解析好的轨迹目录，由 P4-02
  在回调内核对执行身份、更新根路径并实现业务提交策略。

外部探测在加锁之前完成，回调内只核对最新事实、变换和本地提交。不要嵌套获取同一把锁，
也不要在锁内等待派发。P4-03 的任务记录变更经 P4-02 提交；跨文件发布与补偿仍须分步处理。

## 协议和故障语义

1. 先在 `<lock>.owner-<pid>-<uuid>` 内建同名 `owner-<pid>-<uuid>` 空文件，再将目录
   原子改名为 `<lock>`。UUID 使用小写 v4 格式。失败清理候选，释放只 unlink 本轮的确切
   标记并尝试删除空目录，绝不递归删除共享锁。释放遇共享冲突最多尝试 5 次。
2. 与 JS 一样按 10 ms 轮询，**没有基于 mtime 的宽限期或强抢阈值**。空目录直接回收；
   只有单个匹配 `^owner-(\d+)-[a-f0-9-]+$` 的标记且 PID 大于 1、已确认死亡才回收。
   保留未知、多标记、存活及无法确认的持有者。Windows 用隐藏窗口的系统 `tasklist.exe`
   按 PID 过滤 CSV；Unix 用 `/bin/kill -0`，只认明确的进程不存在。探测计入等待预算，
   工具不可用或无权限时宁可超时。与 JS 相同，PID 被复用时不会按年龄抢锁。
3. 同目录排他创建 `<file>.tmp-<pid>-<uuid>`，写完 `sync_all` 并关闭，再一次 `rename`。
   共享冲突和权限错误重试最多 50 次，退避从 1 ms 倍增至 10 ms；读取同样有界。失败清理
   本轮临时文件，绝不先删除或截断目标。异常退出可能遗留未发布的临时文件或候选目录，
   它们不是正式状态；单文件替换不等于多文件原子提交或断电后目录项持久化保证。

## Windows x64 / NTFS 验收

Node `v26.15.0`，Rust `1.101.0`。从仓库根目录运行：

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p4-01-lock-parity.mjs
```

`tests/state_lock.rs` 的 11 项测试覆盖竞争、回收、替换、回调失败、只读与独占句柄、
历史轨迹和独立锁。另一个 `#[ignore]` 测试 `parity_worker` 由脚本通过 Cargo 返回的测试
可执行文件启动。JS 直接使用 `withStateLock`、`updateTrajectoryState`，不走模拟后端。
隔离目录位于 `rust/target/tmp`，无外部派发。

- 持有者看到另一进程的候选目录后再保持 300 ms。一次实测 JS 持锁时 Rust 等待 444 ms，
  Rust 持锁时 JS 等待 308 ms；均在退出临界区后才接手。另测 Rust 短超时不改 JS 标记。
- 2 个 JS 和 2 个 Rust 进程每轮同步，共 25 轮。最终计数 **100**，每轮恰有四个不同写入者，
  未知嵌套字段完整；并发无锁抽读未见 JSON 破损、计数倒退或计数与记录数不符。
- 双方在真实持锁进程中直接退出，核对标记格式、零字节内容和 PID 已消失，再由另一端
  重新获得并释放锁。两个方向均通过，无遗留正式锁、候选目录或临时文件。
- NTFS 独占目标时替换有界失败，JS 复读原文件逐字节相同；短暂共享冲突及只读属性解除后
  可成功提交。未在 Linux、macOS 或网络文件系统实测。
