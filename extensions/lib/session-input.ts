import type { AdaptiveClassifierInput, Branch, Projection, RecentTurn, RouterConfig } from "./types.ts";

export interface CurrentUserTurn {
	/** Entry ID of the latest native user message in the current trailing user run. */
	id: string;
	/** Entry ID of the first native user message in the current trailing user run. */
	startId: string;
	/** Combined projected visible text of consecutive trailing native user messages. */
	text: string;
	hasImages: boolean;
}

const HISTORY_BOUNDARY_TYPES = new Set(["compaction", "context_edit", "branch_summary"]);
const TURN_BREAK_TYPES = new Set(["compaction", "branch_summary"]);

function textContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

function hasImageContent(content: unknown): boolean {
	return Array.isArray(content) && content.some((block) => block?.type === "image");
}

function projectedUserText(messages: Projection["entries"][number]["messages"]): { text: string; hasImages: boolean } {
	const userMessages = messages.filter((message) => message.role === "user");
	return {
		text: userMessages.map((message) => textContent(message.content)).filter(Boolean).join("\n"),
		hasImages: userMessages.some((message) => hasImageContent(message.content)),
	};
}

/**
 * Extracts the current trailing run of native user entries from the session projection.
 * Consecutive unanswered native user messages (e.g. steering / queued follow-ups) are merged
 * so a short follow-up never hides the primary user request.
 */
export function currentUser(projection: Projection): CurrentUserTurn | undefined {
	let lastIndex = -1;
	for (let i = projection.entries.length - 1; i >= 0; i--) {
		const source = projection.entries[i].sourceEntry;
		if (source.type === "message" && source.message.role === "user") {
			lastIndex = i;
			break;
		}
	}
	if (lastIndex < 0) return undefined;

	const run: Projection["entries"][number][] = [projection.entries[lastIndex]];
	for (let i = lastIndex - 1; i >= 0; i--) {
		const entry = projection.entries[i];
		const source = entry.sourceEntry;
		if (TURN_BREAK_TYPES.has(source.type)) break;
		if (source.type === "message") {
			if (source.message.role === "user") {
				run.unshift(entry);
				continue;
			}
			// An assistant reply or tool result separates an earlier turn from the current run.
			if (source.message.role === "assistant" || source.message.role === "toolResult") break;
		}
	}

	const parts: string[] = [];
	let hasImages = false;
	for (const entry of run) {
		const extracted = projectedUserText(entry.messages);
		if (extracted.text) parts.push(extracted.text);
		if (extracted.hasImages) hasImages = true;
	}

	return {
		id: run.at(-1)!.sourceEntry.id,
		startId: run[0].sourceEntry.id,
		text: parts.join("\n\n"),
		hasImages,
	};
}

export function latestCompactionId(branch: Branch): string | null {
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") return branch[i].id;
	}
	return null;
}

/**
 * Checks whether a qualifying write tool succeeded after both `anchorId` and `userId`
 * on the current branch. Both boundaries are persistent entry IDs.
 */
export function hasSuccessfulWriteAfterBoundary(
	branch: Branch,
	anchorId: string | null,
	userId: string | undefined,
	tools: readonly string[],
): boolean {
	if (!anchorId || !userId || tools.length === 0) return false;
	const anchorIndex = branch.findIndex((entry) => entry.id === anchorId);
	const userIndex = branch.findIndex((entry) => entry.id === userId);
	if (anchorIndex < 0 || userIndex < 0) return false;

	return branch.slice(Math.max(anchorIndex, userIndex) + 1).some((entry) => {
		if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
		const message = entry.message;
		if (tools.includes(message.toolName) && message.isError === false) return true;
		return Boolean(message.nestedCalls?.calls.some((call) => tools.includes(call.name) && call.status === "ok"));
	});
}

function turnSize(turn: RecentTurn): number {
	return turn.user.length + turn.assistant.reduce((sum, text) => sum + text.length, 0);
}

