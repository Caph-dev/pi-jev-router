import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyComplexity } from "../extensions/lib/classifier.ts";
import { DEFAULT_CONFIG } from "../extensions/lib/config.ts";
import {
	buildClassifierInput,
	currentUser,
	hasSuccessfulWriteAfterBoundary,
	latestCompactionId,
} from "../extensions/lib/session-input.ts";
import type { RouterConfig } from "../extensions/lib/types.ts";

function makeConfig(overrides: Partial<RouterConfig> = {}): RouterConfig {
	return {
		...DEFAULT_CONFIG,
		...overrides,
		models: { ...DEFAULT_CONFIG.models, ...(overrides.models ?? {}) },
		adaptive: { ...DEFAULT_CONFIG.adaptive, ...(overrides.adaptive ?? {}) },
		classifier:
			overrides.classifier === undefined
				? { ...DEFAULT_CONFIG.classifier! }
				: overrides.classifier,
		virtual: { ...DEFAULT_CONFIG.virtual, ...(overrides.virtual ?? {}) },
		diagnostics: { ...DEFAULT_CONFIG.diagnostics, ...(overrides.diagnostics ?? {}) },
	};
}

function makeBranchHarness() {
	let serial = 0;
	const branch: any[] = [];
	const addEntry = (entry: any) => {
		const full = { id: `e${++serial}`, ...entry };
		branch.push(full);
		return full;
	};
	const addMessage = (message: any) => addEntry({ type: "message", message });
	const projection = () => ({
		entries: branch.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message ? [sourceEntry.message] : [],
		})),
	});
	return { branch, addEntry, addMessage, projection };
}

