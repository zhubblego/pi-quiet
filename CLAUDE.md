# pi-quiet 项目说明

pi coding agent 扩展包：`/pq` 勾选隐藏/显示当前对话里的工具调用与思考块（纯显示层过滤）。

## 结构

- `index.ts`：唯一入口。默认导出扩展工厂；同时导出 `TranscriptVisibility`、`VisibilityPanel`、`getChatContainer` 供测试使用
- `tests/test-extension.cjs`：纯 node 测试（jiti 实载 `index.ts` + 假 TUI/组件树）
- `README.md`、`CHANGELOG.md`、`LICENSE`、`package.json`（`pi.extensions` 指向 `./index.ts`）
- `ROADMAP.md`：只本地维护，不入库

## 约束

- 只做显示层隐藏：不改 session 数据、不动 agent 循环与模型上下文
- 命令名固定 `/pq`，widget key 固定 `pi-quiet`
- 类型只用可擦除 TS 语法（无 enum/namespace/参数属性）；不加新依赖
- 改完跑：`npm test`，以及 `node <pi 源码目录>/node_modules/typescript/bin/tsc -p tsconfig.json`

## 发布规则（参考 pi-chat-helper）

1. 改 `package.json` 版本号与 `CHANGELOG.md`，跑测试 + 类型检查
2. 确认 `files` 清单只含运行所需文件（`index.ts`、`README.md`、`CHANGELOG.md`、`LICENSE`），扫描个人路径与密钥
3. `npm pack --dry-run` / 解包核对包内容与版本
4. `npm publish`（`@zhubblego/pi-quiet`；npm 上的无 scope `pi-quiet` 已被他人占用）
5. 等 npm 自动审查后核对 `npm view @zhubblego/pi-quiet dist-tags.latest` 与 `versions`
6. 实装验证：`pi -e npm:@zhubblego/pi-quiet` 确认扩展被加载
7. git 提交（`chore: 发布 x.y.z` 等）并推送，核对远端 HEAD
