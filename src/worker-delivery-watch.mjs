// 正常结束只收到一次 IPC 消息。意外断开才加载运行时，按 PID 和轮次对账。
let finished = false;
process.once('message', () => {
  finished = true;
  if (process.connected) process.disconnect();
});
process.once('disconnect', async () => {
  if (finished) return;
  const [id, root, pid, seq, explicitConfigPath, launch] = process.argv.slice(2);
  const job = await recoverWorkerExit(root, {
    ...JSON.parse(launch),
    id,
    pid: Number(pid),
    workflow: { execution_seq: Number(seq) },
  });
  if (!job || job.callback_receipts?.length) return;
  const { runPostFinishHooks } = await import('./worker-shared.mjs');
  await runPostFinishHooks(job, { root, explicitConfigPath, resultText: job.reason || '' });
});

async function recoverWorkerExit(root, expected) {
  const { invokeNativeRuntimeOp } = await import('./native-core.mjs');
  const { workspaceTrajectoryDir } = await import('./config.mjs');
  const store = await import('./job-store.mjs');
  const settle = (state) => {
    const current = state.jobs.find((item) => item.id === expected.id);
    if (!current) return null;
    const check = {
      state: 'exited',
      reason: 'exit_notification',
      checked_at: new Date().toISOString(),
    };
    const plan = invokeNativeRuntimeOp('worker_delivery_recover', {
      job: current,
      expected,
      check,
      final: store.readFinalStatusMeta(current),
    });
    if (!plan.matches) return null;
    Object.assign(current, plan.patch);
    // Receipt interruption and the terminal status must be committed under the same lock.
    return store.applyWorkerExit(current, check);
  };
  return store.updateTrajectoryState(workspaceTrajectoryDir(root), settle, { skipNull: true });
}
