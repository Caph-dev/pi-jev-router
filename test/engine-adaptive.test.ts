import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_CONFIG } from "../extensions/lib/config.ts";
import { routeRequest, type RouteDecision } from "../extensions/lib/engine.ts";
import type { ComplexityAssessment, RouterConfig, RouteState } from "../extensions/lib/types.ts";

function makeConfig(overrides: Partial<RouterConfig> = {}): RouterConfig {
	return {
		...DEFAULT_CONFIG,
		strategy: "adaptive",
		provider: "p",
		models: {
			complex: { provider: "p-strong", id: "strong", thinking: "high" },
			standard: { provider: "p", id: "mid" },
			implementation: { provider: "p-fast", id: "cheap", thinking: "max" },
			direct: null,
			...(overrides.models ?? {}),
		},
		adaptive: { ...DEFAULT_CONFIG.adaptive, ...(overrides.adaptive ?? {}) },
		classifier:
			overrides.classifier === undefined ? { ...DEFAULT_CONFIG.classifier! } : overrides.classifier,
		virtual: { ...DEFAULT_CONFIG.virtual, ...(overrides.virtual ?? {}) },
		diagnostics: { ...DEFAULT_CONFIG.diagnostics, ...(overrides.diagnostics ?? {}) },
		...overrides,
	};
}

function createHarness(configOverrides: Partial<RouterConfig> = {}, settingsLevels: Record<string, any> = {}) {
	const config = makeConfig(configOverrides);
	const catalog = new Set<string>([
		`${config.models.complex.provider}/${config.models.complex.id}`,
		`${config.models.standard.provider}/${config.models.standard.id}`,
		...(config.models.implementation
			? [`${config.models.implementation.provider}/${config.models.implementation.id}`]
			: []),
		...(config.models.direct ? [`${config.models.direct.provider}/${config.models.direct.id}`] : []),
	]);

	const branch: any[] = [];
	let projectionOverride: any[] | undefined;
	let serial = 0;
	let state: unknown = undefined;
	let stateWrites = 0;
	let nextAssessment: ComplexityAssessment | (() => Promise<ComplexityAssessment>) = {
		kind: "classified",
		probability: 0.1,
		durationMs: 5,
	};
	const assessedInputs: any[] = [];

	const addEntry = (entry: any) => {
		const full = { id: `e${++serial}`, ...entry };
		branch.push(full);
		return full;
	};
	const addMessage = (message: any) => addEntry({ type: "message", message });
	const addUser = (text = "task") =>
		addMessage({ role: "user", content: [{ type: "text", text }], timestamp: 0 });

	return {
		config,
		catalog,
		branch,
		assessedInputs,
		addEntry,
		addMessage,
		addUser,
		setProjection: (entries: any[] | undefined) => {
			projectionOverride = entries;
		},
		setProbability: (probability: number) => {
			nextAssessment = { kind: "classified", probability, durationMs: 5 };
		},
		setUnavailable: (reason: any = "error") => {
			nextAssessment = { kind: "unavailable", reason, durationMs: 5 };
		},
		setAssessment: (value: ComplexityAssessment | (() => Promise<ComplexityAssessment>)) => {
			nextAssessment = value;
		},
		get state(): RouteState | undefined {
			return state as RouteState | undefined;
		},
		set state(value: unknown) {
			state = value;
		},
		get stateWrites() {
			return stateWrites;
		},
		async dispatch(reason: "user" | "continuation" | "retry" | "direct" = "user", extra: Record<string, any> = {}): Promise<RouteDecision> {
			const projection = {
				entries:
					projectionOverride ??
					branch.map((sourceEntry) => ({
						sourceEntry,
						messages: sourceEntry.message ? [sourceEntry.message] : [],
					})),
			};
			const decision = await routeRequest(
				{
					reason,
					state,
					messages: [],
					thinkingLevel: extra.thinkingLevel ?? "medium",
					...extra,
				} as any,
				config,
				{
					branch: branch as any,
					leaf: branch.at(-1)?.id ?? null,
					projection: projection as any,
					exists: (provider, id) => catalog.has(`${provider}/${id}`),
					modelThinkingLevels: settingsLevels,
					assess: async (input) => {
						assessedInputs.push(input);
						return typeof nextAssessment === "function" ? nextAssessment() : nextAssessment;
					},
				},
			);
			if (decision.state !== undefined && decision.state !== state) {
				state = decision.state;
				stateWrites++;
			}
			return decision;
		},
	};
}

