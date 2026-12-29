# MCP Policy

[简体中文](../README.md) · **English**

Choose which MCP server instructions and tool descriptions the model sees in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The plugin keeps the original text by default and uses your existing connections.

![MCP Policy with example servers](images/overview.png)

## Install

Requires DSH Web 0.4.1-alpha.1 or later. Both PTC (the default) and Native work without switching modes. As the DSH owner, run:

```sh
dsh plugin --profile web add dsh-mcp-policy --ignore-scripts
```

Reload DSH Web and open **Plugins → MCP Policy**.

## Use

If a connector tells the model to use it first, hide its server instructions. Check the tool descriptions too. You can replace a sales pitch with a short description such as “Find tools offered by connected apps.” Save and start a new chat. To undo a change, select the original text and save again.

- Hiding text does not disable a tool or block charges. Parameter descriptions, tool results and other plugins’ prompts are outside the scope of this plugin. Previous chats may still contain the original text.
- Rules apply across the DSH profile. The plugin stores your overrides in `mcp-policy.json` in the profile directory, not the original server text or credentials. Keep secrets out of custom text.
- In PTC mode, DSH displays each tool description on one line in the `run_code` SDK. The on-demand catalog shows only a first-line summary.
- If the plugin cannot verify which server owns a tool, it keeps the original description. If an on-demand tool was loaded before the plugin started or the server registered it again, load it in a new chat or call `load_tools` again.
- Tool description overrides need the execution host registry. They cannot share that slot with another plugin such as Execution Host.
- If a registered tool ID matches more than one MCP server namespace, the settings page omits that registration and its description stays unchanged. On-demand catalogs are still handled per server.
