/* v1.3 Wave 1 copy: telemetry strip, fine-grained live state, context meter and callbacks. */
Object.assign(I18N.zh, {
  telemetryActive: (n) => `活跃 ${n}`,
  telemetryNeedsYou: (n) => `待处理 ${n}`,
  liveStateInit: '初始化中',
  liveStateThinking: '思考中',
  liveStateTool: (name, summary) => (summary ? `运行 ${name} · ${summary}` : `运行 ${name}`),
  liveStateReconnecting: (attempt) => `重连中 #${attempt}`,
  liveStateStalled: '疑似停滞',
  liveStateWaitingApproval: '等待确认',
  liveStateResponding: '生成回复中',
  liveStateWithDuration: (label, dur) => (dur ? `${label} · ${dur}` : label),
  liveHeartbeatAgo: (sec) => `心跳 ${sec}s 前`,
  liveReconnectingNotice: (attempt) =>
    `重连恢复中（第 ${attempt} 次尝试）— 非真失败，流恢复后自动继续`,
  liveStalledNotice: (sec) => `已 ${sec}s 没有新事件，任务可能停滞。`,
  liveStuckNotice: (tool, n) => `疑似陷入重复循环（${tool} 连续 ${n} 次相同结果），建议查看或停止`,
  liveStalledViewLog: '查看原始日志',
  liveStalledCancelRetry: '取消并重试',
  liveStalledHandoff: '换模型接力',
  recCertaintyDefinite: '任务尚未改动工作区，可安全一键重跑',
  recCertaintyUnknown: '中断前可能已有部分改动，建议先检查 Diff 再决定继续或重跑',
  recViewDiff: '查看 Diff',
  ctxWatermarkTitle: '上下文占用',
  ctxWatermarkHandoffHint: '上下文偏高，建议转交其他代理 (Handoff)',
  ctxWatermarkHandoffBtn: '转交其他代理',
  reinjectTitle: '报告回注',
  reinjectDelivered: '已回注',
  reinjectPending: '待回注',
  reinjectDropped: (reason) => `已丢弃 (${reason})`,
  callbackTitle: '回调投递',
  callbackDelivered: '已投递',
  callbackFailed: '投递失败',
  callbackPartial: '部分投递',
  setCallbacksGroup: '回调与回注',
  setCallbacksDesc: '任务结束时把回执发到 Webhook 或本地命令，并可把报告回注 DSH。',
  setCallbackWebhookLabel: 'Webhook URL',
  setCallbackWebhookHint: '任务结束时 POST 一份精简回执。',
  setCallbackCommandLabel: '本地回调命令',
  setCallbackCommandHint: '任务结束时执行的本地命令。',
  setDshReportReinjectLabel: 'DSH 完成回注',
  setDshReportReinjectHint: '把任务报告回注到发起会话。',
});

/* v1.3 Wave 3 · Slice 3A copy: permission modes, touched-file badges, sticky scroll, drafting
   while a job runs and long code-block folding. */
Object.assign(I18N.zh, {
  permRestricted: '受限沙箱',
  permUnrestricted: '无限制（可写）',
  insFileAdd: '增',
  insFileMod: '改',
  insFileDel: '删',
  insFileRen: '移',
  scrollLatestBtn: '↓ 回到最新',
  quickFollowupDraftOnly: '任务运行中，可先起草追问（完成后手动发送）',
  codeShowAll: (n) => `展开全部代码 (${n} 行)`,
  codeCollapse: '收起代码',
});