describe("adaptive engine: sticky execution and on-demand reassessment", () => {
	it("hands off standard -> implementation across providers, stays sticky on simple follow-ups, and upgrades on complex", async () => {
		const h = createHarness();
		h.addUser("rename variable");
		h.setProbability(0.1);

		const d1 = await h.dispatch("user");
		assert.deepEqual(d1.target, { provider: "p", id: "mid" });
		assert.equal(d1.reason, "initial");
		assert.equal(h.state?.slot, "standard");
		assert.equal(h.state?.handoff, "armed");

		// Successful write triggers cross-provider handoff to implementation with slot thinking.
		h.addMessage({ role: "toolResult", toolName: "edit", isError: false });
		const d2 = await h.dispatch("continuation");
		assert.deepEqual(d2.target, { provider: "p-fast", id: "cheap" });
		assert.equal(d2.thinkingLevel, "max");
		assert.equal(d2.reason, "handoff-write");
		assert.equal(h.state?.slot, "implementation");
		assert.equal(h.state?.stageSeq, 2);

		// Simple follow-up stays sticky on implementation (no ping-pong back to standard).
		h.addUser("also fix typo in comment");
		h.setProbability(0.15);
		const d3 = await h.dispatch("user");
		assert.deepEqual(d3.target, { provider: "p-fast", id: "cheap" });
		assert.equal(d3.reason, "stay-implementation");
		assert.equal(h.state?.slot, "implementation");
		assert.equal(h.state?.stageSeq, 2);

		// Unavailable classifier on follow-up also stays sticky on implementation.
		h.addUser("and format imports");
		h.setUnavailable("timeout");
		const d4 = await h.dispatch("user");
		assert.deepEqual(d4.target, { provider: "p-fast", id: "cheap" });
		assert.equal(d4.reason, "stay-unavailable");
		assert.equal(h.state?.slot, "implementation");

		// Complex new request upgrades to cross-provider complex model with its own slot thinking.
		h.addUser("redesign consensus protocol");
		h.setProbability(0.8);
		const d5 = await h.dispatch("user");
		assert.deepEqual(d5.target, { provider: "p-strong", id: "strong" });
		assert.equal(d5.thinkingLevel, "high");
		assert.equal(d5.reason, "upgrade");
		assert.equal(h.state?.slot, "complex");
		assert.equal(h.state?.handoff, "locked");
		assert.equal(h.state?.stageSeq, 3);
	});

	it("does not kick implementation back to standard on compaction by default, but upgrades if complex or resets if configured", async () => {
		const h = createHarness();
		h.addUser("simple task");
		h.setProbability(0.1);
		await h.dispatch("user");
		h.addMessage({ role: "toolResult", toolName: "write", isError: false });
		await h.dispatch("continuation");
		assert.equal(h.state?.slot, "implementation");

		// Default: auto-compaction keeps implementation when p < threshold.
		const c1 = h.addEntry({ type: "compaction", id: "c1" });
		h.setProbability(0.1);
		const afterCompact = await h.dispatch("continuation");
		assert.deepEqual(afterCompact.target, { provider: "p-fast", id: "cheap" });
		assert.equal(afterCompact.reason, "compaction-hold");
		assert.equal(h.state?.lastCompactionId, c1.id);

		// Same compaction is not re-evaluated.
		const countBefore = h.assessedInputs.length;
		await h.dispatch("continuation");
		assert.equal(h.assessedInputs.length, countBefore);

		// Compaction with complex classification upgrades to complex.
		h.addEntry({ type: "compaction", id: "c2" });
		h.setProbability(0.9);
		const upgraded = await h.dispatch("continuation");
		assert.deepEqual(upgraded.target, { provider: "p-strong", id: "strong" });
		assert.equal(upgraded.reason, "compaction-upgrade");

		// Explicit resetOnCompaction: true returns implementation to standard.
		const resetHarness = createHarness({ adaptive: { ...DEFAULT_CONFIG.adaptive, resetOnCompaction: true } });
		resetHarness.addUser("simple");
		resetHarness.setProbability(0.1);
		await resetHarness.dispatch("user");
		resetHarness.addMessage({ role: "toolResult", toolName: "write", isError: false });
		await resetHarness.dispatch("continuation");
		resetHarness.addEntry({ type: "compaction", id: "c3" });
		const resetResult = await resetHarness.dispatch("continuation");
		assert.deepEqual(resetResult.target, { provider: "p", id: "mid" });
		assert.equal(resetResult.reason, "compaction-reset");
		assert.equal(resetHarness.state?.slot, "standard");
	});

	it("respects minDwellTurns and completeInput before downgrading from complex to standard", async () => {
		const h = createHarness({ promptLimit: 20 });
		h.addUser("hard design");
		h.setProbability(0.9);
		await h.dispatch("user");
		assert.equal(h.state?.slot, "complex");
		assert.equal(h.state?.turnsInComplex, 0);
		h.addMessage({ role: "assistant", stopReason: "stop", content: "plan done" });

		// Turn 1 in complex: p <= downgradeThreshold, but turnsInComplex becomes 1 < minDwellTurns (2).
		h.addUser("simple 1");
		h.setProbability(0.1);
		const d1 = await h.dispatch("user");
		assert.equal(d1.target.id, "strong");
		assert.equal(d1.reason, "hold-dwell");
		assert.equal(h.state?.turnsInComplex, 1);
		h.addMessage({ role: "assistant", stopReason: "stop", content: "ok" });

		// Turn 2 with incomplete (truncated) input does not downgrade even when dwell is met.
		h.addUser("x".repeat(25));
		h.setProbability(0.05);
		const d2 = await h.dispatch("user");
		assert.equal(d2.target.id, "strong");
		assert.equal(d2.reason, "stay-complex");
		assert.equal(h.state?.turnsInComplex, 2);
		h.addMessage({ role: "assistant", stopReason: "stop", content: "ok" });

		// Turn 3 with complete simple input downgrades to standard and arms handoff.
		h.addUser("simple 3");
		h.setProbability(0.1);
		const d3 = await h.dispatch("user");
		assert.equal(d3.target.id, "mid");
		assert.equal(d3.reason, "downgrade");
		assert.equal(h.state?.slot, "standard");
		assert.equal(h.state?.handoff, "armed");
		assert.equal(h.state?.turnsInComplex, 0);

		h.addMessage({ role: "toolResult", toolName: "write", isError: false });
		const d4 = await h.dispatch("continuation");
		assert.equal(d4.target.id, "cheap");
		assert.equal(d4.reason, "handoff-write");
	});

	it("classifies on initial user turn even when previous model was a planning model (no blind shortcut)", async () => {
		const h = createHarness();
		h.addUser("very complex architecture redesign");
		h.setProbability(0.95);
		const decision = await h.dispatch("user", {
			previous: { model: { provider: "p", id: "mid" } },
		});
		assert.equal(h.assessedInputs.length, 1);
		assert.deepEqual(decision.target, { provider: "p-strong", id: "strong" });
		assert.equal(decision.reason, "initial");

		// When classifier is unavailable, previous planning model is still reused gracefully.
		const fallback = createHarness();
		fallback.addUser("task");
		fallback.setUnavailable("disabled");
		const reused = await fallback.dispatch("user", {
			previous: { model: { provider: "p-strong", id: "strong" } },
		});
		assert.deepEqual(reused.target, { provider: "p-strong", id: "strong" });
		assert.equal(reused.reason, "previous-reused");
	});

	it("enforces guarded handoff evidence without any context token cap and locks on missing target", async () => {
		const h = createHarness();
		h.addUser("moderate task");
		h.setProbability(0.35); // > handoffThreshold (0.2) but < threshold (0.5)
		await h.dispatch("user");
		assert.equal(h.state?.handoff, "locked");
		h.addMessage({ role: "toolResult", toolName: "write", isError: false });
		assert.equal((await h.dispatch("continuation")).target.id, "mid");

		// Missing implementation target locks handoff instead of crashing or re-scanning.
		const missing = createHarness();
		missing.addUser("easy");
		missing.setProbability(0.1);
		await missing.dispatch("user");
		missing.catalog.delete("p-fast/cheap");
		missing.addMessage({ role: "toolResult", toolName: "write", isError: false });
		const kept = await missing.dispatch("continuation");
		assert.equal(kept.target.id, "mid");
		assert.equal(kept.reason, "handoff-model-unavailable");
		assert.equal(missing.state?.handoff, "locked");
	});

	it("gracefully resets legacy v1-v3 or corrupted state instead of throwing", async () => {
		for (const legacy of [
			{ phase: "planning", model: "mid" },
			{ schemaVersion: 1, policyVersion: "adaptive-v3", slot: "complex", model: "strong" },
			{ version: 99, bogus: true },
		]) {
			const h = createHarness();
			h.addUser("fresh work");
			h.state = legacy;
			h.setProbability(0.8);
			const decision = await h.dispatch("user");
			assert.equal(decision.reason, "state-reset");
			assert.deepEqual(decision.target, { provider: "p-strong", id: "strong" });
			assert.equal(h.state?.version, 4);
		}
	});
});

