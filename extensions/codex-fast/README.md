# Codex 档位能力

[English](README_EN.md) · [安装](../README.md)

## 只复制本模块与对应 UI

仅需复制以下**两个完整目录**并保持相对布局，不需要 `shared/`、整个仓库、顶层 `pi-ui/index.ts` 或构建步骤；必要的辅助代码已随目录附带。

~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extensions
mkdir -p "$DEST/codex-fast" "$DEST/ui/codex-fast"
cp -R "$SRC/codex-fast/." "$DEST/codex-fast/"
cp -R "$SRC/pi-ui/codex-fast/." "$DEST/ui/codex-fast/"
~~~

**原生 Pi：直接加载两个入口：**

~~~sh
pi --no-extensions -e "$DEST/codex-fast/index.ts" -e "$DEST/ui/codex-fast/index.ts"
~~~

**也可由使用者自行注册原生 UI**，例如在 `$DEST/my-ui.ts` 中：

~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/codex-fast/index.ts";
export default function (pi: ExtensionAPI) {
  registerUI(pi); // 不注册或替换能力本身
}
~~~

此时加载能力入口与 `my-ui.ts`，不要再加载上述 UI 入口或整包适配器；若能力已自动发现，只补 UI 注册。能力缺少 UI 仍负责执行/校验，不支持的交互应返回不可用，不能默认同意。

加载 [pi-ui](../pi-ui/README.md) 适配器后，使用 `/fast [normal | fast | ultrafast]` 直接设置并保存档位。`/fast` 等同于 `/fast fast`。

使用 `/codex-fast` 或 `/codex_settings` 打开 Pi 标准选择菜单。选择档位即保存；取消不修改配置。

Pi 1.5.2 提供 SDK、`pi-tui`、`typebox`，这两个目录运行不需要复制本仓库的 `node_modules`。认证、模型与能力配置仍由使用者自行设置，复制源码不代表零配置。保持上述目录名和相对层级，改变布局须自行调整导入。

## 配置与接口

能力独立于 UI，负责配置校验、旧 `fast`/`ultrafast` 布尔值迁移、原子保存与 provider 请求的 `service_tier` 映射。缺省为 normal；不会改变不适用的 provider。使用自己的认证与模型，不需要作者的配置。

`codex-fast.json` 位于当前 Pi agent 目录，新配置形如 `{"level":"fast"}`，支持 normal / fast / ultrafast。仅处理 provider=openai-codex、api=openai-codex-responses 且载荷为非数组对象的请求：normal 不修改载荷（也不移除已有 service_tier）；fast 使用 priority；ultrafast 仅在模型 ID 以 `astra` 结尾（区分大小写，如 gpt-6-astra）时使用 ultrafast，其他模型回退 priority。显示始终反映配置档位。

通过 `getCapability<CodexFastService>(pi, CODEX_FAST_CAPABILITY)` 发现服务：

配置文件仅在扩展启动时读取。设置档位立即更新当前进程并保存为以后启动的默认值，不影响其他已运行进程的显示或请求；多个窗口保存时，最后一次成功保存决定下次启动的默认值。

- `getConfig()` 返回当前进程状态的独立快照，不重读配置文件。
- `levels` 提供不可变的支持档位列表。
- `setLevel(unknown)` 校验并原子保存，返回独立状态；无效档位抛出 `invalid-level`，保存失败不更新已提交内存状态。
- 成功保存发布 `codex-fast:changed` 的 `{level}` 事实。
- 可选的 `applyLevel` 只更新当前进程的档位，不写配置，也不发布保存事件。

## 进程内调用示例

~~~ts
import { getCapability } from "/path/to/my-extensions/codex-fast/capabilities.ts";
import { CODEX_FAST_CAPABILITY, CODEX_FAST_CHANGED, type CodexFastService } from "/path/to/my-extensions/codex-fast/api.ts";
const service = getCapability<CodexFastService>(pi, CODEX_FAST_CAPABILITY); // "codex-fast"
if (service) {
  const choices = service.levels;
  const current = service.getConfig(); // {level}，当前进程状态
  const committed = service.setLevel("fast"); // 权威校验，可能抛错
}
const unsubscribe = pi.events.on(CODEX_FAST_CHANGED, config => {
  // config 为 {level}；更新界面，不在这里写配置。
});
~~~

这些函数和事件仅在同一 Pi 进程内可用。使用时发现服务以容忍加载顺序；缺失就是不可用。适配器销毁时移除监听。
