# 04 · 策略路由排序、总开关与试运行

## 交付结果

在“系统 → 策略路由”中，用户能调整派发优先级，预览修改对当前项目的影响，保存后重新读取并验证。关闭总开关立即产生明确的待保存反馈。已生效模式始终可见。使用[阶段 03](03-settings-order.md)的手柄、键盘、取消和滚动交互。

## 04-A · 草稿与保存范围

[control-actions.mjs](../../src/control-actions.mjs) 的 `routing:status` 提供 `global_routing`、`routing_revision`、`routing_overrides`、`effective_routing` 和 `ui`。当前 `settings:patch` 只支持全局写入。编辑对象从全局原值建立，界面单独标识项目覆盖与最终生效值。禁止把 A 项目的生效配置复制到全局，再影响项目 B。

在 [routing-panel.js](../../src/ui/parts/routing-panel.js) 复用 `currentDraft`、`markDirty`、`routingDraftSnapshot` 和 `changedRoutingFields`。所有路由页排序都进入显式保存流程。切换方案保留各自草稿，取消编辑恢复读入值。提交前展示将改变的方案、场景和候选顺序。

| 拖动对象 | 允许移动                 | 保存目标与不变量                                                                             |
| -------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| 默认候选 | 当前已选链内             | 无方案写 `routing.candidates`。编辑方案时写 `routing.profiles[id].candidates`。              |
| 场景候选 | 仅本场景已选链           | 仅改当前层 `scenarios[name].candidates`。空链回退到有效默认链，再回退到注册顺序。            |
| 方案卡片 | 同一方案列表             | 写入 `ui.profileOrder`，不得修改 `activeProfile`、模式或派发结果。                           |
| 场景卡片 | 当前方案或无方案的场景组 | 写入 `ui.scenarioOrder` 下对应组的展示顺序。无方案组与真实方案 ID 不碰撞，其他方案保持原值。 |

**稀疏提交示例**。方案 `daily` 的 `review` 从 codex、agy 改成 agy、codex。请求的 `patch` 只包含下列字段，`scope` 和 `routing_revision` 由现有适配器另行传递。

```json
{
  "routing": {
    "profiles": {
      "daily": {
        "scenarios": {
          "review": { "candidates": ["agy", "codex"] }
        }
      }
    }
  }
}
```

写入失败保留草稿及错误。遇 `ROUTING_CONFLICT` 显示配置已有变化，重新比对后再提交。保存成功重新读取全局原值和生效值，逐项核对本次提交的路径。回读失败提示“已提交，待核对”，单独重试读取，避免二次提交。旧响应不得覆盖保存期间的新编辑。

## 04-B · 候选与总开关

- `renderCandidatesCard` 和 `renderScenariosCard` 共享候选排列。已选项按数组顺序连续编号，未选项单列。点选追加到末尾，取消后重排。隐藏、禁用或暂不可用的已选候选保留位置并说明原因。原有上移、下移按钮与手柄走相同移动路径。
- `renderProfilesCard` 和场景卡片只允许通过各自控件选择、启停或删除。跨行候选按真实坐标定位，不能拖到另一场景。拖动、点击和切换操作相互独立。
- 在 `renderMasterSwitchCard` 复用 [buildSettingsToggle](../../src/ui/parts/settings-shared.js)。左侧标题使用“策略路由”，次行显示当前方案与生效模式，关闭时解释本地执行。右侧文字和开关对齐。待保存时文字使用“待开启”或“待关闭”，保存并核验后才改为“已开启”或“已关闭”。
- [settings.css](../../src/ui/parts/settings.css) 的样式限定在 `.braid-rt-master-card` 和 `[data-routing-master-toggle]`。建议轨道 40 × 24 px、滑块 18 px、内距 3 px，点击区至少 44 × 44 px。使用主题 token、可见焦点、`role="switch"` 和 `aria-checked`。长名称换行，开关不缩小，支持减少动画。
- 加载或保存时禁用重复操作。空格和 Enter 每次只切换一次，重绘后焦点恢复。顶层 `mode: off` 必须压过方案和场景。重新开启只恢复可确认的原模式，无可靠记录时用 `suggest`。不得从候选、场景名或历史试运行推断新的 `auto_safe` 授权。

