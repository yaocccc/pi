# Pi UI 适配器与能力边界

[English](README_EN.md) · [安装与模块索引](../README.md)

可选适配层：原生工具绘制、问卷、设置菜单、通知与刷新。整包加载 index.ts；独立复制按对应能力 README 使用 `pi-ui/<模块>/`，不依赖整包入口。不要仅复制整个 pi-ui 目录后假定它独立；整包入口仍引用兄弟能力/shared。

## 归属与进程内接口

- 能力拥有执行、权威校验、配置保存、取消、请求生命周期、历史与结构化状态；不得导入 pi-ui/pi-tui、调用 ctx.ui 或注册渲染器。
- UI 只消费接口，使用 `pi.registerToolRenderer` 附加展示，不覆盖工具或 execute。
- 各模块 capabilities.ts 的 `registerCapability/getCapability` 使用宿主事件总线 `pi:capability:discover:v1`，无模块全局 registry；按需发现，不依赖加载顺序。它是进程内方法接口。
- 各能力 frontend.ts 发布 `pi:frontend-event:v1` 的 `{context,event}` 事实；发布不判断前端身份，事实数据发布为独立、深度只读的快照，归属信封不可替换；宿主 context 保留原引用而不冻结。观察者故障不得改变业务结果。UI 决定通知/文案，设置成功事实必须在后端保存之后发布。
- shared 与 pi-ui/shared 是发现、事件、会话策略、token helper 的维护模板/兼容聚合；副本随模块分发。主会话/Worker 策略显式判断，不以 hasUI 决定业务执行。

| 能力 | 接口与职责 |
| --- | --- |
| `ask-question:v1` | [api.ts](../ask-question/api.ts)：ask/pending，能力拥有 FIFO、取消和校验 |
| `ask-question.interaction:v1` | 同上：UI 实现 supports/ask，接收问题和取消信号，返回未可信答案 |
| `worker:v1` | [api.ts](../worker/api.ts)：会话快照/历史/订阅、设置/模型/保存、停止后台批次、限量读取记录 |
| `codex-fast` | [api.ts](../codex-fast/api.ts)：支持档位/读取/保存；codex-fast:changed 为成功保存事实 |

无交互适配器时问卷返回 unavailable 与未回答问题，不伪造取消或同意。问卷 UI 管编辑器占用/关闭；Worker 只给 detached snapshots，UI 持有刷新计时器。关闭或替换会话须取消订阅、清理计时器与待处理请求，不能把旧所有者结果交给新页面。

`/worker_settings`、`/worker_stop`、`/codex-fast` 是 UI 命令，不是能力入口。第三方宿主可直接消费进程内服务，不必模拟菜单。后端权威校验与私有存储不能移到前端。Worker 的设置结构校验、错误类型和记录 DTO 归 api.ts；UI 可做结构预检，但模型有效性、思考档位和落盘仍由 saveSettings 最终复核，不导入 config.ts/settings.ts 的存储实现。

## 交互方式

- 在 TUI 中使用自定义问卷。Pi 的 RPC 模式使用标准 `select` 和 `input` 逐题收集答案。需要复核时，使用 `confirm` 显示答案摘要并确认提交。
- Worker 和 Codex 设置使用 Pi 标准菜单。通知通过 `ctx.ui.notify` 显示可读文本，不要求界面解析数据。
- `sessionActivities` 仅用于进程内查询后台活动。`readTranscript` 和 `applyLevel` 也只通过进程内能力访问。

## 扩展与验证

新增能力先定义能力自己的接口/事实，再增加 UI 适配；执行、授权和持久化仍留后端。通用开发与测试命令见[扩展总览](../README.md#更新卸载与维护)；边界调整需同时检查原生 TUI、Pi 标准 RPC 与无 UI 路径，不能仅以一套渲染快照证明兼容。
