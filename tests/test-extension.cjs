// pi-quiet 扩展测试：原生 TS 加载 index.ts + 假 TUI/组件树，验证 /pq 二级菜单面板、分类过滤与持久化
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// 测试不碰真实 ~/.pi/agent：把偏好文件指到临时目录
const tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quiet-test-"));
process.env.PI_CODING_AGENT_DIR = tmpAgentDir;

let failed = 0;
const check = (label, cond, extra = "") => {
	console.log(cond ? "PASS" : "FAIL", label, cond ? "" : extra);
	if (!cond) failed++;
};

async function main() {
	const root = path.join(__dirname, "..");
	const nm = path.join(root, "node_modules");
	const tui = await import(pathToFileURL(path.join(nm, "@earendil-works/pi-tui/dist/index.js")).href);
	const ca = await import(pathToFileURL(path.join(nm, "@earendil-works/pi-coding-agent/dist/index.js")).href);
	const mod = await import(pathToFileURL(path.join(root, "index.ts")).href);
	const { Container, visibleWidth } = tui;
	const {
		AssistantMessageComponent,
		BashExecutionComponent,
		CompactionSummaryMessageComponent,
		CustomMessageComponent,
		ToolExecutionComponent,
		UserMessageComponent,
	} = ca;

	const fakeTheme = {
		fg: (_token, text) => text,
		bg: (_token, text) => text,
		bold: (text) => text,
		style: (text) => text,
	};

	const prefsPath = path.join(tmpAgentDir, "pi-quiet.json");
	const stripAnsi = (line) => line.replace(new RegExp("\\u001b\\[[0-9;]*m", "g"), "");
	const writeRawPrefs = (data) => fs.writeFileSync(prefsPath, JSON.stringify(data, null, 2));
	const removePrefs = () => fs.rmSync(prefsPath, { force: true });
	const readJsonPrefs = () => JSON.parse(fs.readFileSync(prefsPath, "utf8"));

	const assistant = (stopReason = "stop") => {
		const c = Object.create(AssistantMessageComponent.prototype);
		c.hideCalls = [];
		c.lastMessage = { stopReason };
		c.setHideThinkingBlock = (hide) => c.hideCalls.push(hide);
		return c;
	};
	const tool = (name) => {
		const c = Object.create(ToolExecutionComponent.prototype);
		c.toolName = name;
		c.expandedCalls = [];
		c.setExpanded = (e) => c.expandedCalls.push(e);
		return c;
	};
	const user = () => Object.create(UserMessageComponent.prototype);
	const compaction = () => Object.create(CompactionSummaryMessageComponent.prototype);
	const contextEntry = () => Object.create(CustomMessageComponent.prototype);
	const bashRow = () => {
		const c = Object.create(BashExecutionComponent.prototype);
		c.expandedCalls = [];
		c.setExpanded = (e) => c.expandedCalls.push(e);
		return c;
	};

	// 搭一个最小世界：fakeTui.children → documentContainer(header/loaded/chat) → chat 子组件
	const makeHarness = ({ children = [], hideThinkingBlock = true, getAllTools = () => [] } = {}) => {
		const header = new Container();
		const loaded = new Container();
		const chat = new Container();
		for (const c of children) chat.addChild(c);
		const doc = new Container();
		doc.addChild(header);
		doc.addChild(loaded);
		doc.addChild(chat);
		let renders = 0;
		const fakeTui = {
			children: [doc],
			requestRender() {
				renders++;
			},
		};
		const ui = {
			labels: [],
			notifications: [],
			widgets: new Map(),
			expanded: false,
			panel: undefined,
			panelOptions: undefined,
			doneCalls: [],
			customCalls: 0,
			setHiddenThinkingLabel(label) {
				ui.labels.push(label);
			},
			getToolsExpanded() {
				return ui.expanded;
			},
			notify(message, type) {
				ui.notifications.push({ message, type });
			},
			setWidget(key, content) {
				const component = typeof content === "function" ? content(fakeTui, fakeTheme) : content;
				ui.widgets.set(key, component);
			},
			custom(factory, options) {
				ui.customCalls++;
				ui.panelOptions = options;
				ui.panel = factory(fakeTui, fakeTheme, {}, (value) => ui.doneCalls.push(value));
				return Promise.resolve();
			},
		};
		const ctx = { mode: "tui", ui };
		const events = new Map();
		const commands = new Map();
		const pi = {
			on(event, handler) {
				const list = events.get(event) ?? [];
				list.push(handler);
				events.set(event, list);
			},
			registerCommand(name, options) {
				commands.set(name, options);
			},
			getSettings() {
				return { hideThinkingBlock };
			},
			getAllTools,
		};
		mod.default(pi);
		const start = () => events.get("session_start")[0]({ type: "session_start" }, ctx);
		const openPanel = async () => {
			await commands.get("pq").handler("", ctx);
			return ui.panel;
		};
		const tick = () => ui.widgets.get("pi-quiet").render(80);
		return { chat, fakeTui, ui, ctx, pi, start, openPanel, tick, renders: () => renders };
	};

	// 主世界：一条完整的对话，含各类行
	const a1 = assistant("stop"); // 回答
	const t1 = tool("read");
	const a2 = assistant("toolUse"); // 过程
	const bash1 = bashRow();
	const a3 = user();
	const compact1 = compaction();
	const ctx1 = contextEntry();
	const t2 = tool("mcp__srv__search");
	const w = makeHarness({ children: [a1, t1, a2, bash1, a3, compact1, ctx1, t2] });
	const { chat, ui } = w;

	// 1. 注册
	check("注册 /pq 命令", w.pi && ui.customCalls === 0);
	await w.start();
	check("session_start 注册 pi-quiet widget", ui.widgets.has("pi-quiet"));

	// 2. 初始：无偏好文件 → 读 hideThinkingBlock=true → 思考隐藏，其它全显示
	check("初始隐藏思考：标签置空", ui.labels.at(-1) === "");
	check("初始隐藏思考：assistant 打补丁", a1.hideCalls.at(-1) === true && a2.hideCalls.at(-1) === true);
	check("初始其余类型全部显示", chat.children.length === 8);

	// 3. 面板主菜单：7 个分组 + 工具行带子菜单箭头
	let panel = await w.openPanel();
	check("面板以 overlay 打开", ui.panelOptions?.overlay === true && ui.panelOptions?.overlayOptions?.anchor === "top-right");
	let lines = panel.render(40);
	check("面板行宽 40", lines.every((l) => visibleWidth(l) === 40), lines.map((l) => visibleWidth(l)).join(","));
	const mainRows = lines.slice(1, 8).map(stripAnsi);
	check(
		"主菜单 7 行顺序与勾选",
		mainRows[0].includes("[x] 提问") &&
			mainRows[1].includes("[ ] 思考") &&
			mainRows[2].includes("[x] 工具调用与结果") &&
			mainRows[2].includes("▸") &&
			mainRows[3].includes("[x] 过程") &&
			mainRows[4].includes("[x] 回答") &&
			mainRows[5].includes("[x] 压缩") &&
			mainRows[6].includes("[x] 上下文"),
		mainRows.join("|"),
	);

	// 4. 取消「工具调用与结果」：工具行 + bash 行立刻消失
	panel.handleInput("\x1b[B"); // ↓ 思考
	panel.handleInput("\x1b[B"); // ↓ 工具
	panel.handleInput(" ");
	check(
		"取消工具后工具行与 bash 行被摘掉",
		chat.children.length === 5 && !chat.children.includes(t1) && !chat.children.includes(bash1) && !chat.children.includes(t2),
		chat.children.length,
	);

	// 5. 隐藏期间新产生的工具行：逐帧扫描自动摘掉
	const t3 = tool("edit");
	chat.addChild(t3);
	w.tick();
	check("逐帧扫描摘掉新工具行", !chat.children.includes(t3));

	// 6. 勾回工具：按原位置插回（含隐藏期间新增的 t3），展开状态变化时同步 setExpanded
	ui.expanded = true;
	const rendersBeforeRestore = w.renders();
	panel.handleInput(" ");
	const expectedOrder = [a1, t1, a2, bash1, a3, compact1, ctx1, t2, t3];
	check(
		"勾回工具按原位置插回",
		chat.children.length === expectedOrder.length && expectedOrder.every((c, i) => chat.children[i] === c),
		chat.children.map((c) => expectedOrder.indexOf(c)).join(","),
	);
	check("展开状态变化时调用 setExpanded(true)", t1.expandedCalls.at(-1) === true && t3.expandedCalls.at(-1) === true);
	check("恢复触发 requestRender", w.renders() > rendersBeforeRestore);

	// 7. 子菜单：光标在「工具」行按回车进入；列出本会话出现过的工具名并按组展示
	panel.handleInput("\r");
	lines = panel.render(40);
	check("进入工具子菜单", lines[0].includes("工具") && lines.some((l) => l.includes("全部")));
	const toolRows = lines.map(stripAnsi);
	check(
		"子菜单列出所有出现过的工具名",
		toolRows.some((l) => l.includes("[x] read")) &&
			toolRows.some((l) => l.includes("[x] edit")) &&
			toolRows.some((l) => l.includes("[x] mcp__srv__search")) &&
			toolRows.some((l) => l.includes("MCP: srv")),
		toolRows.join("|"),
	);

	// 8. 子菜单里取消单个工具：只有该工具的行走掉（光标默认在「全部」，下移 1 个是 MCP 组的第一个工具）
	panel.handleInput("\x1b[B");
	panel.handleInput(" ");
	check("排除单个工具只隐藏该工具行", !chat.children.includes(t2) && chat.children.includes(t1) && chat.children.includes(t3));
	check("排除单个工具后其它类型不受影响", chat.children.length === 8);
	panel.handleInput(" ");
	check("取消排除后工具行插回", chat.children.includes(t2) && chat.children.length === 9);

	// 9. 「全部」行：再点一次切回全部隐藏，再点恢复
	panel.handleInput("k"); // ↑ 回到「全部」
	panel.handleInput(" ");
	check("「全部」取消勾选隐藏所有工具行", !chat.children.includes(t1) && !chat.children.includes(t3) && !chat.children.includes(t2));
	check("「全部」取消勾选不影响 bash/其它类型", chat.children.includes(bash1));
	panel.handleInput(" ");
	check("「全部」重新勾选恢复所有工具行", chat.children.includes(t1) && chat.children.includes(t3) && chat.children.includes(t2));

	// 10. Esc 从子菜单返回主菜单，再 Esc 关闭
	panel.handleInput("\x1b");
	check("Esc 返回主菜单", panel.render(40)[0].includes("对话显示"));
	panel.handleInput("\x1b");
	check("再按 Esc 调用 done(undefined)", ui.doneCalls.length === 1 && ui.doneCalls[0] === undefined);

	// 11. 其它分组：切换后走同一套 scan
	panel = await w.openPanel();
	for (const [index, label] of [
		[0, "提问"],
		[3, "过程"],
		[4, "回答"],
		[5, "压缩"],
		[6, "上下文"],
	]) {
		for (let i = 0; i < index; i++) panel.handleInput("\x1b[B");
		panel.handleInput(" ");
		const hiddenTarget = {
			提问: a3,
			过程: a2,
			回答: a1,
			压缩: compact1,
			上下文: ctx1,
		}[label];
		check(`取消「${label}」隐藏对应行`, !chat.children.includes(hiddenTarget));
		panel.handleInput(" ");
		check(`勾回「${label}」恢复对应行`, chat.children.includes(hiddenTarget));
		// 光标回到第一行
		for (let i = 0; i < index; i++) panel.handleInput("k");
	}
	panel.handleInput("\x1b");

	// 12. 思考分组：初始未勾（hideThinkingBlock=true）；勾上 → 标签恢复默认、组件显示思考；再取消 → 标签置空、组件隐藏思考
	panel = await w.openPanel();
	panel.handleInput("\x1b[B"); // ↓ 思考
	panel.handleInput(" ");
	check("勾上思考：标签恢复默认", ui.labels.at(-1) === undefined);
	check("勾上思考：已有 assistant 组件显示思考", a1.hideCalls.at(-1) === false && a2.hideCalls.at(-1) === false);
	panel.handleInput(" ");
	check("取消思考：标签置空", ui.labels.at(-1) === "");
	check("取消思考：已有 assistant 组件隐藏思考", a1.hideCalls.at(-1) === true && a2.hideCalls.at(-1) === true);
	panel.handleInput("\x1b");

	// 13. 过程↔回答 分类翻转：隐藏「回答」时 pending 的 assistant 先被藏，stopReason 变 toolUse 后按「过程」放出来
	panel = await w.openPanel();
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[B"); // ↓ 回答
	panel.handleInput(" ");
	check("隐藏「回答」摘掉 stopReason=stop 的 assistant", !chat.children.includes(a1));
	check("隐藏「回答」保留 stopReason=toolUse 的 assistant", chat.children.includes(a2));
	const a4 = assistant("pending");
	chat.addChild(a4);
	w.tick();
	check("pending 的 assistant 先按「回答」隐藏", !chat.children.includes(a4));
	a4.lastMessage = { stopReason: "toolUse" };
	w.tick();
	check("stopReason 变 toolUse 后按「过程」恢复显示", chat.children.includes(a4));
	a4.lastMessage = { stopReason: "stop" };
	w.tick();
	check("stopReason 变回 stop 后再次按「回答」隐藏", !chat.children.includes(a4));
	chat.removeChild(a4);
	panel.handleInput(" "); // 勾回回答
	panel.handleInput("\x1b");

	// 14. 持久化：每次切换写入 v2 偏好文件
	const saved = readJsonPrefs();
	check(
		"偏好文件写入 version=2 + filters + toolExcluded",
		saved.version === 2 &&
			typeof saved.filters === "object" &&
			saved.filters.thinking === false &&
			saved.filters.tools === true &&
			saved.filters.answer === true &&
			Array.isArray(saved.toolExcluded) &&
			saved.toolExcluded.length === 0,
		JSON.stringify(saved),
	);

	// 15. 工具名黑名单落盘后新会话恢复：只藏被排除的工具
	writeRawPrefs({
		version: 2,
		filters: { user: true, thinking: true, tools: true, text: true, answer: true, compact: true, context: true },
		toolExcluded: ["read"],
	});
	const w2t1 = tool("read");
	const w2t2 = tool("edit");
	const w2a1 = assistant("stop");
	const w2 = makeHarness({ children: [w2a1, w2t1, w2t2] });
	await w2.start();
	check("新会话恢复工具黑名单：read 隐藏、edit 保留", !w2.chat.children.includes(w2t1) && w2.chat.children.includes(w2t2));

	// 16. 旧版 v1 偏好文件迁移：showTools/showThinking → filters.tools/filters.thinking
	writeRawPrefs({ showTools: false, showThinking: true });
	const w3t1 = tool("read");
	const w3a1 = assistant("stop");
	const w3 = makeHarness({ children: [w3a1, w3t1] });
	await w3.start();
	check("v1 偏好迁移：工具隐藏", !w3.chat.children.includes(w3t1));
	check("v1 偏好迁移：思考显示覆盖 hideThinkingBlock", w3.ui.labels.at(-1) === undefined && w3a1.hideCalls.at(-1) === false);

	// 17. 偏好文件损坏：回落到 hideThinkingBlock 设置，不崩
	fs.writeFileSync(prefsPath, "{ not json");
	const w4a1 = assistant("stop");
	const w4 = makeHarness({ children: [w4a1], hideThinkingBlock: true });
	await w4.start();
	check("偏好文件损坏回落 hideThinkingBlock", w4.ui.labels.at(-1) === "" && w4a1.hideCalls.at(-1) === true);
	removePrefs();

	// 18. 工具来源分组：内置 → MCP → 扩展包 → 未识别
	const originOf = (name) => mod.groupToolNames([name], () => ({ kind: "builtin", label: "内置" }))[0].label;
	check("内置工具归「内置」组", originOf("read") === "内置");
	const groups = mod.groupToolNames(
		["ask_user_question", "mcp__weknora__search", "read", "bash", "weird"],
		(name) => {
			if (name === "read" || name === "bash") return { kind: "builtin", label: "内置" };
			if (name === "ask_user_question") return { kind: "package", label: "npm:@juicesharp/rpiv-ask-user-question" };
			return { kind: "unknown", label: "未识别" };
		},
	);
	check(
		"工具分组顺序与标签",
		groups[0].label === "内置" &&
			groups[1].label === "MCP: weknora" &&
			groups[2].label === "npm:@juicesharp/rpiv-ask-user-question" &&
			groups[3].label === "未识别" &&
			groups[0].names.join(",") === "read,bash" &&
			groups[1].names[0] === "mcp__weknora__search" &&
			groups[2].names[0] === "ask_user_question" &&
			groups[3].names[0] === "weird",
		JSON.stringify(groups),
	);

	// 19. 面板用 pi.getAllTools() 的 sourceInfo 标出内置/扩展包分组
	const w5t1 = tool("read");
	const w5t2 = tool("ask_user_question");
	const w5t3 = tool("mystery");
	const w5 = makeHarness({
		children: [w5t1, w5t2, w5t3],
		getAllTools: () => [
			{ name: "read", sourceInfo: { path: "builtin:read", source: "builtin", scope: "user", origin: "top-level" } },
			{ name: "ask_user_question", sourceInfo: { path: "/x/ask.ts", source: "npm:@juicesharp/rpiv-ask-user-question", scope: "user", origin: "package" } },
		],
	});
	await w5.start();
	const w5panel = await w5.openPanel();
	for (let i = 0; i < 2; i++) w5panel.handleInput("\x1b[B");
	w5panel.handleInput("\r");
	const w5lines = w5panel.render(40).map(stripAnsi);
	check(
		"子菜单按来源分组显示",
		w5lines.some((l) => l.includes("内置")) &&
			w5lines.some((l) => l.includes("npm:@juicesharp")) &&
			w5lines.some((l) => l.includes("未识别")),
		w5lines.join("|"),
	);

	// 20. 非 tui 模式：命令给出错误提示，不打开面板
	const ev = new Map();
	const cmd = new Map();
	mod.default({
		on: (event, handler) => ev.set(event, handler),
		registerCommand: (name, options) => cmd.set(name, options),
		getSettings: () => ({}),
		getAllTools: () => [],
	});
	const beforePrintCustom = w5.ui.customCalls;
	await cmd.get("pq").handler("", { mode: "print", ui: w5.ui });
	check("非 tui 模式提示错误", w5.ui.customCalls === beforePrintCustom && w5.ui.notifications.at(-1)?.type === "error");

	// 21. 找不到对话容器：切换给出警告
	const bareState = new mod.TranscriptVisibility();
	bareState.attach({ children: [], requestRender() {} });
	const notices = [];
	bareState.setFilter(
		{ ui: { notify: (message, type) => notices.push({ message, type }), getToolsExpanded: () => false, setHiddenThinkingLabel() {} } },
		"tools",
		false,
	);
	check("找不到对话容器时警告", notices.length === 1 && notices[0].message.includes("未找到对话容器"));

	// 22. getChatContainer
	check("getChatContainer 空结构返回 undefined", mod.getChatContainer({ children: [] }) === undefined);
	check("getChatContainer 命中 chatContainer", mod.getChatContainer(w.fakeTui) === chat);

	if (failed > 0) {
		console.error(`\n${failed} 项失败`);
		process.exitCode = 1;
	} else {
		console.log("\n全部通过");
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
