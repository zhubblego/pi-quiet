/**
 * pi-quiet — `/pq` 打开「对话显示」勾选面板，切换当前对话里「工具调用与结果」和「思考块」的显示/隐藏。
 *
 * 只在显示层隐藏：不改 session 数据、不动 agent 循环和模型上下文；勾选后立刻作用于当前对话。
 *
 * 依赖 pi interactive 模式的内部组件结构（pi 升级可能失效）：
 *   - 通过 ctx.ui.setWidget 的 factory 拿到 TUI 句柄。TUI.children 依次是 documentContainer、
 *     pendingMessages、status、widgetsAbove、editor、widgetsBelow、footer；
 *     documentContainer.children[2] 是 chatContainer（documentContainer 固定只有 header、loadedResources、chat 三个 Container）。
 *   - 思考块：包裹 AssistantMessageComponent.setHideThinkingBlock 强制开关，并把
 *     ctx.ui.setHiddenThinkingLabel 设为空串，使隐藏的思考块不占任何行（含空行）。
 *   - 工具行：把 ToolExecutionComponent 从 chatContainer.children 摘掉并记录前后邻居，恢复时按原位置插回。
 *   - 每帧在一个空 widget 的 render 里扫描 chatContainer，兜住流式新增和 transcript 重建（不依赖事件顺序）。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	AssistantMessageComponent,
	ToolExecutionComponent,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

interface SavedPrefs {
	showTools: boolean;
	showThinking: boolean;
}

/** 偏好文件：跟随 pi 的 agent 目录（PI_CODING_AGENT_DIR 可覆盖）。 */
function prefsFile(): string {
	return join(getAgentDir(), "pi-quiet.json");
}

/** 读取 /pq 上次的勾选；文件不存在或损坏时返回 undefined，由 hideThinkingBlock 设置兜底。 */
function readPrefs(): SavedPrefs | undefined {
	try {
		const data = JSON.parse(readFileSync(prefsFile(), "utf8")) as Partial<SavedPrefs>;
		if (typeof data.showTools === "boolean" && typeof data.showThinking === "boolean") {
			return { showTools: data.showTools, showThinking: data.showThinking };
		}
	} catch {
		// 首次运行没有文件
	}
	return undefined;
}

interface HiddenToolRecord {
	component: ToolExecutionComponent;
	prev: Component | undefined;
	next: Component | undefined;
	expandedAtHide: boolean;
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

/** 显示层过滤：持有开关状态、已打补丁的 assistant 组件、被摘掉的工具行记录。 */
export class TranscriptVisibility {
	showTools = true;
	showThinking = true;
	private tui: TUI | undefined;
	private ui: ExtensionUIContext | undefined;
	/** 已经包裹过 setHideThinkingBlock 的 assistant 组件。 */
	private readonly patchedAssistants = new WeakSet<AssistantMessageComponent>();
	private readonly hiddenTools: HiddenToolRecord[] = [];
	private readonly hiddenToolSet = new WeakSet<ToolExecutionComponent>();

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

	/** 从设置初始化开关（只在首次会话启动时调用）。 */
	init(settings: { hideThinkingBlock?: boolean }): void {
		this.showThinking = !settings.hideThinkingBlock;
	}

	/** 包裹 setHideThinkingBlock：插件隐藏思考块时，内置的 ctrl+t 切换也不能把它放出来。 */
	private patchAssistant(component: AssistantMessageComponent): void {
		const original = component.setHideThinkingBlock.bind(component);
		component.setHideThinkingBlock = (hide: boolean) => {
			original(this.showThinking ? hide : true);
		};
		original(!this.showThinking);
	}

	private restoreTools(chat: Container): void {
		const expanded = this.ui?.getToolsExpanded() ?? false;
		for (let i = this.hiddenTools.length - 1; i >= 0; i--) {
			const record = this.hiddenTools[i]!;
			this.hiddenToolSet.delete(record.component);
			const children = chat.children;
			let index = -1;
			if (record.prev) {
				const prevIndex = children.indexOf(record.prev);
				if (prevIndex !== -1) index = prevIndex + 1;
			}
			if (index === -1 && record.next) {
				const nextIndex = children.indexOf(record.next);
				if (nextIndex !== -1) index = nextIndex;
			}
			// 前后邻居都不在了：transcript 已重建，旧组件丢弃
			if (index === -1) continue;
			children.splice(index, 0, record.component);
			if (record.expandedAtHide !== expanded) record.component.setExpanded(expanded);
		}
		this.hiddenTools.length = 0;
	}

	/** 把当前显示/隐藏状态应用到 chatContainer 上；每帧调用，幂等。 */
	scan(): void {
		const chat = this.tui ? getChatContainer(this.tui) : undefined;
		if (!chat) return;

		let changed = false;

		for (const child of chat.children) {
			if (child instanceof AssistantMessageComponent && !this.patchedAssistants.has(child)) {
				this.patchAssistant(child);
				this.patchedAssistants.add(child);
				changed = true;
			}
		}

		if (this.showTools) {
			if (this.hiddenTools.length > 0) {
				this.restoreTools(chat);
				changed = true;
			}
		} else {
			for (const child of [...chat.children]) {
				if (!(child instanceof ToolExecutionComponent) || this.hiddenToolSet.has(child)) continue;
				const index = chat.children.indexOf(child);
				this.hiddenTools.push({
					component: child,
					prev: chat.children[index - 1],
					next: chat.children[index + 1],
					expandedAtHide: this.ui?.getToolsExpanded() ?? false,
				});
				this.hiddenToolSet.add(child);
				chat.removeChild(child);
				changed = true;
			}
		}

		if (changed) this.requestRender();
	}