describe("session-input: currentUser and consecutive user merging", () => {
	it("merges consecutive unanswered native user entries (steering / follow-up)", () => {
		const h = makeBranchHarness();
		h.addMessage({ role: "user", content: "earlier task" });
		h.addMessage({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
		const first = h.addMessage({ role: "user", content: "Design distributed consensus" });
		h.addEntry({ type: "custom_message", content: "hook injection" });
		const second = h.addMessage({ role: "user", content: "Also handle split-brain recovery" });

		const user = currentUser(h.projection() as any);
		assert.deepEqual(user, {
			id: second.id,
			startId: first.id,
			text: "Design distributed consensus\n\nAlso handle split-brain recovery",
			hasImages: false,
		});
	});

	it("breaks trailing user merging at compaction and excludes injected user messages", () => {
		const h = makeBranchHarness();
		h.addMessage({ role: "user", content: "before compact" });
		const comp = h.addEntry({ type: "compaction", summary: "sum" });
		const after = h.addMessage({ role: "user", content: "after compact" });

		assert.equal(latestCompactionId(h.branch as any), comp.id);
		const user = currentUser(h.projection() as any);
		assert.equal(user?.id, after.id);
		assert.equal(user?.startId, after.id);
		assert.equal(user?.text, "after compact");
	});

	it("detects images across merged user messages", () => {
		const h = makeBranchHarness();
		h.addMessage({
			role: "user",
			content: [
				{ type: "text", text: "look at this" },
				{ type: "image", data: "IMG_SECRET" },
			],
		});
		h.addMessage({ role: "user", content: "fix the layout" });

		const user = currentUser(h.projection() as any);
		assert.equal(user?.hasImages, true);
		assert.equal(user?.text, "look at this\n\nfix the layout");
	});
});

describe("session-input: buildClassifierInput", () => {
	it("excludes thinking, tool arguments, tool results, and failed/aborted assistant responses", () => {
		const h = makeBranchHarness();
		h.addMessage({ role: "user", content: "old" });
		h.addMessage({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] });
		h.addMessage({ role: "user", content: "recent" });
		h.addMessage({
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{ type: "text", text: "plan" },
				{ type: "thinking", thinking: "THINK_SECRET" },
				{ type: "toolCall", arguments: { code: "ARG_SECRET" } },
			],
		});
		h.addMessage({ role: "toolResult", toolName: "read", content: [{ type: "text", text: "FILE_SECRET" }] });
		h.addMessage({ role: "assistant", stopReason: "error", content: [{ type: "text", text: "ERR_SECRET" }] });
		h.addMessage({ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "ABORT_SECRET" }] });
		h.addMessage({ role: "user", content: "current" });

		const proj = h.projection() as any;
		const input = buildClassifierInput(makeConfig(), proj, h.branch as any, currentUser(proj));
		assert.deepEqual(input, {
			current: "current",
			recentTurns: [
				{ user: "old", assistant: ["answer"] },
				{ user: "recent", assistant: ["plan"] },
			],
			historyPartial: true,
		});
		assert.doesNotMatch(JSON.stringify(input), /THINK_SECRET|ARG_SECRET|FILE_SECRET|ERR_SECRET|ABORT_SECRET/);
	});

	it("marks historyPartial when an assistant turn only called tools with no text blocks", () => {
		const h = makeBranchHarness();
		h.addMessage({ role: "user", content: "read foo" });
		h.addMessage({
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "toolCall", name: "read", arguments: {} }],
		});
		h.addMessage({ role: "user", content: "now edit it" });

		const proj = h.projection() as any;
		const input = buildClassifierInput(makeConfig(), proj, h.branch as any, currentUser(proj));
		assert.equal(input.historyPartial, true);
		assert.deepEqual(input.recentTurns, [{ user: "read foo", assistant: [] }]);
	});

	it("trims an oversized newest turn to fit historyCharLimit instead of collapsing history to empty", () => {
		const h = makeBranchHarness();
		h.addMessage({ role: "user", content: "older" });
		h.addMessage({ role: "assistant", stopReason: "stop", content: "old reply" });
		h.addMessage({ role: "user", content: "review architecture" });
		h.addMessage({ role: "assistant", stopReason: "stop", content: "A".repeat(100) + "TAIL_SUMMARY" });
		h.addMessage({ role: "user", content: "follow up" });

		const config = makeConfig({ adaptive: { ...DEFAULT_CONFIG.adaptive, historyCharLimit: 30 } });
		const proj = h.projection() as any;
		const input = buildClassifierInput(config, proj, h.branch as any, currentUser(proj));

		assert.equal(input.historyPartial, true);
		assert.equal(input.recentTurns.length, 1);
		const turn = input.recentTurns[0];
		const totalLength = turn.user.length + turn.assistant.reduce((s, t) => s + t.length, 0);
		assert.ok(totalLength <= 30, `expected <= 30 chars, got ${totalLength}`);
		assert.ok(turn.assistant[0].endsWith("TAIL_SUMMARY"), `expected tail preserved: ${turn.assistant[0]}`);
	});

	it("drops whole older turns once historyMaxTurns or historyCharLimit is reached", () => {
		const h = makeBranchHarness();
		h.addMessage({ role: "user", content: "t1" });
		h.addMessage({ role: "assistant", stopReason: "stop", content: "r1" });
		h.addMessage({ role: "user", content: "t2" });
		h.addMessage({ role: "assistant", stopReason: "stop", content: "r2" });
		h.addMessage({ role: "user", content: "t3" });

		const config = makeConfig({ adaptive: { ...DEFAULT_CONFIG.adaptive, historyMaxTurns: 1 } });
		const proj = h.projection() as any;
		const input = buildClassifierInput(config, proj, h.branch as any, currentUser(proj));
		assert.deepEqual(input.recentTurns, [{ user: "t2", assistant: ["r2"] }]);
		assert.equal(input.historyPartial, true);
	});
});

