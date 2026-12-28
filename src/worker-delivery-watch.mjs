// 正常结束只收到一次 IPC 消息。意外断开才加载运行时，按 PID 和轮次对账。
let finished = false;
process.once('message', () => {
  finished = true;
  if (process.connected) process.disconnect();
});
process.once('disconnect', async () => {
  if (finished) return;
  const [id, root, pid, seq, explicitConfigPath, launch] = process.argv.slice(2);
  const { recoverWorkerExit } = await import('./job-store.mjs');
  const job = recoverWorkerExit(id, root, Number(pid), Number(seq), {
    ...JSON.parse(launch),
    id,
    pid: Number(pid),
    workflow: { execution_seq: Number(seq) },
  });
  if (!job || job.callback_receipts?.length) return;
  const { runPostFinishHooks } = await import('./worker-shared.mjs');
  await runPostFinishHooks(job, { root, explicitConfigPath, resultText: job.reason || '' });
});