## 04-C · 只读试运行

提供场景、任务说明和配置来源选择。来源为“当前生效”或“未保存草稿”。草稿在内存中应用至待编辑层，再按实际加载顺序合并项目覆盖。调用 [evaluateRoute](../../src/routing.mjs) 和 [resolveEffectiveRouting](../../src/config-patch.mjs)，沿用真实调用宿主、会话预算、冷却、隔离和能力规则。严禁执行 `dispatchAutoSafeRoute`、`--execute` 或写入临时策略文件。

输出当前来源、有效模式、命中规则、候选与模型的尝试顺序、逐项排除理由、剩余额度和最终决策。用户修改草稿后标识预览已过期。展示脱敏摘要，避免持久化任务原文。对比前后的任务数、预算、冷却及配置文件，必须零变更。

## 验收与证据

| 编号 | 场景                                                               | 结果                                                                                            |
| ---- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| R01  | 使用独立于 agy、codex 的调用宿主，按示例调整 `daily.review`        | 同等可用时推荐 agy，agy 冷却时推荐 codex，两者均排除时 `keep_local`。保存前后与重开后结果一致。 |
| R02  | 拖动方案或场景卡片后，在两个方案间切换再取消                       | 仅展示顺序变化。命中结果、候选链、`activeProfile`、`autoSafe` 和其他方案不变。                  |
| R03  | 有方案、无方案分别从 `suggest` 和 `auto_safe` 关闭、保存、重开     | 关闭后试运行留在本地。限额、拒绝规则、场景开关与冷却完整。恢复权限有明确依据。                  |
| R04  | 全局与项目覆盖冲突，加载失败，旧限额禁用，输入空值、非法值、越界值 | 不把默认值误写回。未编辑的禁用值保留，新编辑沿用 1 至 20 校验。A 项目规则不扩散。               |
| R05  | 键盘移动、跨行拖动、取消、保存失败重试、冲突和乱序回读             | 原位零提交。单次保存只提交变更路径。失败不丢草稿，成功后对照请求、磁盘和生效值。                |
| R06  | 深浅主题、中英文、窄屏和普通宽度                                   | 开关文字、焦点、滑块和命中区域清楚。方案、场景、冷却及设置页其他开关无回归。                    |

```bash
npm run sync:ui
npm test -- hosts/routing-panel.test.mjs
npm test -- runtime/routing.test.mjs
npm test -- hosts/ui-guardrails.test.mjs
```

保留跨项目配置差异、试运行前后无副作用的断言以及拖拽和开关操作截图。下一阶段处理[工作台刷新与详情](05-workbench.md)。

## 实施与验证记录

### 改动与复现

- [路由面板](../../src/ui/parts/routing-panel.js)复用阶段 03 的排序手柄。候选顺序参与路由，方案与场景的展示顺序单独保存。此前移动一个场景会清掉其他方案的顺序。[配置补丁](../../src/config-patch.mjs)现在只合并指定组，无方案组和名为 `__global__` 的方案分别存储。排序还原后保存，写入次数为 0。
- 独立审查复现了已关闭方案重新开启后顶层仍为 `off`、切换方案可能沿用上一方案 `auto_safe` 的问题。现在总开关单独保存顶层模式，保留方案明确设置的模式。缺少原模式记录时恢复为 `suggest`。
- 首次配置没有全局文件时，草稿中的 `off` 曾被忽略。传入完整草稿还会覆盖继承的场景。[配置加载](../../src/config.mjs)现在用保存时的补丁逻辑在内存中合并全局修改，再加载项目覆盖。[控制层](../../src/control-actions.mjs)调用 `evaluateRoute`，按宿主会话计算剩余额度，并记录候选和模型的实际尝试顺序。
- 回读失败曾导致再次保存时重复写入。现在保存成功后逐项核对全局值，失败或路径不符仅重试读取。版本校验覆盖路由和两类展示顺序，其他窗口只改方案顺序也会使旧版本提交返回 `409 ROUTING_CONFLICT`。

### R01–R06 核对结果

在 Windows 10.0.26300、Node v26.15.0、Chrome Headless 159.0.8154.113 下加载工作区生成包。使用临时工作区、隔离配置和假驱动，未执行真实派发。