describe("adaptive engine: thinking precedence, direct isolation, and retries", () => {
	it("never lets implementation thinking or settings.modelThinkingLevels hijack direct requests", async () => {
		const h = createHarness({}, { "p-fast/cheap": "max", "jev/auto": "high" });
		const directDefault = await h.dispatch("direct", { thinkingLevel: "off" });
		assert.deepEqual(directDefault.target, { provider: "p-fast", id: "cheap" });
		assert.equal(directDefault.thinkingLevel, "off");
		assert.equal(directDefault.state, undefined);

		const withExplicitDirect = createHarness({
			models: {
				complex: { provider: "p-strong", id: "strong", thinking: "high" },
				standard: { provider: "p", id: "mid" },
				implementation: { provider: "p-fast", id: "cheap", thinking: "max" },
				direct: { provider: "p-fast", id: "cheap", thinking: "low" },
			},
		});
		const directExplicit = await withExplicitDirect.dispatch("direct", { thinkingLevel: "off" });
		assert.equal(directExplicit.thinkingLevel, "low");
	});

	it("uses slot thinking by default and switches to manual when interactive request.thinkingLevel changes", async () => {
		const h = createHarness({}, { "jev/auto": "xhigh", "p/mid": "low" });
		h.addUser("hard work");
		h.setProbability(0.9);

		// Startup default: slot thinking ("high") wins over request.thinkingLevel ("medium") and ignores jev/auto key.
		const d1 = await h.dispatch("user", { thinkingLevel: "medium" });
		assert.equal(d1.thinkingLevel, "high");
		assert.equal(h.state?.thinkingMode, "slot");
		assert.equal(h.state?.lastRequestThinking, "medium");

		// Unchanged request.thinkingLevel keeps slot mode with zero extra state writes.
		const writes = h.stateWrites;
		const d2 = await h.dispatch("continuation", { thinkingLevel: "medium" });
		assert.equal(d2.thinkingLevel, "high");
		assert.equal(h.stateWrites, writes);

		// User cycles thinking level interactively (Shift+Tab -> "low"): router switches to manual and honors it.
		const d3 = await h.dispatch("continuation", { thinkingLevel: "low" });
		assert.equal(d3.thinkingLevel, "low");
		assert.equal(h.state?.thinkingMode, "manual");
		assert.equal(h.state?.lastRequestThinking, "low");

		// Subsequent turns stay manual until explicitly reset to auto.
		h.addUser("another hard task");
		const d4 = await h.dispatch("user", { thinkingLevel: "low" });
		assert.equal(d4.thinkingLevel, "low");
	});

	it("supports same-model differentiation by per-slot thinking level", async () => {
		const h = createHarness({
			models: {
				complex: { provider: "p", id: "sol", thinking: "high" },
				standard: { provider: "p", id: "sol", thinking: "low" },
				implementation: { provider: "p", id: "luna", thinking: "max" },
				direct: null,
			},
		});
		h.addUser("easy question");
		h.setProbability(0.1);
		const d1 = await h.dispatch("user", { thinkingLevel: "medium" });
		assert.equal(d1.target.id, "sol");
		assert.equal(d1.thinkingLevel, "low");
		assert.equal(h.state?.slot, "standard");

		h.addUser("hard architecture");
		h.setProbability(0.9);
		const d2 = await h.dispatch("user", { thinkingLevel: "medium" });
		assert.equal(d2.target.id, "sol");
		assert.equal(d2.thinkingLevel, "high");
		assert.equal(h.state?.slot, "complex");
		assert.equal(h.state?.stageSeq, 2);
	});

	it("keeps armed handoff on same-model retry, locks on different-model retry, and preserves pending compaction", async () => {
		const h = createHarness();
		h.addUser("easy edit");
		h.setProbability(0.1);
		await h.dispatch("user");
		const savedState = h.state;
		const writes = h.stateWrites;

		h.addEntry({ type: "compaction", id: "c1" });
		const sameRetry = await h.dispatch("retry", {
			failed: { model: { provider: "p", id: "mid" }, thinkingLevel: "high" },
		});
		assert.deepEqual(sameRetry.target, { provider: "p", id: "mid" });
		assert.equal(sameRetry.thinkingLevel, "high");
		assert.equal(sameRetry.reason, "retry-sticky");
		assert.equal(h.state, savedState);
		assert.equal(h.stateWrites, writes);
		assert.equal(h.state?.handoff, "armed");
		assert.equal(h.state?.lastCompactionId, null);

		// Different eligible failed model locks handoff and advances stageSeq.
		const diffRetry = await h.dispatch("retry", {
			failed: { model: { provider: "p-strong", id: "strong" }, thinkingLevel: "xhigh" },
		});
		assert.deepEqual(diffRetry.target, { provider: "p-strong", id: "strong" });
		assert.equal(diffRetry.thinkingLevel, "xhigh");
		assert.equal(h.state?.handoff, "locked");
		assert.equal(h.state?.stageSeq, 2);
		assert.equal(h.state?.lastCompactionId, null);
	});
});