/**
 * Trims a single oversized newest turn to fit within `budget` UTF-16 code units,
 * keeping user intent first and the tail of the latest assistant reply.
 */
function trimTurnToBudget(turn: RecentTurn, budget: number): RecentTurn | undefined {
	if (budget <= 0) return undefined;
	const hasAssistant = turn.assistant.length > 0;
	const maxUser = hasAssistant ? Math.max(1, Math.min(turn.user.length, Math.floor(budget / 2))) : budget;
	const user = turn.user.slice(0, maxUser);
	let remaining = budget - user.length;
	const assistant: string[] = [];

	for (let i = turn.assistant.length - 1; i >= 0 && remaining > 0; i--) {
		const chunk = turn.assistant[i];
		if (chunk.length <= remaining) {
			assistant.unshift(chunk);
			remaining -= chunk.length;
		} else {
			assistant.unshift(chunk.slice(chunk.length - remaining));
			remaining = 0;
		}
	}

	if (!user.trim() && assistant.length === 0) return undefined;
	return { user, assistant };
}

export function buildClassifierInput(
	config: RouterConfig,
	projection: Projection,
	branch: Branch,
	user: CurrentUserTurn | undefined,
): AdaptiveClassifierInput {
	const current = (user?.text ?? "").slice(0, config.promptLimit);
	let historyPartial = branch.some((entry) => HISTORY_BOUNDARY_TYPES.has(entry.type));

	const turns: RecentTurn[] = [];
	let activeTurn: RecentTurn | undefined;
	let hasSuccessfulAssistant = false;

	const closeTurn = () => {
		if (activeTurn && activeTurn.user.trim() && hasSuccessfulAssistant) {
			turns.push(activeTurn);
		} else if (activeTurn) {
			historyPartial = true;
		}
		activeTurn = undefined;
		hasSuccessfulAssistant = false;
	};

	for (const { sourceEntry, messages } of projection.entries) {
		if (user && sourceEntry.id === user.startId) break;
		if (HISTORY_BOUNDARY_TYPES.has(sourceEntry.type)) {
			historyPartial = true;
			continue;
		}
		if (sourceEntry.type !== "message") continue;

		if (sourceEntry.message.role === "user") {
			closeTurn();
			const extracted = projectedUserText(messages);
			activeTurn = { user: extracted.text, assistant: [] };
			hasSuccessfulAssistant = false;
		} else if (sourceEntry.message.role === "assistant") {
			if (!activeTurn || messages.length === 0) historyPartial = true;
			for (const message of messages) {
				if (message.role !== "assistant") continue;
				if (message.stopReason !== "stop" && message.stopReason !== "toolUse") {
					historyPartial = true;
					continue;
				}
				if (!activeTurn) continue;
				hasSuccessfulAssistant = true;
				const text = textContent(message.content);
				if (text) {
					activeTurn.assistant.push(text);
				} else if (message.stopReason === "toolUse") {
					// Tool calls are stripped from classifier input; reflect omitted tool-only steps.
					historyPartial = true;
				}
			}
		}
	}
	closeTurn();

	const recentTurns: RecentTurn[] = [];
	let usedChars = 0;
	for (const item of turns.toReversed()) {
		if (recentTurns.length >= config.adaptive.historyMaxTurns) {
			historyPartial = true;
			break;
		}
		const size = turnSize(item);
		const remaining = config.adaptive.historyCharLimit - usedChars;
		if (size <= remaining) {
			usedChars += size;
			recentTurns.unshift(item);
			continue;
		}
		historyPartial = true;
		if (recentTurns.length === 0) {
			const trimmed = trimTurnToBudget(item, remaining);
			if (trimmed) {
				usedChars += turnSize(trimmed);
				recentTurns.unshift(trimmed);
			}
		}
		break;
	}

	if (!user) historyPartial = true;
	return { current, recentTurns, historyPartial };
}
