/**
 * pi-quiet — `/pq` 打开「对话显示」二级菜单，按 chat-helper 的消息类型分组切换当前对话的显示/隐藏。
 *
 * 分组：提问、思考、工具调用与结果（回车进工具名子菜单）、过程、回答、压缩、上下文；
 * 勾选写入 `~/.pi/agent/pi-quiet.json`（跟随 `PI_CODING_AGENT_DIR`），切会话和重启沿用。
 *
 * 只在显示层隐藏：不改 session 数据、不动 agent 循环和模型上下文；勾选后立刻作用于当前对话。
 *
 * 依赖 pi interactive 模式的内部组件结构（pi 升级可能失效）：
 *   - 通过 ctx.ui.setWidget 的 factory 拿到 TUI 句柄。TUI.children 依次是 documentContainer、
 *     pendingMessages、status、widgetsAbove、editor、widgetsBelow、footer；
 *     documentContainer.children[2] 是 chatContainer（documentContainer 固定只有 header、loadedResources、chat 三个 Container）。
 *   - 分类：UserMessageComponent→提问；AssistantMessageComponent→思考段（补丁）/过程或回答（按 stopReason === "toolUse"）；
 *     ToolExecutionComponent、BashExecutionComponent→工具；CompactionSummaryMessageComponent→压缩；
 *     BranchSummaryMessageComponent、CustomMessageComponent→上下文。
 *   - 整行隐藏：把组件从 chatContainer.children 摘掉并记录前后邻居，恢复时按原位置插回；
 *     思考块：包裹 AssistantMessageComponent.setHideThinkingBlock 强制开关，并把 setHiddenThinkingLabel 设为空串。
 *   - 每帧在一个空 widget 的 render 里扫描 chatContainer，兜住流式新增、分类翻转（过程↔回答）和 transcript 重建。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomMessageComponent,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
	type Theme,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

/** 过滤分组，对应 chat-helper 的消息类型分组（错误与审批在 TUI 里不可识别，未纳入）。 */
export type FilterKey = "user" | "thinking" | "tools" | "text" | "answer" | "compact" | "context";

const FILTER_KEYS: readonly FilterKey[] = ["user", "thinking", "tools", "text", "answer", "compact", "context"];

const FILTER_LABELS: Record<FilterKey, string> = {
	user: "提问",
	thinking: "思考",
	tools: "工具调用与结果",
	text: "过程",
	answer: "回答",
	compact: "压缩",
	context: "上下文",
};

interface SavedPrefs {
	filters: Record<FilterKey, boolean>;
	toolExcluded: string[];
}

interface PrefsFile {
	version?: unknown;
	filters?: Partial<Record<FilterKey, unknown>>;
	toolExcluded?: unknown;
	showTools?: unknown;
	showThinking?: unknown;
}

/** 偏好文件：跟随 pi 的 agent 目录（PI_CODING_AGENT_DIR 可覆盖）。 */
function prefsFile(): string {
	return join(getAgentDir(), "pi-quiet.json");
}

function defaultFilters(): Record<FilterKey, boolean> {
	const filters = {} as Record<FilterKey, boolean>;
	for (const key of FILTER_KEYS) filters[key] = true;
	return filters;
}

/** 读取 /pq 上次的勾选（含 0.0.2 的 showTools/showThinking 迁移）；文件不存在或损坏时返回 undefined。 */
function readPrefs(): SavedPrefs | undefined {
	try {
		const data = JSON.parse(readFileSync(prefsFile(), "utf8")) as PrefsFile;
		if (data.filters && typeof data.filters === "object") {
			const filters = defaultFilters();
			for (const key of FILTER_KEYS) {
				const value = data.filters[key];
				if (typeof value === "boolean") filters[key] = value;
			}
			const toolExcluded = Array.isArray(data.toolExcluded)
				? data.toolExcluded.filter((name): name is string => typeof name === "string")
				: [];
			return { filters, toolExcluded };
		}
		if (typeof data.showTools === "boolean" && typeof data.showThinking === "boolean") {
			const filters = defaultFilters();
			filters.tools = data.showTools;
			filters.thinking = data.showThinking;
			return { filters, toolExcluded: [] };
		}
	} catch {
		// 首次运行没有文件
	}
	return undefined;
}

