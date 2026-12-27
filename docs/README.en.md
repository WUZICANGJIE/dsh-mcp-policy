# MCP Policy

[简体中文](../README.md) · **English**

Choose which MCP server instructions and tool descriptions the model sees in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The plugin keeps the original text by default and uses your existing connections.

![MCP Policy with example servers](images/overview.png)

## Install

For DSH Web 0.4.0-rc.1 with the native tool registry. As the DSH owner, run:

```sh
dsh plugin --profile web add dsh-mcp-policy --ignore-scripts
```

Restart DSH, refresh the page and open **Plugins → MCP Policy**.

## Use

If a connector tells the model to use it first, hide its server instructions. Check the tool descriptions too. You can replace a sales pitch with a short description such as “Find tools offered by connected apps.” Save and start a new chat. To undo a change, select the original text and save again.

- Hiding text does not disable a tool or block charges. Parameter descriptions, tool results and other plugins’ prompts are outside the scope of this plugin. Previous chats may still contain the original text.
- Rules apply across the DSH profile. The plugin stores your overrides in `mcp-policy.json` in the profile directory, not the original server text or credentials. Keep secrets out of custom text.
- Tool description overrides need the execution host registry. They cannot share that slot with another plugin such as Execution Host. PTC mode has not been verified.
- If a registered tool ID matches more than one MCP server namespace, the settings page omits that registration and its description stays unchanged. On-demand catalogs are still handled per server.