describe("session-input: hasSuccessfulWriteAfterBoundary", () => {
	it("recognizes outer ok writes and nested ok writes only after both anchor and user", () => {
		const h = makeBranchHarness();
		const oldWrite = h.addMessage({ role: "toolResult", toolName: "write", isError: false });
		const u1 = h.addMessage({ role: "user", content: "task" });
		assert.equal(hasSuccessfulWriteAfterBoundary(h.branch as any, u1.id, u1.id, ["edit", "write"]), false);
		assert.equal(hasSuccessfulWriteAfterBoundary(h.branch as any, oldWrite.id, u1.id, ["edit", "write"]), false);

		h.addMessage({ role: "toolResult", toolName: "codemode", isError: false });
		assert.equal(hasSuccessfulWriteAfterBoundary(h.branch as any, u1.id, u1.id, ["edit", "write"]), false);

		h.addMessage({
			role: "toolResult",
			toolName: "codemode",
			isError: true,
			nestedCalls: { complete: false, calls: [{ name: "edit", status: "ok" }] },
		});
		assert.equal(hasSuccessfulWriteAfterBoundary(h.branch as any, u1.id, u1.id, ["edit", "write"]), true);
	});
});

describe("classifier: execution, instructions, timeout, and abort races", () => {
	function makeRuntime(config = makeConfig()) {
		const entries: any[] = [];
		const branch: any[] = [{ type: "message", id: "u1", message: { role: "user", content: "task" } }];
		let sessionId = "s1";
		const calls: any[] = [];
		let handler: any = async () => ({
			stopReason: "stop",
			api: "typesafe-system-one",
			answers: { complexity: { type: "choice", probabilities: { complex: 0.7 } } },
			usage: { input: 10, output: 2, totalTokens: 12, cost: { total: 0.01 } },
		});

		const pi: any = {
			appendEntry: (customType: string, data: any) => {
				const entry = { type: "custom", customType, data, id: `c${entries.length + 1}` };
				entries.push(entry);
				branch.push(entry);
			},
		};
		const ctx: any = {
			sessionManager: {
				getSessionId: () => sessionId,
				getBranch: () => branch,
				getEntries: () => entries,
				getLeafId: () => branch.at(-1)?.id ?? null,
				buildSessionProjection: () => ({
					entries: branch.map((sourceEntry) => ({
						sourceEntry,
						messages: sourceEntry.message ? [sourceEntry.message] : [],
					})),
				}),
			},
			modelRegistry: {
				findOfType: () => ({ provider: "typesafe", id: "jev-latest", api: "typesafe-system-one", cost: { input: 1 } }),
				classify: (...args: any[]) => {
					calls.push(args);
					return handler(...args);
				},
			},
		};
		return {
			config,
			pi,
			ctx,
			entries,
			branch,
			calls,
			setHandler: (fn: any) => {
				handler = fn;
			},
			switchSession: () => {
				sessionId = "s2";
			},
		};
	}

	it("omits recentTurns background instructions when recentTurns is empty", async () => {
		const rt = makeRuntime();
		await classifyComplexity(
			rt.pi,
			{ reason: "user", messages: [], thinkingLevel: "low" } as any,
			rt.ctx,
			rt.config,
			{ current: "hello", recentTurns: [], historyPartial: false },
		);
		const instructions = rt.calls[0][1].questions.complexity.instructions as string;
		assert.match(instructions, /state\.current/);
		assert.doesNotMatch(instructions, /state\.recentTurns/);

		await classifyComplexity(
			rt.pi,
			{ reason: "user", messages: [], thinkingLevel: "low" } as any,
			rt.ctx,
			rt.config,
			{ current: "hello", recentTurns: [{ user: "prev", assistant: ["ok"] }], historyPartial: false },
		);
		const withHistory = rt.calls[1][1].questions.complexity.instructions as string;
		assert.match(withHistory, /state\.recentTurns/);
	});

	it("does not discard a valid resolved result and usage when work wins before timeout fires", async () => {
		const rt = makeRuntime(makeConfig({ classifier: { provider: "typesafe", id: "jev-latest", timeoutMs: 25 } }));
		rt.setHandler(async () => {
			// Busy-wait slightly less than timeout, resolve normally before timer fires.
			await new Promise((resolve) => setTimeout(resolve, 5));
			return {
				stopReason: "stop",
				api: "typesafe-system-one",
				answers: { complexity: { type: "choice", probabilities: { complex: 0.85 } } },
				usage: { input: 20, output: 4, totalTokens: 24, cost: { total: 0.02 } },
			};
		});
		const result = await classifyComplexity(
			rt.pi,
			{ reason: "user", messages: [], thinkingLevel: "low" } as any,
			rt.ctx,
			rt.config,
			{ current: "hard problem", recentTurns: [], historyPartial: false },
		);
		assert.equal(result.kind, "classified");
		if (result.kind === "classified") {
			assert.equal(result.probability, 0.85);
			assert.equal(result.usage?.tokens.totalTokens, 24);
			assert.equal(result.usage?.cost, 0.02);
		}
		assert.equal(rt.entries.at(-1).data.status, "stop");
	});

	it("returns timeout, aborts classifier signal, and writes no late result", async () => {
		const rt = makeRuntime(makeConfig({ classifier: { provider: "typesafe", id: "jev-latest", timeoutMs: 5 } }));
		let finish!: (v: any) => void;
		let receivedSignal: AbortSignal | undefined;
		rt.setHandler((_m: any, _i: any, opts: any) => {
			receivedSignal = opts.signal;
			return new Promise((resolve) => {
				finish = resolve;
			});
		});
		const result = await classifyComplexity(
			rt.pi,
			{ reason: "user", messages: [], thinkingLevel: "low" } as any,
			rt.ctx,
			rt.config,
			{ current: "slow", recentTurns: [], historyPartial: false },
		);
		assert.equal(result.kind, "unavailable");
		if (result.kind === "unavailable") assert.equal(result.reason, "timeout");
		assert.equal(receivedSignal?.aborted, true);
		const countAfterTimeout = rt.entries.length;
		finish({ stopReason: "stop", answers: { complexity: { type: "choice", probabilities: { complex: 1 } } } });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(rt.entries.length, countAfterTimeout);
		assert.equal(rt.entries.at(-1).data.status, "timeout");
	});

	it("returns cancelled and avoids recording completion into a switched session", async () => {
		const rt = makeRuntime();
		rt.setHandler(async () => {
			rt.switchSession();
			return { stopReason: "stop", answers: { complexity: { type: "choice", probabilities: { complex: 1 } } } };
		});
		const result = await classifyComplexity(
			rt.pi,
			{ reason: "user", messages: [], thinkingLevel: "low" } as any,
			rt.ctx,
			rt.config,
			{ current: "task", recentTurns: [], historyPartial: false },
		);
		assert.equal(result.kind, "cancelled");
		// Only pending was appended before session switch; completion was withheld.
		assert.equal(rt.entries.length, 1);
		assert.equal(rt.entries[0].data.status, "pending");
	});

	it("reuses pre-captured snapshot without re-running buildSessionProjection before the call", async () => {
		const rt = makeRuntime();
		let projections = 0;
		const orig = rt.ctx.sessionManager.buildSessionProjection;
		rt.ctx.sessionManager.buildSessionProjection = () => {
			projections++;
			return orig();
		};
		const snapUser = currentUser(orig());
		projections = 0;

		await classifyComplexity(
			rt.pi,
			{ reason: "user", messages: [], thinkingLevel: "low" } as any,
			rt.ctx,
			rt.config,
			{ current: "task", recentTurns: [], historyPartial: false },
			{ sessionId: "s1", sourceLeaf: "u1", user: snapUser },
		);
		// Only 1 post-call verification projection instead of 2 pre+post projections.
		assert.equal(projections, 1);
	});
});