export interface ToolOrigin {
	kind: "builtin" | "mcp" | "package" | "unknown";
	label: string;
}

/** `mcp__<server>__<tool>` → “MCP: <server>”；非 MCP 工具返回 undefined。 */
export function mcpLabel(name: string): string | undefined {
	if (!name.startsWith("mcp__")) return undefined;
	const rest = name.slice(5);
	const index = rest.indexOf("__");
	return `MCP: ${index > 0 ? rest.slice(0, index) : rest}`;
}

export interface ToolGroup {
	key: string;
	label: string;
	order: number;
	names: string[];
}

/** 工具名分组：内置 → MCP → 扩展包 → 未识别（组序同 chat-helper）。 */
export function groupToolNames(names: string[], resolveOrigin: (name: string) => ToolOrigin): ToolGroup[] {
	const groups = new Map<string, ToolGroup>();
	const bucket = (key: string, label: string, order: number): ToolGroup => {
		let group = groups.get(key);
		if (!group) {
			group = { key, label, order, names: [] };
			groups.set(key, group);
		}
		return group;
	};
	for (const name of names) {
		const mcp = mcpLabel(name);
		if (mcp) {
			bucket(`mcp:${mcp}`, mcp, 1).names.push(name);
			continue;
		}
		const origin = resolveOrigin(name);
		if (origin.kind === "builtin") bucket("builtin", origin.label, 0).names.push(name);
		else if (origin.kind === "package") bucket(`pkg:${origin.label}`, origin.label, 2).names.push(name);
		else bucket("unknown", origin.label, 3).names.push(name);
	}
	return [...groups.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
}

interface HiddenRecord {
	component: Component;
	category: FilterKey;
	toolName: string | undefined;
	prev: Component | undefined;
	next: Component | undefined;
	expandedAtHide: boolean;
	order: number;
}

/** 从 TUI 顶层子组件里定位 chatContainer（documentContainer 的第 3 个 child）。 */
export function getChatContainer(root: TUI): Container | undefined {
	for (const child of root.children) {
		if (!(child instanceof Container) || child.children.length !== 3) continue;
		const [header, loaded, chat] = child.children;
		if (header instanceof Container && loaded instanceof Container && chat instanceof Container) {
			return chat;
		}
	}
	return undefined;
}

type ComponentCategory = { category: FilterKey; toolName?: string };

/** 把 chatContainer 的子组件归到过滤分组；非消息组件（Spacer、边框等）返回 undefined。 */
export function classifyComponent(component: Component): ComponentCategory | undefined {
	if (component instanceof AssistantMessageComponent) {
		// SAFETY: AssistantMessageComponent.lastMessage 在 1.10.0 的 d.ts 里标成 private，运行时字段存的是当前 AssistantMessage
		const message = (component as unknown as { lastMessage?: { stopReason?: string } }).lastMessage;
		// 与 chat-helper 同口径：toolUse = 过程，其余（含缺省）= 回答
		return { category: message?.stopReason === "toolUse" ? "text" : "answer" };
	}
	if (component instanceof UserMessageComponent || component instanceof SkillInvocationMessageComponent) {
		return { category: "user" };
	}
	if (component instanceof ToolExecutionComponent) {
		// SAFETY: ToolExecutionComponent.toolName 在 1.10.0 的 d.ts 里标成 private，构造函数里赋的是注册的工具名
		const toolName = (component as unknown as { toolName?: string }).toolName;
		return { category: "tools", toolName };
	}
	if (component instanceof BashExecutionComponent) return { category: "tools" };
	if (component instanceof CompactionSummaryMessageComponent) return { category: "compact" };
	if (component instanceof BranchSummaryMessageComponent || component instanceof CustomMessageComponent) {
		return { category: "context" };
	}
	return undefined;
}

/** 显示层过滤：持有过滤状态、已打补丁的 assistant 组件、被摘掉的组件记录。 */
export class TranscriptVisibility {
	filters: Record<FilterKey, boolean> = defaultFilters();
	toolExcluded = new Set<string>();
	private readonly knownTools: string[] = [];
	private tui: TUI | undefined;
	private ui: ExtensionUIContext | undefined;
	/** 已经包裹过 setHideThinkingBlock 的 assistant 组件。 */
	private readonly patchedAssistants = new WeakSet<AssistantMessageComponent>();
	private readonly hidden: HiddenRecord[] = [];
	private readonly hiddenSet = new WeakSet<Component>();
	/** 隐藏序号：恢复时靠它把同批恢复的兄弟按原顺序排好。 */
	private hideSeq = 0;
	private readonly restoredOrder = new WeakMap<Component, number>();

	attach(tui: TUI): void {
		this.tui = tui;
	}

	ensureTui(tui: TUI): void {
		if (!this.tui) this.tui = tui;
	}

	setUi(ui: ExtensionUIContext): void {
		this.ui = ui;
	}

	requestRender(): void {
		this.tui?.requestRender();
	}

	/** 从设置初始化开关（只在首次会话启动且没有偏好文件时调用）。 */
	init(settings: { hideThinkingBlock?: boolean }): void {
		this.filters.thinking = !settings.hideThinkingBlock;
	}

	/** 读取偏好文件（prefs 存在时覆盖默认值，工具黑名单用集合存）。 */
	restorePrefs(prefs: SavedPrefs): void {
		this.filters = { ...defaultFilters(), ...prefs.filters };
		this.toolExcluded = new Set(prefs.toolExcluded);
	}

	/** 子菜单列的工具名：本会话出现过的 + 已排除的（即使本会话没再出现也能取消勾选）。 */
	toolNames(): string[] {
		return [...new Set([...this.knownTools, ...this.toolExcluded])].sort();
	}

	private rememberTool(name: string): void {
		if (!this.knownTools.includes(name)) this.knownTools.push(name);
	}

	private chat(): Container | undefined {
		return this.tui ? getChatContainer(this.tui) : undefined;
	}

	/** 包裹 setHideThinkingBlock：插件隐藏思考块期间，内置的 ctrl+t 切换也不能把它放出来。 */
	private patchAssistant(component: AssistantMessageComponent): void {
		if (!this.patchedAssistants.has(component)) {
			const original = component.setHideThinkingBlock.bind(component);
			component.setHideThinkingBlock = (hide: boolean) => {
				original(this.filters.thinking ? hide : true);
			};
			this.patchedAssistants.add(component);
		}
		component.setHideThinkingBlock(!this.filters.thinking);
	}

	/** 当前勾选下该行是否应隐藏。 */
	private shouldHide(category: FilterKey, toolName: string | undefined): boolean {
		if (!this.filters[category]) return true;
		return category === "tools" && toolName !== undefined && this.toolExcluded.has(toolName);
	}

	/** 落盘当前勾选：切会话（扩展会重载）和重启后沿用这次的选择。 */
	private persist(ctx: ExtensionContext): void {
		try {
			mkdirSync(dirname(prefsFile()), { recursive: true });
			const prefs = {
				version: 2,
				filters: this.filters,
				toolExcluded: [...this.toolExcluded],
			};
			writeFileSync(prefsFile(), `${JSON.stringify(prefs, null, 2)}\n`, "utf8");
		} catch {
			ctx.ui.notify("pi-quiet：写入显示设置失败", "warning");
		}
	}

	/** 隐藏行当前的分类：流式 assistant 可能从「回答」翻成「过程」，恢复前要重新判定。 */
	private recordState(record: HiddenRecord): { category: FilterKey; toolName: string | undefined } {
		const info = classifyComponent(record.component);
		return info ? { category: info.category, toolName: info.toolName } : { category: record.category, toolName: record.toolName };
	}

	/** 把该恢复的隐藏行按原邻居插回；锚点全失（transcript 重建）的记录丢弃。 */
	private restoreEligible(chat: Container): boolean {
		const expanded = this.ui?.getToolsExpanded() ?? false;
		let changed = false;
		let progress = true;
		while (progress) {
			progress = false;
			for (let i = 0; i < this.hidden.length; i++) {
				const record = this.hidden[i]!;
				const current = this.recordState(record);
				if (this.shouldHide(current.category, current.toolName)) continue;
				const children = chat.children;
				let index = -1;
				if (record.prev) {
					const prevIndex = children.indexOf(record.prev);
					if (prevIndex !== -1) {
						index = prevIndex + 1;
						// 跳过早先隐藏、已恢复的兄弟（order 更小），保持原相对顺序
						while (index < children.length) {
							const order = this.restoredOrder.get(children[index]!);
							if (order === undefined || order > record.order) break;
							index++;
						}
					}
				}
				if (index === -1 && record.next) {
					const nextIndex = children.indexOf(record.next);
					if (nextIndex !== -1) index = nextIndex;
				}
				if (index === -1 && !record.prev && !record.next) index = 0;
				if (index === -1) continue;
				this.hidden.splice(i, 1);
				this.hiddenSet.delete(record.component);
				this.restoredOrder.set(record.component, record.order);
				children.splice(index, 0, record.component);
				if (record.expandedAtHide !== expanded) {
					(record.component as Component & { setExpanded?: (expanded: boolean) => void }).setExpanded?.(expanded);
				}
				changed = true;
				progress = true;
				break;
			}
		}
		// 该恢复但锚点都找不到：transcript 已重建，旧组件丢弃
		for (let i = this.hidden.length - 1; i >= 0; i--) {
			const record = this.hidden[i]!;
			const current = this.recordState(record);
			if (this.shouldHide(current.category, current.toolName)) continue;
			const children = chat.children;
			const anchored =
				(record.prev !== undefined && children.includes(record.prev)) ||
				(record.next !== undefined && children.includes(record.next));
			if (anchored) continue;
			this.hidden.splice(i, 1);
			this.hiddenSet.delete(record.component);
		}
		return changed;
	}

	/** 把当前显示/隐藏状态应用到 chatContainer 上；每帧调用，幂等。 */
	scan(): void {
		const chat = this.chat();
		if (!chat) return;

		let changed = false;
		for (const child of chat.children) {
			if (child instanceof AssistantMessageComponent && !this.patchedAssistants.has(child)) {
				this.patchAssistant(child);
				changed = true;
			}
		}
		if (this.hidden.length > 0 && this.restoreEligible(chat)) changed = true;

		// 隐藏：按当前分类逐帧兜住流式新增与分类翻转（过程↔回答由 stopReason 决定）
		for (const child of [...chat.children]) {
			if (this.hiddenSet.has(child)) continue;
			const info = classifyComponent(child);
			if (!info) continue;
			if (info.category === "tools" && info.toolName) this.rememberTool(info.toolName);
			if (!this.shouldHide(info.category, info.toolName)) continue;
			const index = chat.children.indexOf(child);
			this.hidden.push({
				component: child,
				category: info.category,
				toolName: info.toolName,
				prev: chat.children[index - 1],
				next: chat.children[index + 1],
				expandedAtHide: this.ui?.getToolsExpanded() ?? false,
				order: this.hideSeq++,
			});
			this.hiddenSet.add(child);
			chat.removeChild(child);
			changed = true;
		}

		if (changed) this.requestRender();
	}

	setFilter(ctx: ExtensionContext, key: FilterKey, visible: boolean): void {
		this.filters[key] = visible;
		this.persist(ctx);
		const chat = this.chat();
		if (key === "thinking") {
			ctx.ui.setHiddenThinkingLabel(visible ? undefined : "");
			if (chat) {
				for (const child of chat.children) {
					if (child instanceof AssistantMessageComponent) this.patchAssistant(child);
				}
			}
		} else if (!chat) {
			ctx.ui.notify("pi-quiet：未找到对话容器（pi 内部结构可能已变化）", "warning");
			return;
		}
		this.scan();
		this.requestRender();
	}

	private afterToolsChange(ctx: ExtensionContext): void {
		this.persist(ctx);
		if (!this.chat()) {
			ctx.ui.notify("pi-quiet：未找到对话容器（pi 内部结构可能已变化）", "warning");
			return;
		}
		this.scan();
		this.requestRender();
	}

	toggleTool(ctx: ExtensionContext, name: string): void {
		if (this.toolExcluded.has(name)) this.toolExcluded.delete(name);
		else this.toolExcluded.add(name);
		this.afterToolsChange(ctx);
	}

	toggleAllTools(ctx: ExtensionContext): void {
		const names = this.toolNames();
		const allIncluded = names.every((name) => !this.toolExcluded.has(name));
		for (const name of names) {
			if (allIncluded) this.toolExcluded.add(name);
			else this.toolExcluded.delete(name);
		}
		this.afterToolsChange(ctx);
	}
}

/** 空 widget：每帧被 render 一次，用作扫描 chatContainer 的钩子，不占行。 */
class FrameScan implements Component {
	private readonly state: TranscriptVisibility;

	constructor(state: TranscriptVisibility) {
		this.state = state;
	}

	invalidate(): void {}

	render(_width: number): string[] {
		this.state.scan();
		return [];
	}
}

type PanelRow =
	| { type: "filter"; key: FilterKey }
	| { type: "all" }
	| { type: "header"; label: string }
	| { type: "tool"; name: string };

/** `/pq` 的二級菜单面板：主菜单勾选过滤分组，「工具」行按回车进工具名子菜单。 */
export class VisibilityPanel implements Component {
	private view: "main" | "tools" = "main";
	private selected = 0;
	private mainSelected = 0;
	private readonly theme: Theme;
	private readonly ctx: ExtensionContext;
	private readonly state: TranscriptVisibility;
	private readonly done: (result: void) => void;
	private readonly resolveOrigin: (name: string) => ToolOrigin;

	constructor(
		theme: Theme,
		ctx: ExtensionContext,
		state: TranscriptVisibility,
		done: (result: void) => void,
		resolveOrigin: (name: string) => ToolOrigin,
	) {
		this.theme = theme;
		this.ctx = ctx;
		this.state = state;
		this.done = done;
		this.resolveOrigin = resolveOrigin;
	}

	invalidate(): void {}

	private rows(): PanelRow[] {
		if (this.view === "main") return FILTER_KEYS.map((key) => ({ type: "filter", key }));
		const rows: PanelRow[] = [{ type: "all" }];
		for (const group of groupToolNames(this.state.toolNames(), this.resolveOrigin)) {
			rows.push({ type: "header", label: group.label });
			for (const name of group.names) rows.push({ type: "tool", name });
		}
		return rows;
	}

	private selectable(rows: PanelRow[]): PanelRow[] {
		return rows.filter((row) => row.type !== "header");
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			if (this.view === "tools") {
				this.view = "main";
				this.selected = this.mainSelected;
				this.state.requestRender();
				return;
			}
			this.done(undefined);
			return;
		}
		const items = this.selectable(this.rows());
		if (matchesKey(data, "up") || data === "k") {
			this.selected = Math.max(0, this.selected - 1);
			this.state.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.selected = Math.min(items.length - 1, this.selected + 1);
			this.state.requestRender();
			return;
		}
		if (this.view === "main" && (matchesKey(data, "right") || matchesKey(data, "return"))) {
			const row = items[this.selected];
			if (row?.type === "filter" && row.key === "tools") {
				this.mainSelected = this.selected;
				this.view = "tools";
				this.selected = 0;
				this.state.requestRender();
				return;
			}
		}
		if (!(matchesKey(data, "return") || data === " ")) return;
		const row = items[this.selected];
		if (!row) return;
		if (row.type === "filter") {
			this.state.setFilter(this.ctx, row.key, !this.state.filters[row.key]);
		} else if (row.type === "all") {
			this.state.toggleAllTools(this.ctx);
		} else if (row.type === "tool") {
			this.state.toggleTool(this.ctx, row.name);
		}
	}

	render(width: number): string[] {
		const theme = this.theme;
		const innerW = Math.max(20, width - 2);
		const boxLine = (body: string): string => {
			const padded = body + " ".repeat(Math.max(0, innerW - visibleWidth(body)));
			return "│" + truncateToWidth(padded, innerW, "") + "│";
		};

		const title = this.view === "main" ? "对话显示" : "工具";
		const titleSeg = "─ " + theme.fg("accent", theme.bold(title)) + " ";
		const fill = Math.max(0, innerW - visibleWidth(titleSeg));
		const lines: string[] = [truncateToWidth("┌" + titleSeg + theme.fg("dim", "─".repeat(fill)) + "┐", width, "")];

		const appendRow = (index: number, label: string): void => {
			const body = truncateToWidth(label, innerW, "…");
			const padded = body + " ".repeat(Math.max(0, innerW - visibleWidth(body)));
			lines.push("│" + (index === this.selected ? theme.bg("selectedBg", padded) : padded) + "│");
		};

		const emit = (display: string, selectable: boolean): void => {
			if (!selectable) {
				lines.push(boxLine(theme.fg("dim", truncateToWidth(display, innerW, "…"))));
				return;
			}
			appendRow(emitIndex++, display);
		};
		let emitIndex = 0;
		for (const row of this.rows()) {
			if (row.type === "filter") {
				const suffix = row.key === "tools" ? "  ▸" : "";
				emit(` [${this.state.filters[row.key] ? "x" : " "}] ${FILTER_LABELS[row.key]}${suffix}`, true);
			} else if (row.type === "all") {
				const names = this.state.toolNames();
				const allIncluded = names.every((name) => !this.state.toolExcluded.has(name));
				emit(` [${allIncluded ? "x" : " "}] 全部`, true);
			} else if (row.type === "header") {
				emit(` ${row.label}`, false);
			} else {
				const checked = !this.state.toolExcluded.has(row.name);
				emit(`  [${checked ? "x" : " "}] ${row.name}`, true);
			}
		}

		lines.push("├" + "─".repeat(innerW) + "┤");
		const hint =
			this.view === "main"
				? " 空格 切换 · → 子菜单 · q 关闭"
				: " 空格 切换 · Esc 返回";
		lines.push(boxLine(theme.fg("dim", truncateToWidth(hint, innerW, "…"))));
		lines.push("└" + "─".repeat(innerW) + "┘");
		return lines;
	}
}