	/** 落盘当前勾选：切会话（扩展会重载）和重启后沿用这次的选择。 */
	private persist(ctx: ExtensionContext): void {
		try {
			mkdirSync(dirname(prefsFile()), { recursive: true });
			const prefs: SavedPrefs = { showTools: this.showTools, showThinking: this.showThinking };
			writeFileSync(prefsFile(), `${JSON.stringify(prefs, null, 2)}\n`, "utf8");
		} catch {
			ctx.ui.notify("pi-quiet：写入显示设置失败", "warning");
		}
	}

	setToolsVisible(ctx: ExtensionContext, visible: boolean): void {
		this.showTools = visible;
		this.persist(ctx);
		if (!this.tui || !getChatContainer(this.tui)) {
			ctx.ui.notify("pi-quiet：未找到对话容器（pi 内部结构可能已变化）", "warning");
			return;
		}
		this.scan();
		this.requestRender();
	}

	setThinkingVisible(ctx: ExtensionContext, visible: boolean): void {
		this.showThinking = visible;
		this.persist(ctx);
		ctx.ui.setHiddenThinkingLabel(visible ? undefined : "");
		const chat = this.tui ? getChatContainer(this.tui) : undefined;
		if (chat) {
			for (const child of chat.children) {
				if (!(child instanceof AssistantMessageComponent)) continue;
				if (!this.patchedAssistants.has(child)) {
					this.patchAssistant(child);
					this.patchedAssistants.add(child);
				} else {
					child.setHideThinkingBlock(!this.showThinking);
				}
			}
		}
		this.requestRender();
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

/** `/pq` 的勾选面板（overlay）。 */
export class VisibilityPanel implements Component {
	private selected = 0;
	private readonly theme: Theme;
	private readonly ctx: ExtensionContext;
	private readonly state: TranscriptVisibility;
	private readonly done: (result: void) => void;

	constructor(
		theme: Theme,
		ctx: ExtensionContext,
		state: TranscriptVisibility,
		done: (result: void) => void,
	) {
		this.theme = theme;
		this.ctx = ctx;
		this.state = state;
		this.done = done;
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			this.done(undefined);
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.selected = Math.max(0, this.selected - 1);
			this.state.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.selected = Math.min(1, this.selected + 1);
			this.state.requestRender();
			return;
		}
		if (matchesKey(data, "return") || data === " ") {
			if (this.selected === 0) this.state.setToolsVisible(this.ctx, !this.state.showTools);
			else this.state.setThinkingVisible(this.ctx, !this.state.showThinking);
		}
	}

	render(width: number): string[] {
		const theme = this.theme;
		const innerW = Math.max(20, width - 2);
		const boxLine = (body: string): string => {
			const padded = body + " ".repeat(Math.max(0, innerW - visibleWidth(body)));
			return "│" + truncateToWidth(padded, innerW, "") + "│";
		};

		const titleSeg = "─ " + theme.fg("accent", theme.bold("对话显示")) + " ";
		const fill = Math.max(0, innerW - visibleWidth(titleSeg));
		const lines: string[] = [truncateToWidth("┌" + titleSeg + theme.fg("dim", "─".repeat(fill)) + "┐", width, "")];

		const appendRow = (index: number, checked: boolean, label: string): void => {
			const text = ` [${checked ? "x" : " "}] ${label}`;
			const body = truncateToWidth(text, innerW, "…");
			const padded = body + " ".repeat(Math.max(0, innerW - visibleWidth(body)));
			lines.push("│" + (this.selected === index ? theme.bg("selectedBg", padded) : padded) + "│");
		};
		appendRow(0, this.state.showTools, "工具调用与结果");
		appendRow(1, this.state.showThinking, "思考块");

		lines.push("├" + "─".repeat(innerW) + "┤");
		lines.push(boxLine(theme.fg("dim", truncateToWidth(" 空格/回车 切换 · ↑↓ 选择 · q/Esc 关闭", innerW, "…"))));
		lines.push("└" + "─".repeat(innerW) + "┘");
		return lines;
	}
}

export default function piQuietExtension(pi: ExtensionAPI) {
	const state = new TranscriptVisibility();
	let initialized = false;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		state.setUi(ctx.ui);
		if (!initialized) {
			initialized = true;
			const saved = readPrefs();
			if (saved) {
				state.showTools = saved.showTools;
				state.showThinking = saved.showThinking;
			} else {
				state.init(pi.getSettings());
			}
		}
		ctx.ui.setWidget("pi-quiet", (widgetTui) => {
			state.attach(widgetTui);
			return new FrameScan(state);
		});
		ctx.ui.setHiddenThinkingLabel(state.showThinking ? undefined : "");
		state.scan();
	});

	pi.registerCommand("pq", {
		description: "显示/隐藏当前对话中的工具调用与思考块",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("pi-quiet 需要交互式（tui）模式", "error");
				return;
			}
			await ctx.ui.custom<void>(
				(customTui, theme, _keybindings, done) => {
					state.ensureTui(customTui);
					return new VisibilityPanel(theme, ctx, state, done);
				},
				{
					overlay: true,
					overlayOptions: { anchor: "top-right", margin: 1, width: 40, minWidth: 32 },
				},
			);
		},
	});
}
