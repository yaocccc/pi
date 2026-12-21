# 自动会话命名

[English](README_EN.md)

主会话在用户消息发出后于后台按冷却窗口自动命名，不等待助手回复；不运行于 Worker。命名、模型请求和会话写入由能力负责，UI 只显示成功事实。

## 安装

复制两个完整目录并保持相对布局；已包含 helper，不需要 shared、node_modules、构建或作者的配置。Pi 提供 SDK 依赖。

~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extension
mkdir -p "$DEST/autoname" "$DEST/ui/autoname"
cp -R "$SRC/autoname/." "$DEST/autoname/"
cp -R "$SRC/pi-ui/autoname/." "$DEST/ui/autoname/"
pi --no-extensions -e "$DEST/autoname/index.ts" -e "$DEST/ui/autoname/index.ts"
~~~

也可由自己的入口注册（此时不要再单独加载 UI 入口）：
~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/autoname/index.ts";

export default function (pi: ExtensionAPI) {
  registerUI(pi);
}
~~~

仅加载能力也会命名；通知需对应适配器。此模块没有专用工具、斜杠命令或远程调用方法。

## 配置与隐私

当前 Pi agent 目录下的 autoname.json 支持以下字段；文件缺失或无法读取时使用默认值，不自动创建或改写配置文件：
~~~json
{"enabled":true,"notify":true,"cooldownSeconds":600,"model":"auto","reasoning":"minimal"}
~~~

- model="auto" 使用当前会话模型，也可指定已配置的 provider/model；未指定 provider 时尝试唯一同名模型。必须自行配置认证。
- reasoning 可选 minimal/low/medium/high/xhigh/max。
- cooldownSeconds 从当前分支最近一次命名尝试开始计时，失败也计入。冷却期间不提取对话文本、不发起新请求，也不延长冷却；到期后由下一条用户消息触发。设为 0 可关闭冷却。
- 模型自行决定是否改名，中文标题尽量不超过 10 个字。手动名称不会被覆盖，分支或轮次变化后会丢弃过期结果。
- 命名会读取当前分支上下文、调用模型并可能额外计费。notify=false 仅关闭提示，不关闭命名；要停止请求使用 enabled=false。
- 模型/认证不可用或命名失败不阻断普通对话。能力保存名称和尝试记录，不直接访问终端、toast 或编辑器。

## 命名通知

启用 `notify` 并加载 [pi-ui](../pi-ui/README.md) 适配器后，会话名保存成功时会显示 Pi 标准通知。

同进程宿主可订阅 pi:frontend-event:v1 并按 event.name="autoname.renamed" 过滤 {context,event}；使用 context 关联归属，卸载时取消订阅。事实在写入后发布，观察者异常不改变命名结果。无适配器时保留标准会话名显示；不从前端读取 autoname.json。

配置与命名边界见 [config.ts](config.ts)、[helpers.ts](helpers.ts)、[index.ts](index.ts)；通用 UI 边界见 [pi-ui](../pi-ui/README.md)。
