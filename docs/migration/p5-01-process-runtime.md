# P5-01 · 进程监管与身份门闩

`braid_core::process` 是一次执行的所有者。后台由长寿命 `_worker` / `_flow_worker` 持有，
前台 `ask` 由当前进程持有。**根进程退出、输出已读完、受管后代已清零是三件事。**
本步不切换 JS worker、不新增绑定或依赖。参见 [P5 / W](../rust-core-migration.md#p5--接管执行等待与取消)
和 [P2-04 真机裁决](p2-04-windows-prototype.md)。

## 冻结接口

从 `braid_core::process` 导入以下类型。签名中的 `io` 是 `std::io`，`ExitStatus` 是
`std::process::ExitStatus`，`Duration` 是 `std::time::Duration`。实现入口见
[mod.rs](../../rust/crates/braid-core/src/process/mod.rs) 和
[identity.rs](../../rust/crates/braid-core/src/process/identity.rs)。

```rust
enum StdinMode { Null, Piped }
struct SpawnSpec {
    program: PathBuf, args: Vec<String>, cwd: Option<PathBuf>,
    env_overrides: BTreeMap<String, String>, env_remove: Vec<String>,
    stdin_mode: StdinMode, stdout_piped: bool, stderr_piped: bool, windows_hide: bool,
}
SpawnSpec::new(program: impl Into<PathBuf>) -> SpawnSpec

ManagedProcess::spawn_gated(
    spec: SpawnSpec,
    register_gate: impl FnOnce(&ProcessIdentity) -> io::Result<bool>,
) -> io::Result<ManagedProcess>
ManagedProcess::identity(&self) -> &ProcessIdentity
ManagedProcess::try_wait(&mut self) -> io::Result<Option<ExitStatus>>
ManagedProcess::wait_exit(&mut self) -> io::Result<ExitStatus>
ManagedProcess::terminate_if_matches(&mut self, expected: &ProcessIdentity,
                                     timeout: Duration) -> CleanupEvidence
ManagedProcess::terminate_and_confirm(&mut self, timeout: Duration) -> CleanupEvidence

struct ProcessIdentity { pid: u32, born: Option<String>, linux_start: Option<String> }
enum IdentityCheckResult { Matched, Reused, Dead, Unknown }
ProcessIdentity::probe(pid: u32) -> io::Result<Option<ProcessIdentity>>
ProcessIdentity::compare(&self, actual: &Self) -> IdentityCheckResult
ProcessIdentity::check(&self) -> IdentityCheckResult

struct CleanupEvidence {
    confirmed: bool, reason: Option<String>, remaining_pids: Vec<u32>, method: &'static str,
}
```

以上数据字段均公开。`ManagedProcess` 不可克隆，除方法外仅公开三个可移交的字节管道：
`stdin: Option<io::PipeWriter>`、`stdout: Option<io::PipeReader>`、
`stderr: Option<io::PipeReader>`。身份可用 serde 读写，缺项不序列化；清理回执可序列化。

### P5-02：启动、管道和执行预算

1. `SpawnSpec::new` 要求可信、已解析的绝对文件路径；参数逐项传原文，不传 shell 命令行。
   默认继承 cwd 和环境，先删除再覆盖；Windows 环境键不区分大小写。默认 stdin 为 Null，
   stdout/stderr 均为管道，设为 false 则接空设备。`windows_hide` 默认为 true，拒绝 false。
   驱动仍负责二进制发现、已知 shim 解包、Git Bash 环境和协议；不要重复包一层 `cmd`。
2. 门闩同步执行一次：持久化**本轮**身份并复查取消，再返回 `Ok(true)`。`Ok(false)`
   返回 `PermissionDenied / registration_rejected`，`Err(e)` 原样返回。创建前失败不调用门闩。
   门闩提交后若放行失败仍需保留登记对账，不能因 `Err` 猜测可重发或自动退回 JS。
3. 用 `.take()` 把两路输出交给并发读者；输入另写并关闭，处理提前断管。不要先等退出再读。
   监管线程用 `try_wait` 轮询，`None` 不是失败。`wait_exit` 关闭未取走的 stdin 并阻塞等根；
   已取走的写端由调用者关闭。根先退仍要清理后代，再收尽管道尾部；`Drop` 兜底不签发回执。
4. 此层不缓存流、不解析 `final`、不决定任务成功。P5-02 负责 `ask` 两路**合计 32 MiB**、
   硬截止、停滞提示、收到最终事件后的收尾宽限及异常优先级。超限或到达执行截止时，
   由所有者调用 `terminate_and_confirm`，传入剩余清理预算，而非重开一段执行预算。

### P5-03：等待、身份和取消

- `probe` 的 `Ok(None)` 表示进程已退出或不存在，探测失败为 `Err`。`check` 读取实时身份；
  `compare` 只比较两份观察。无出生证据、PID 不一致、无效日期、精度重叠但不一致均不授权。
  Windows `born` 是 UTC ISO 七位小数（100 ns），也能比较十进制 FILETIME 和显式时区。
  JS 探针只有六位：可按微秒对账，**不能**把丢失的一位补猜成精确授权。Linux 优先比较
  `boot_id:starttime`，不因高精度证据缺失而退回裸 PID；其余 POSIX 采用 C/UTC `ps lstart`。
- 先核对执行轮次、登记取消，再让持有者调用 `terminate_if_matches`。只与创建时固定的身份比对，
  不按外来 PID 打开可写句柄。复用返回 `identity_reused`，不确定返回 `identity_unknown`；
  两者均不发信号、不等待、`confirmed=false`，也不消费真正所有者的清理机会。
  根退出后旧 Job 仍可能有后代，不能凭 `Dead` 推断全清。独立 `wait` 到期只返回运行中，
  不调用清理，也不要让临时等待者取得并丢弃唯一所有者。
- 第一次实际清理的回执固定，重复请求不升级结果。`remaining_pids` 只列最后可见成员；
  空列表不等于成功。**只有 `confirmed=true` 才可认定受管范围清理成功**；否则保留原因，
  不报告取消完成、不启动续问。结果状态和清理证据分别持久化。

## 平台实现与限制

- [Windows x64](../../rust/crates/braid-core/src/process/win_job.rs)：匿名不可继承的
  `KILL_ON_JOB_CLOSE` Job；沿用原型 `PROC_THREAD_ATTRIBUTE_JOB_LIST` 在 `CreateProcessW`
  **内部原子分配**，而不是返回后再调 `AssignProcessToJobObject`，避免两次调用间宿主崩溃留下
  挂起进程。`HANDLE_LIST` 只传三个标准句柄；`CREATE_SUSPENDED | CREATE_NO_WINDOW`、
  `SW_HIDE`、`GetProcessTimes`、登记、`ResumeThread` 依次生效。拒登直接终止 Job；
  宿主异常退出靠最后句柄关闭。受限 Job 或不支持该路径时不直启、不重试。
- 批处理登记的是系统目录 `cmd.exe`，使用 `/d /s /v:off /c` 和成对引号；拒绝 `%`、换行及
  超过 8191 个 UTF-16 单元的批处理命令行。任意数据走 stdin。无通用 shell 文本等价承诺。
- `win_job`：`TerminateJobObject` 后每至多 20 ms 查询 `JobObjectBasicProcessIdList`。
  分配数、列出数均零且根句柄已退出才确认。查询失败、成员表不完整（容量 256）、超时或终止失败
  均为 `job_exit_unconfirmed`。仅测试用 `inject_job_query_failure(&mut self)` 使真实查询长度为零。
- [POSIX](../../rust/crates/braid-core/src/process/posix.rs)：`process_group` 设置独立进程组。
  `/bin/sh` 门闩读取放行行后 `exec "$@"`，参数不拼入脚本，PID 不变。独立组长持有控制管道
  读端，所有者关闭写端或退出时由组长向**自身所在组**发信号。清理时保留未回收组长以固定 PGID，
  限时 `/bin/ps` 复查非僵尸成员和直接子进程退出。`posix_pgid` 的失败原因为
  `inspection_unavailable` 或 `group_exit_unconfirmed`。只证明组内清理，不能包含另行 `setsid`
  或换组的后代；不将此实现视作 Windows Job 等价物。

## 本机实测

基线 `d88ea70`，Windows `10.0.26300` x64，Node `v26.15.0`，Rust `1.101.0`
`x86_64-pc-windows-msvc`。在仓库根运行：

```powershell
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p5-01-process-parity.mjs
node --no-experimental-ffi scripts/migration/p5-01-process-parity.mjs
```

fmt、Clippy 通过；工作区 96 通过、0 失败、8 个已有忽略项。两轮
[对账脚本](../../scripts/migration/p5-01-process-parity.mjs)各 12/12，无跳过。
[集成测试](../../rust/crates/braid-core/tests/process_runtime.rs)使用 Cargo 的测试临时目录，
脚本将临时环境置于 `rust/target/tmp`。同一仍存活的观察者由 JS 与 Rust 分别探测，
PID 与截至微秒的出生时间相同。以下为每轮的断言，不是性能基准：

- 拒绝、登记报错各 0 启动，放行对照 1 次。坏 cwd、缺失批处理、非法参数不进入门闩。
- R → M → detached L 整链清理，另一次 R/M 先退、R 返回 7、仅 L 存活再清理。
  两次均在所有者仍持有 Job 时确认成员清零并独立复核死亡；S 两次仍活且清理在 5 s 预算内返回。
  首轮开发曾观察到成员清零与句柄变为已退出并非同步，故分开检查，不以关 Job 代替复核。
- 独立宿主 `exit(91)` 跳过析构，R/M/L 全部退出；普通 Drop 也回收活根。
  同 PID 伪造旧出生时间和缺失身份均未终止目标，另测 1 tick 差异，不声称强制 OS 复用 PID。
  根已正常退出时注入查询失败，两次读取均不确认。
- exe、含空格 `.cmd`、`.bat` 三路均保持引号、空参数、尾反斜杠、Unicode、CRLF、二进制输入、
  stderr 单次尾标及退出 37。每路在等输入期间采样 3 轮，根和 Node 的 `MainWindowHandle` 均零，
  不能排除帧间闪现。另测并发排空 stdout/stderr 各 256 KiB、未取 stdin 的 EOF 及空设备。

本机无 Linux/macOS Rust 目标或可用 WSL 发行版，POSIX 尚未编译或实跑。未切换生产 worker，
未测受限嵌套 Job、真实驱动或 P5-02/P5-03 的执行及等待策略；这些结论不能由本矩阵外推。
