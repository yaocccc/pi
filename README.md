# Pi Coding Agent 配置

[English](README_EN.md)

个人 [Pi Coding Agent](https://pi.dev) 配置和可选扩展，不是通用发行版。可复用组件不要求替换你的 `~/.pi/agent`，也不需要作者的模型、认证或根目录配置。

## 开始使用

- **UI 前端**：本仓库不再包含前端；UI 改用独立维护的 [Mogu](https://github.com/yaocccc/mogu)，安装、运行与验证见其仓库。
- **安装可选能力**：按[扩展指南](extensions/README.md)安装整包，或按模块 README 复制能力与对应 UI 两个目录。已被 Pi 自动发现的源码不要再次登记。
- **保留自己的设置**：不要复制本仓库的 settings、models 或认证配置；扩展拥有本机权限，运行前审查源码。

原生 Pi 的 `/reload` 重载扩展；通过 RPC 前端使用时，扩展变更需重启后端。

加载 [persistent-reasoning](extensions/persistent-reasoning/README.md) 后，`openai` 与 `openai-codex` 上 GPT-6.3 Astra（`gpt-6.3-astra`）的 `max` 使用 Persistent Reasoning（最长 24 小时），不再是固定推理强度。`openai` 用官方托管协议；`openai-codex` 由客户端注入，需可用的 Codex 模型缓存，否则保留原生 `max`。

## 文档入口

| 需要 | 文档 |
| --- | --- |
| 安装、选择或维护扩展 | [扩展总览与模块索引](extensions/README.md) |
| 问卷、Worker、Codex Fast、SoL-Pi 等具体用法 | 扩展总览中的各模块 README；配置、协议和安全限制由对应模块说明 |
| 开发第三方 UI | [能力边界与 RPC 桥](extensions/pi-ui/README.md)及各模块协议 |
| 回归整个仓库 | [扩展完整测试](extensions/README.md#更新卸载与维护)；均先使用隔离环境与假后端 |
| 使用或修改 UI 前端 | [Mogu](https://github.com/yaocccc/mogu)（独立项目） |
| 了解 Agent 工作规则 | [工程约束](AGENTS.md)、[Worker 编排技能](extensions/worker/SKILL.md) |

根目录的 `settings.json`、`keybindings.json` 及模块配置只是个人示例；默认值和可用选项以对应指南及源码为准。工具名不等于斜杠命令，未发现的命令不要作为模型提示发送。

## 数据与安全

- 凭据、模型密钥、会话和记忆仅留在忽略的本地文件中。自定义模型建议通过环境变量引用密钥，见 [Pi 模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)。
- `.gitignore` 不保护已跟踪文件；发布前检查 `git status --short --ignored` 与 `git diff --cached`。若已泄露，清除公开内容并轮换密钥。
- Worker 路径检查不是 shell/文件系统沙箱。主 Agent 必须审核实际 diff、已有改动和验证证据，不能仅信任结果摘要。
- 自动命名和在线压缩会向模型发送上下文并可能额外计费。启用前确认接收方。
- 工具结果过滤只是启发式防护；Worker 记录与 SoL-Pi 归档可能含原始敏感数据，不等于已脱敏或加密，保留/清理规则见各模块指南。
