# Persistent Reasoning

[English](README_EN.md) · [扩展总览](../README.md)

启用后，在 `openai` 或 `openai-codex` 的 **GPT-6.3 Astra**（`gpt-6.3-astra`）上选择 **`max`**，代表使用 [Persistent Reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning)，不再表示固定推理强度。模型可提前完成，也可能比普通 `max` 消耗更多时间和额度。其他模型、Provider 和档位不变。

## 启用和恢复

整包已包含此插件。单独安装只需将本目录复制到 `~/.pi/agent/extensions/persistent-reasoning/`，无需 `pi-ui`。不要重复加载。也可以单次试用：

```sh
pi --no-extensions -e /path/to/repository/extensions/persistent-reasoning/index.ts --model openai/gpt-6.3-astra --thinking max
```

Pi 的档位选择、快捷键、已保存设置、Worker 和第三方 UI/RPC 仍显示和传递 `max`，没有新命令或开关。**已有的 Astra `max` 配置也会生效**，包括加载本插件的 Worker。Worker 自身的超时不变，fork 不继承父会话的计时项。

要恢复普通 `max`，用 `pi config` 禁用此扩展，或移除单独安装的入口。原生 Pi 执行 `/reload`，RPC 前端重启后端。建议开新任务；临时避开此模式可改用 `xhigh`。

## 请求与续接

- 插件只改写前台 Responses 请求，不替换 Provider。移除固定 `reasoning.effort`（包括 Pi 写入历史的强度更新），设置 `reasoning.experimental.persistent.deadline: "24h"` 并附加服务端 `clock`。SoL-Pi 后台摘要不走此改写；该模式下停止缓存预热。
- 以 `store: false` 请求加密推理，按输出顺序在本地 assistant 消息中保存重放信息。工具续接和重连复用 Pi 的工具结果与当前分支。滚动压缩后，从未完成任务的历史补回计时项与加密推理，不恢复已摘要的工具调用。会话文件可能增大，应按敏感数据保管。
- 24 小时是服务端给本轮的**上限**，包含等待工具的时间，不是每次请求重新计时。插件不主动续期，也不会让 Pi 在退出后继续运行。超时或后端拒绝请求时不静默降级。

这是 Responses API 的 **beta** 功能。已用 Pi 1.10.0 模拟两个 Provider 的 SSE 工具续接和 Codex WebSocket 断线重放。压缩会改写输入前缀，服务端可能忽略重放的加密推理（`prefix_mismatch`）。未用真实账号确认 Codex 接口可用性或压缩后服务端是否沿用原截止时间。实际以服务端返回的 `reasoning_deadline.deadline` 为准。
