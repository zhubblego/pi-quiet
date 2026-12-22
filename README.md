# pi-quiet

pi coding agent 的显示层过滤扩展：用 `/pq` 勾选，立刻隐藏/显示当前对话里的「工具调用与结果」和「思考块」。

不改 session 数据、不动 agent 循环和模型上下文——被隐藏的消息仍在会话里、照常发给模型，只是不渲染。

## 使用

```text
/pq
```

右上角浮动面板：

```text
┌─ 对话显示 ────────────────────────────┐
│ [x] 工具调用与结果                     │
│ [ ] 思考块                             │
├───────────────────────────────────────┤
│ 空格/回车 切换 · ↑↓ 选择 · q/Esc 关闭  │
└───────────────────────────────────────┘
```

- `↑↓`（或 `k`/`j`）选行，空格/回车切换，`q`/`Esc` 关闭
- 切换立即作用于当前对话，不用重开会话；新流式产生的消息也按当前勾选状态处理
- 「思考块」不勾选时，思考内容整段不渲染（连空行和 `Thinking...` 标签都没有）；勾选时显示完整内容
- 「工具调用与结果」不勾选时整行隐藏；勾选回来时按原位置插回
- 初始状态读取 pi 的 `hideThinkingBlock` 设置（该设置开启时「思考块」默认不勾选）；首次切换后勾选写入 `~/.pi/agent/pi-quiet.json`，切会话和重启都沿用上次的选择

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
- 思考块：给每个 `AssistantMessageComponent` 包裹 `setHideThinkingBlock` 强制开关，配合 `ctx.ui.setHiddenThinkingLabel("")` 让隐藏思考不占行
- 工具行：把 `ToolExecutionComponent` 从 `chatContainer.children` 摘掉并记录前后邻居，恢复时倒序插回原位置
- 每帧在一个空 widget 的 `render()` 里幂等扫描 `chatContainer`，兜住流式新增和 transcript 重建，不依赖事件顺序

## 已知限制

- 依赖 pi interactive 模式的内部组件结构（`chatContainer` 的位置、组件类方法），pi 升级可能失效；失效时切换会提示「未找到对话容器」
- 勾选状态在扩展内存里，`/reload` 或重启后回到设置默认值
- 流式新产生的工具行可能闪现一帧（约 16ms）再被隐藏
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