| 编号 | 验证结果                                                                                                                                                                                                                                                                                                                                                   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R01  | Chrome 面板接入 `executeControlAction`，调用宿主设为 `grok`。将 `daily.review` 的 `agy` 移至 `codex` 前，草稿、保存后、重开后均推荐 `agy`。模拟 `agy` 冷却后[推荐 codex](evidence-04/preview-zh.png)，两者冷却后返回 `keep_local`。共一次保存，仅提交示例中的候选路径。六次预览前后逐文件比较临时 `BRAID_HOME`，文件集合和内容均未改变，剩余额度始终为 2。 |
| R02  | 多列方案卡片左右移动后选中方案不变。仅提交展示顺序时补丁中没有 `routing`。切换到另一方案再返回，原候选草稿仍在，取消后恢复。                                                                                                                                                                                                                               |
| R03  | 关闭、保存、重新开启后，明确配置的方案模式仍保留。无方案时分别从 `suggest` 和 `auto_safe` 关闭再开启，均恢复为 `suggest`，保留限额、拒绝路径和场景授权。                                                                                                                                                                                                   |
| R04  | 两个临时项目共享全局文件。项目 A 的 `off` 覆盖使草稿预览返回 `keep_local`，项目 B 仍为 `suggest`。加载失败阻止写入，旧禁用值保留，空值、非整数和越界限额被拒绝。                                                                                                                                                                                           |
| R05  | [默认候选跨行拖动](evidence-04/drag-zh.png)和[窄屏场景候选拖动](evidence-04/drag-en.png)均显示插入线。Escape 取消、拖至另一场景均未改序。方向键移动后焦点跟随手柄。回读断线、读到旧值、再次核对成功共一次写入，保存期间的新编辑得以保留。                                                                                                                  |
| R06  | Chrome 复现通用卡片纵向排列导致开关居中、长方案名撑宽页面。修复后在 320、380、840、1024 px 宽度检查中英文与深浅主题。开关靠右，点击区 44 × 46 px，滑块 18 px，Enter 和空格各切换一次并保留焦点，长名称换行。见[中文浅色](evidence-04/switch-zh.png)和[英文深色](evidence-04/switch-en.png)。                                                               |

### 验证范围

- [路由面板回归测试](../../tests/hosts/routing-panel.test.mjs)通过 18/18，覆盖草稿、保存、回读、版本冲突、首次配置、冷却及试运行前后文件一致性。
- 分别经 Codex `boardAction`、AGY Sidecar `/api/ctl` 和 DSH `/api/braid/ctl` 调用 `routing:preview`。指定同一项目轨迹，三条入口均读取该项目的候选链，排除自身宿主，识别已使用的一个名额，未写入临时目录。真实桌面宿主尚未加载本次生成包，窗口内交互留待[阶段 08](08-performance-validation.md)实测。
- `npm run sync:ui` 再次执行返回 `Up-to-date`。首次扩展检查中工作台 W01 失败。共享工作区的阶段 05 修改更新后，单独复测该文件 21/21 通过。加入展示顺序版本冲突回归用例后，以下 11 个文件合计 134/134 通过。按本阶段约定仅执行定向测试。
- 路由核心文件的 ESLint、Prettier 和 `git diff --check` 通过。共享工作区的 `npm run lint` 仍报告阶段 05 的行长及 `trapBraidTab` 声明问题，`npm run format:check` 仍报告工作台相关改动和两份本地配置。本阶段未改动这些代码段或本地配置。

```bash
npm test -- --test-concurrency=2 \
  hosts/routing-panel.test.mjs runtime/routing.test.mjs \
  hosts/ui-guardrails.test.mjs hosts/ui-keyed-patch-and-throttle.test.mjs \
  hosts/bridge-contract.test.mjs hosts/codex-board.test.mjs \
  hosts/dsh-sidebar-http.test.mjs hosts/dsh-sidebar-pinning.test.mjs \
  hosts/sidecar-trajectory-control.test.mjs hosts/braid-board-workbench.test.mjs \
  hosts/workbench-multi-workspace-batch.test.mjs
```