/** 工具来源解析：从 pi.getAllTools() 的 sourceInfo 推内置 / 扩展包 / MCP。 */
function makeToolOriginResolver(pi: ExtensionAPI): (name: string) => ToolOrigin {
	return (name: string): ToolOrigin => {
		const mcp = mcpLabel(name);
		if (mcp) return { kind: "mcp", label: mcp };
		let tools: ToolInfo[] = [];
		try {
			tools = pi.getAllTools();
		} catch {
			tools = [];
		}
		const info = tools.find((tool) => tool.name === name);
		if (!info) return { kind: "unknown", label: "未识别" };
		const source = info.sourceInfo;
		if (source?.path?.startsWith("builtin:")) return { kind: "builtin", label: "内置" };
		if (source?.origin === "package") return { kind: "package", label: source.source || "扩展包" };
		return { kind: "unknown", label: "未识别" };
	};
}

export default function piQuietExtension(pi: ExtensionAPI) {
	const state = new TranscriptVisibility();
	let initialized = false;
	const resolveOrigin = makeToolOriginResolver(pi);

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		state.setUi(ctx.ui);
		if (!initialized) {
			initialized = true;
			const saved = readPrefs();
			if (saved) {
				state.restorePrefs(saved);
			} else {
				state.init(pi.getSettings());
			}
		}
		ctx.ui.setWidget("pi-quiet", (widgetTui) => {
			state.attach(widgetTui);
			return new FrameScan(state);
		});
		ctx.ui.setHiddenThinkingLabel(state.filters.thinking ? undefined : "");
		state.scan();
	});

	pi.registerCommand("pq", {
		description: "显示/隐藏当前对话中的各类消息（提问/思考/工具/过程/回答/压缩/上下文）",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("pi-quiet 需要交互式（tui）模式", "error");
				return;
			}
			await ctx.ui.custom<void>(
				(customTui, theme, _keybindings, done) => {
					state.ensureTui(customTui);
					return new VisibilityPanel(theme, ctx, state, done, resolveOrigin);
				},
				{
					overlay: true,
					overlayOptions: { anchor: "top-right", margin: 1, width: 40, minWidth: 32 },
				},
			);
		},
	});
}
