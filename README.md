# pi-quiet

pi coding agent 的显示层过滤扩展：用 `/pq` 按消息类型勾选，立刻隐藏/显示当前对话里的提问、思考、工具调用与结果、过程、回答、压缩、上下文。

不改 session 数据、不动 agent 循环和模型上下文——被隐藏的消息仍在会话里、照常发给模型，只是不渲染。分类口径参照 pi-chat-helper。

## 使用

```text
/pq
```

右上角浮动面板（二级菜单）：

```text
┌─ 对话显示 ────────────────────────────┐
│ [x] 提问                               │
│ [ ] 思考                               │
│ [x] 工具调用与结果                   ▸ │
│ [x] 过程                               │
│ [x] 回答                               │
│ [x] 压缩                               │
│ [x] 上下文                             │
├──────────────────────────────────────┤
│ 空格 切换 · → 子菜单 · q 关闭          │
└──────────────────────────────────────┘
```

「工具调用与结果」行按回车/→ 进入工具名子菜单：

```text
┌─ 工具 ───────────────────────────────┐
│ [x] 全部                               │
│ 内置                                   │
│  [x] read                              │
│ MCP: <server>                          │
│  [x] mcp__<server>__<tool>             │
│ 未识别                                 │
│  [x] ask_user_question                 │
├──────────────────────────────────────┤
│ 空格 切换 · Esc 返回                  │
└──────────────────────────────────────┘
```

- `↑↓`（或 `k`/`j`）选行，空格切换，`→`/回车进入工具子菜单或切换，`q`/`Esc` 关闭（子菜单里 `Esc` 返主菜单）
- 切换立即作用于当前对话，不用重开会话；新流式产生的消息也按当前勾选状态处理
- 「思考」不勾选时，思考内容整段不渲染（连空行和 `Thinking...` 标签都没有）；勾选时显示完整内容
- 「过程」是带工具调用的中间叙述（`stopReason === "toolUse"`），「回答」是最终回复；两者和思考在同一条消息里，整行隐藏会连同该条的思考一起隐藏
- 「工具调用与结果」不勾选时工具行与 `!` 用户 bash 行整行隐藏；工具子菜单按工具名单独排除（`全部` 行一键全选/全不选），工具名分组：内置 → MCP → 扩展包 → 未识别
- 首次运行时初始状态读取 pi 的 `hideThinkingBlock` 设置（开启时「思考」默认不勾选）；每次切换写入 `~/.pi/agent/pi-quiet.json`（跟随 `PI_CODING_AGENT_DIR`），切会话和重启都沿用上次的选择
- 已知缺陷：错误提示行无类型标记，不纳入过滤；审批浮层不进对话历史，也不纳入

## 安装

```bash
# 已发布到 npm：
pi install npm:@zhubblego/pi-quiet
# 或从 GitHub：
pi install git:github.com/zhubblego/pi-quiet
```

新开会话生效。`pi list` 查看已装扩展包，`pi remove npm:@zhubblego/pi-quiet` 移除。

想先试用一次、不写入配置：

```bash
pi -e git:github.com/zhubblego/pi-quiet
```

运行环境要求 **Node >= 22.19**。

## 实现说明

- 通过 `ctx.ui.setWidget` 的 factory 拿到 TUI 句柄，沿 `TUI.children` → `documentContainer.children[2]` 定位 `chatContainer`
- 分类：`UserMessageComponent`→提问；`AssistantMessageComponent`→思考段（补丁）/过程或回答（按 `stopReason === "toolUse"`）；`ToolExecutionComponent`、`BashExecutionComponent`→工具；`CompactionSummaryMessageComponent`→压缩；`BranchSummaryMessageComponent`、`CustomMessageComponent`→上下文
- 思考块：给每个 `AssistantMessageComponent` 包裹 `setHideThinkingBlock` 强制开关，配合 `ctx.ui.setHiddenThinkingLabel("")` 让隐藏思考不占行
- 整行隐藏：把对应组件从 `chatContainer.children` 摘掉并记录前后邻居与顺序号，恢复时按原位置插回
- 每帧在一个空 widget 的 `render()` 里幂等扫描 `chatContainer`，兜住流式新增、`过程↔回答` 分类翻转和 transcript 重建，不依赖事件顺序
- 偏好文件 `~/.pi/agent/pi-quiet.json`：`{ version: 2, filters: {...}, toolExcluded: [...] }`，兼容旧版 `{ showTools, showThinking }` 自动迁移

## 已知限制

- 依赖 pi interactive 模式的内部组件结构（`chatContainer` 的位置、组件类方法），pi 升级可能失效；失效时切换会提示「未找到对话容器」
- 「过程」「回答」与「思考」同属一条 `AssistantMessageComponent`，整行隐藏会连该条的思考一起隐藏；要保思考只能把两者保持勾选
- 错误提示行是 ad-hoc 文本组件、审批浮层不进对话历史，两者不可靠识别，未纳入过滤
- `CustomEntryComponent` 未从 pi 导出，扩展自定义条目不纳入「上下文」过滤
- 流式新产生的消息可能闪现一帧（约 16ms）再被隐藏
- 插件隐藏思考块期间，内置 `Ctrl+T` 仍会翻转 `hideThinkingBlock` 设置并显示状态提示，但思考块视觉上保持隐藏

## 开发与测试

```bash
git clone git@github.com:zhubblego/pi-quiet.git
cd pi-quiet

# 把 pi 安装目录的依赖链进来（node_modules 已在 .gitignore），供 tsc 与测试解析类型/模块
ln -s <pi 安装目录>/node_modules node_modules

# 测试（纯 node，不需要 API key）
npm test

# 类型检查（仓库无本地 typescript；可用 pi 源码仓库里的 tsc）
node <pi 源码目录>/node_modules/typescript/bin/tsc -p tsconfig.json

# 开发加载
pi -e .
pi -ne -e .        # 只加载本仓库开发版，不叠加其它已装扩展
```

## License

MIT
