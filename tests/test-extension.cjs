// pi-quiet 扩展测试：原生 TS 加载 index.ts + 假 TUI/组件树，验证 /pq 面板与显示层过滤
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
	const { AssistantMessageComponent, ToolExecutionComponent } = ca;

	const fakeTheme = {
		fg: (_token, text) => text,
		bg: (_token, text) => text,
		bold: (text) => text,
		style: (text) => text,
	};

	const assistant = (hideCalls) => {
		const c = Object.create(AssistantMessageComponent.prototype);
		c.setHideThinkingBlock = (hide) => hideCalls.push(hide);
		return c;
	};
	const tool = (expandedCalls) => {
		const c = Object.create(ToolExecutionComponent.prototype);
		c.setExpanded = (e) => expandedCalls.push(e);
		return c;
	};

	// 搭一个最小世界：fakeTui.children → documentContainer(header/loaded/chat) → chat 子组件
	const a1Hide = [];
	const a2Hide = [];
	const expanded = [];
	const a1 = assistant(a1Hide);
	const a2 = assistant(a2Hide);
	const t1 = tool(expanded);
	const t2 = tool(expanded);
	const t3 = tool(expanded);

	const header = new Container();
	const loaded = new Container();
	const chat = new Container();
	for (const c of [a1, t1, a2, t2, t3]) chat.addChild(c);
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
		panel: undefined,
		panelOptions: undefined,
		doneCalls: [],
		customCalls: 0,
		expanded: false,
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
			return { hideThinkingBlock: true };
		},
	};

	mod.default(pi);

	// 1. 注册
	check("注册 /pq 命令", commands.has("pq"));
	check("注册 session_start 事件", events.has("session_start") && events.get("session_start").length === 1);

	// 2. session_start：初始读取 hideThinkingBlock=true → 思考块隐藏且清空标签；工具保持显示
	await events.get("session_start")[0]({ type: "session_start" }, ctx);
	check("widget key 为 pi-quiet", ui.widgets.has("pi-quiet"));
	check("初始隐藏思考：标签置空", ui.labels.at(-1) === "");
	check("初始隐藏思考：已有 assistant 组件打补丁", a1Hide.at(-1) === true && a2Hide.at(-1) === true);
	check("初始工具保持显示", chat.children.length === 5);

	// 3. 打开面板：overlay + 右上角 + 初始勾选状态
	await commands.get("pq").handler("", ctx);
	const panel = ui.panel;
	check("面板以 overlay 打开", ui.panelOptions?.overlay === true && ui.panelOptions?.overlayOptions?.anchor === "top-right");
	let lines = panel.render(40);
	check("面板行宽 40", lines.every((l) => visibleWidth(l) === 40), lines.map((l) => visibleWidth(l)).join(","));
	check("面板显示工具已勾选/思考未勾选", lines[1].includes("[x] 工具调用与结果") && lines[2].includes("[ ] 思考块"));

	// 4. 取消工具：已渲染的工具行立刻消失
	panel.handleInput(" ");
	check("取消工具后工具行被摘掉", chat.children.length === 2 && chat.children[0] === a1 && chat.children[1] === a2);
	check("面板同步显示未勾选", panel.render(40)[1].includes("[ ] 工具调用与结果"));

	// 5. 隐藏期间新产生的工具行：逐帧扫描自动摘掉
	const t4 = tool(expanded);
	chat.addChild(t4);
	ui.widgets.get("pi-quiet").render(80);
	check("逐帧扫描摘掉新工具行", !chat.children.includes(t4) && chat.children.length === 2);

	// 6. 勾回工具：按原位置插回（含隐藏期间新增的 t4），并在展开状态变化时同步 setExpanded
	ui.expanded = true;
	const rendersBeforeRestore = renders;
	panel.handleInput(" ");
	const expected = [a1, t1, a2, t2, t3, t4];
	check(
		"勾回工具按原位置插回",
		chat.children.length === expected.length && expected.every((c, i) => chat.children[i] === c),
		chat.children.map((c) => expected.indexOf(c)).join(","),
	);
	check("展开状态变化时对恢复的工具行调用 setExpanded(true)", expanded.length === 4 && expanded.every((e) => e === true));
	check("恢复触发 requestRender", renders > rendersBeforeRestore);

	// 7. 切换思考块：勾上 → 标签恢复默认（undefined）、已有组件取消隐藏
	panel.handleInput("\x1b[B");
	panel.handleInput(" ");
	check("勾选思考后标签恢复默认", ui.labels.at(-1) === undefined);
	check("已有 assistant 组件显示思考", a1Hide.at(-1) === false && a2Hide.at(-1) === false);
	check("面板显示思考已勾选", panel.render(40)[2].includes("[x] 思考块"));

	// 8. 新 assistant 组件出现时自动打补丁（当前显示思考）
	const a3Hide = [];
	const a3 = assistant(a3Hide);
	chat.addChild(a3);
	ui.widgets.get("pi-quiet").render(80);
	check("新 assistant 组件按当前状态打补丁", a3Hide.at(-1) === false);

	// 9. 再取消思考：清空标签、全部已有组件重新隐藏
	panel.handleInput(" ");
	check("取消思考后标签置空", ui.labels.at(-1) === "");
	check("已有 assistant 组件重新隐藏", a1Hide.at(-1) === true && a2Hide.at(-1) === true && a3Hide.at(-1) === true);
	check("面板显示思考未勾选", panel.render(40)[2].includes("[ ] 思考块"));

	// 9.1 持久化：每次切换后写入偏好文件
	const prefsPath = path.join(tmpAgentDir, "pi-quiet.json");
	const savedPrefs = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
	check("切换后写入偏好文件", savedPrefs.showTools === true && savedPrefs.showThinking === false, JSON.stringify(savedPrefs));

	// 10. Esc 关闭面板
	panel.handleInput("\x1b");
	check("Esc 调用 done(undefined)", ui.doneCalls.length === 1 && ui.doneCalls[0] === undefined);

	// 11. 非 tui 模式：命令给出错误提示，不打开面板
	const beforeCustom = ui.customCalls;
	await commands.get("pq").handler("", { mode: "print", ui });
	check(
		"非 tui 模式提示错误",
		ui.customCalls === beforeCustom && ui.notifications.at(-1)?.type === "error",
	);

	// 12. 找不到对话容器：切换给出警告
	const state = new mod.TranscriptVisibility();
	state.attach({ children: [], requestRender() {} });
	const notices = [];
	state.setToolsVisible({ ui: { notify: (message, type) => notices.push({ message, type }), getToolsExpanded: () => false } }, false);
	check("找不到对话容器时警告", notices.length === 1 && notices[0].message.includes("未找到对话容器"));

	// 13. getChatContainer：结构不符返回 undefined
	check("getChatContainer 空结构返回 undefined", mod.getChatContainer({ children: [] }) === undefined);
	check("getChatContainer 命中 chatContainer", mod.getChatContainer(fakeTui) === chat);

	// 14. 新会话实例按文件恢复：showTools=false 时开头就摘掉工具行，showThinking=true 覆盖 hideThinkingBlock=true
	fs.writeFileSync(prefsPath, JSON.stringify({ showTools: false, showThinking: true }));
	const a4Hide = [];
	const a4 = assistant(a4Hide);
	const t5 = tool(expanded);
	const chat2 = new Container();
	chat2.addChild(a4);
	chat2.addChild(t5);
	const doc2 = new Container();
	doc2.addChild(new Container());
	doc2.addChild(new Container());
	doc2.addChild(chat2);
	const fakeTui2 = { children: [doc2], requestRender() {} };
	const ui2 = {
		labels: [],
		notifications: [],
		widgets: new Map(),
		setHiddenThinkingLabel(label) {
			this.labels.push(label);
		},
		getToolsExpanded: () => false,
		notify(message, type) {
			this.notifications.push({ message, type });
		},
		setWidget(key, content) {
			this.widgets.set(key, typeof content === "function" ? content(fakeTui2, fakeTheme) : content);
		},
		custom() {},
	};
	const events2 = new Map();
	mod.default({
		on(event, handler) {
			const list = events2.get(event) ?? [];
			list.push(handler);
			events2.set(event, list);
		},
		registerCommand() {},
		getSettings() {
			return { hideThinkingBlock: true };
		},
	});
	await events2.get("session_start")[0]({ type: "session_start" }, { mode: "tui", ui: ui2 });
	check("新会话恢复工具隐藏（保留 assistant，摘掉工具行）", chat2.children.length === 1 && chat2.children[0] === a4);
	check("新会话恢复思考显示（覆盖 hideThinkingBlock）", ui2.labels.at(-1) === undefined && a4Hide.at(-1) === false);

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
