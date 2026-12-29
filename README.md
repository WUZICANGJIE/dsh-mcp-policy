# MCP 指令管理

**简体中文** · [English](https://github.com/WUZICANGJIE/dsh-mcp-policy/blob/main/docs/README.en.md)

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 里，决定模型能看到哪些 MCP 服务器指令和工具描述。默认保留原文，无需更换连接器或重新授权。

![MCP 指令管理，示例服务器](https://raw.githubusercontent.com/WUZICANGJIE/dsh-mcp-policy/main/docs/images/overview.png)

## 安装

需要 DSH Web 0.4.1-alpha.1 或更高版本。支持默认的 PTC 和 Native 模式，无需切换。以 DSH 所有者身份运行：

```sh
dsh plugin --profile web add dsh-mcp-policy --ignore-scripts
```

刷新 DSH 网页。打开 **插件 → MCP 指令管理**。

## 使用

如果某个连接器总要求优先使用自己，先停用它的服务器指令。再检查搜索等工具的描述，必要时改成一句用途说明，例如「查找已连接的第三方应用提供的工具」。保存后开一个新对话。要撤销，选择原文再保存。

- 隐藏文字不会禁用工具，也不会阻止付费调用。参数说明、工具返回值和其他插件的提示词不在处理范围内。旧对话可能仍包含原文。
- 规则适用于同一个 DSH profile 内的会话。插件把你的改写保存到该 profile 目录下的 `mcp-policy.json`，不保存服务器原文或授权信息。请勿在自定义文本里填写密钥。
- PTC 模式下，DSH 会把工具描述合并成一行，显示在 `run_code` 的 SDK 中。按需加载的工具在目录里只显示首行摘要。
- 无法确认工具归属时，插件保留原文。若工具在插件启动前就已按需加载，或服务器重新注册了它，请在新对话中加载，或再次调用 `load_tools`。
- 工具描述改写需要 DSH 的执行主机注册表，不能与占用同一位置的 Execution Host 插件叠加。
- 如果多个 MCP 服务器的名称都能匹配同一工具标识，插件不会猜测归属：设置页会略过这项已注册工具，保留其原始描述。按需加载目录仍按服务器分别处理。
