## [0.0.4] - 2026-12-22

- `description` 与 `keywords` 补英文关键词，方便英文词搜到（hide thinking block / tool calls / display filter）

## [0.0.3] - 2026-12-17

- `/pq` 面板升级为二级菜单，分类照 pi-chat-helper：提问、思考、工具调用与结果、过程、回答、压缩、上下文
- 「工具调用与结果」行按回车进工具名子菜单：全部 + 按工具名多选，按 内置 → MCP → 扩展包 → 未识别 分组，「全部」一键全选/全不选
- 过程/回答按 `stopReason === "toolUse"` 区分；流式消息分类翻转时逐帧自动跟随摘掉/放回
- 勾选写入 `~/.pi/agent/pi-quiet.json` 的 v2 格式（`filters` + `toolExcluded`），切会话与重启沿用；旧版 `{ showTools, showThinking }` 自动迁移
- 首次无偏好文件时仍回落到 `hideThinkingBlock` 设置
- 错误提示行与审批浮层不可靠识别，未纳入过滤

## [0.0.2] - 未发布

- `/pq` 的勾选写入 `~/.pi/agent/pi-quiet.json`（跟随 `PI_CODING_AGENT_DIR`），切会话与重启后沿用上次选择
- 首次没有偏好文件时仍回落到 `hideThinkingBlock` 设置

## [0.0.1] - 2026-12-17

- 首个版本：`/pq` 打开「对话显示」勾选面板，切换当前对话里「工具调用与结果」和「思考块」的显示/隐藏
- 纯显示层过滤：不改 session 数据、不动 agent 循环和模型上下文，勾选后立刻作用于当前对话
- 思考块隐藏时整段不渲染（含空行，不留 `Thinking...` 标签）；工具行摘除后恢复时按原位置插回
- 每帧扫描对话容器，兜住流式新增与 transcript 重建；初始状态读取 `hideThinkingBlock` 设置