Object.assign(I18N.en, {
  telemetryActive: (n) => `${n} active`,
  telemetryNeedsYou: (n) => `${n} needs you`,
  liveStateInit: 'Starting',
  liveStateThinking: 'Thinking',
  liveStateTool: (name, summary) => (summary ? `Running ${name} · ${summary}` : `Running ${name}`),
  liveStateReconnecting: (attempt) => `Reconnecting #${attempt}`,
  liveStateStalled: 'Possibly stalled',
  liveStateWaitingApproval: 'Waiting for approval',
  liveStateResponding: 'Responding',
  liveStateWithDuration: (label, dur) => (dur ? `${label} · ${dur}` : label),
  liveHeartbeatAgo: (sec) => `${sec}s ago`,
  liveReconnectingNotice: (attempt) =>
    `Reconnecting (attempt ${attempt}) — not a real failure; the stream resumes on its own.`,
  liveStalledNotice: (sec) => `No new events for ${sec}s — the task may be stalled.`,
  liveStuckNotice: (tool, n) => `Possible loop (${tool} repeated ${n}×) — inspect or cancel`,
  liveStalledViewLog: 'View raw log',
  liveStalledCancelRetry: 'Cancel & retry',
  liveStalledHandoff: 'Hand off to another model',
  recCertaintyDefinite: 'No workspace edits were made — safe to rerun directly.',
  recCertaintyUnknown:
    'Partial workspace changes may exist — inspect Diff before continuing or restarting.',
  recViewDiff: 'View Diff',
  ctxWatermarkTitle: 'Context window',
  ctxWatermarkHandoffHint: 'High context — consider handoff',
  ctxWatermarkHandoffBtn: 'Handoff',
  reinjectTitle: 'Report reinject',
  reinjectDelivered: 'Reinjected',
  reinjectPending: 'Pending reinject',
  reinjectDropped: (reason) => `Dropped (${reason})`,
  callbackTitle: 'Callback delivery',
  callbackDelivered: 'Delivered',
  callbackFailed: 'Delivery failed',
  callbackPartial: 'Partially delivered',
  setCallbacksGroup: 'Callbacks & reinject',
  setCallbacksDesc:
    'Send a receipt to a webhook or local command when a task settles, and reinject the report into DSH.',
  setCallbackWebhookLabel: 'Webhook URL',
  setCallbackWebhookHint: 'POST a compact receipt when a task settles.',
  setCallbackCommandLabel: 'Local callback command',
  setCallbackCommandHint: 'Local command run when a task settles.',
  setDshReportReinjectLabel: 'DSH report reinject',
  setDshReportReinjectHint: 'Reinject the task report into the originating session.',
});

Object.assign(I18N.en, {
  permRestricted: 'Restricted',
  permUnrestricted: 'Unrestricted',
  insFileAdd: 'A',
  insFileMod: 'M',
  insFileDel: 'D',
  insFileRen: 'R',
  scrollLatestBtn: '↓ Back to latest',
  quickFollowupDraftOnly: 'Task running — draft your follow-up now (send once settled)',
  codeShowAll: (n) => `Show all ${n} lines`,
  codeCollapse: 'Collapse code',
});

/* v1.4 Slice 4A: clean tool-family live states, dual inspector metric pills and popovers. */
Object.assign(I18N.zh, {
  liveStateRead: '查阅代码中',
  liveStateSearch: '检索代码中',
  liveStateEdit: '编辑代码中',
  liveStateExecTest: '运行测试中',
  liveStateExec: '执行命令中',
  liveStateToolGeneric: '调用工具中',
  liveStateStuck: '疑似循环',
  metricsUncachedInput: '未缓存输入',
  metricsFree: '剩余空间',
  metricsCost: '参考费用',
  metricsToolShare: '工具耗时',
});

Object.assign(I18N.en, {
  liveStateRead: 'Reading code',
  liveStateSearch: 'Searching code',
  liveStateEdit: 'Editing code',
  liveStateExecTest: 'Running checks',
  liveStateExec: 'Running command',
  liveStateToolGeneric: 'Using tools',
  liveStateStuck: 'Possible loop',
  metricsUncachedInput: 'Uncached input',
  metricsFree: 'Free space',
  metricsCost: 'Estimated cost',
  metricsToolShare: 'Tool time',
});

/* v1.4 Slice 4B: settings probe feedback — failed reads and failed probes stay visible. */
Object.assign(I18N.zh, {
  setLoadFailed: '设置加载失败',
  setLoadRetry: '重试加载',
  setProbeProbing: '探测模型中',
  setProbeError: '模型探测失败',
  setProbeRetry: '重试',
});

Object.assign(I18N.en, {
  setLoadFailed: 'Settings failed to load',
  setLoadRetry: 'Retry load',
  setProbeProbing: 'Probing models',
  setProbeError: 'Model probe failed',
  setProbeRetry: 'Retry',
});
