import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_CONFIG } from "../extensions/lib/config.ts";
import { routeRequest } from "../extensions/lib/engine.ts";
import type { ComplexityAssessment, RouterConfig, RouteState } from "../extensions/lib/types.ts";

function createFixedHarness(overrides: Partial<RouterConfig> = {}) {
	const config: RouterConfig = {
		...DEFAULT_CONFIG,
		strategy: "fixed",
		provider: "p",
		models: {
			complex: { provider: "p", id: "strong", thinking: "high" },
			standard: { provider: "p", id: "mid" },
			implementation: { provider: "p-impl", id: "cheap", thinking: "max" },
			direct: null,
			...(overrides.models ?? {}),
		},
		...overrides,
	};
	const catalog = new Set<string>([
		`${config.models.complex.provider}/${config.models.complex.id}`,
		`${config.models.standard.provider}/${config.models.standard.id}`,
		...(config.models.implementation
			? [`${config.models.implementation.provider}/${config.models.implementation.id}`]
			: []),
	]);

	const branch: any[] = [];
	let serial = 0;
	let state: unknown = undefined;
	let writes = 0;
	let nextAssessment: ComplexityAssessment = { kind: "classified", probability: 0.9, durationMs: 4 };
	const inputs: any[] = [];

	const addMessage = (message: any) => {
		const entry = { id: `e${++serial}`, type: "message", message };
		branch.push(entry);
		return entry;
	};
	const addUser = (text = "task") => addMessage({ role: "user", content: [{ type: "text", text }] });

	return {
		config,
		catalog,
		branch,
		inputs,
		addMessage,
		addUser,
		setProbability: (probability: number) => {
			nextAssessment = { kind: "classified", probability, durationMs: 4 };
		},
		setUnavailable: (reason: any = "error") => {
			nextAssessment = { kind: "unavailable", reason, durationMs: 4 };
		},
		get state(): RouteState | undefined {
			return state as RouteState | undefined;
		},
		set state(v: unknown) {
			state = v;
		},
		get writes() {
			return writes;
		},
		async dispatch(reason: "user" | "continuation" | "retry" | "direct" = "user", extra: Record<string, any> = {}) {
			const projection = {
				entries: branch.map((sourceEntry) => ({
					sourceEntry,
					messages: sourceEntry.message ? [sourceEntry.message] : [],
				})),
			};
			const decision = await routeRequest(
				{ reason, state, messages: [], thinkingLevel: extra.thinkingLevel ?? "medium", ...extra } as any,
				config,
				{
					branch: branch as any,
					leaf: branch.at(-1)?.id ?? null,
					projection: projection as any,
					exists: (provider, id) => catalog.has(`${provider}/${id}`),
					modelThinkingLevels: {},
					assess: async (input) => {
						inputs.push(input);
						return nextAssessment;
					},
				},
			);
			if (decision.state !== undefined && decision.state !== state) {
				state = decision.state;
				writes++;
			}
			return decision;
		},
	};
}

describe("fixed engine: one-time classification and write handoff", () => {
	it("classifies once with state.prompt, hands off after outer or nested write, and never reclassifies", async () => {
		const h = createFixedHarness();
		h.addUser("complex feature");
		h.setProbability(0.8);

		const d1 = await h.dispatch("user");
		assert.deepEqual(d1.target, { provider: "p", id: "strong" });
		assert.equal(d1.thinkingLevel, "high");
		assert.deepEqual(h.inputs, [{ prompt: "complex feature" }]);

		// Failed write does not hand off.
		h.addMessage({ role: "toolResult", toolName: "write", isError: true });
		assert.equal((await h.dispatch("continuation")).target.id, "strong");

		// Nested ok write inside codemode hands off across providers.
		h.addMessage({
			role: "toolResult",
			toolName: "codemode",
			isError: true,
			nestedCalls: { complete: false, calls: [{ name: "write", status: "ok" }] },
		});
		const d2 = await h.dispatch("continuation");
		assert.deepEqual(d2.target, { provider: "p-impl", id: "cheap" });
		assert.equal(d2.thinkingLevel, "max");
		assert.equal(d2.reason, "handoff-write");

		// Later complex user prompts stay on implementation with zero extra classification.
		h.addUser("another huge redesign");
		const d3 = await h.dispatch("user");
		assert.deepEqual(d3.target, { provider: "p-impl", id: "cheap" });
		assert.equal(h.inputs.length, 1);
		assert.equal(h.writes, 2);
	});

	it("preserves armed handoff across same-model retry and ignores writes before the current user turn", async () => {
		const h = createFixedHarness();
		h.addUser("turn 1");
		await h.dispatch("user");

		h.addMessage({ role: "toolResult", toolName: "write", isError: false });
		const retry = await h.dispatch("retry", {
			failed: { model: { provider: "p", id: "strong" }, thinkingLevel: "xhigh" },
		});
		assert.equal(retry.target.id, "strong");
		assert.equal(retry.thinkingLevel, "xhigh");
		assert.equal(h.state?.handoff, "armed");

		// New user message supersedes turn 1's write until turn 2 writes.
		h.addUser("turn 2");
		assert.equal((await h.dispatch("continuation")).target.id, "strong");

		h.addMessage({ role: "toolResult", toolName: "edit", isError: false });
		assert.equal((await h.dispatch("continuation")).target.id, "cheap");
	});

	it("falls back to standard when classification is unavailable and respects null implementation", async () => {
		const h = createFixedHarness({
			models: {
				complex: { provider: "p", id: "strong" },
				standard: { provider: "p", id: "mid" },
				implementation: null,
				direct: null,
			},
		});
		h.addUser("task");
		h.setUnavailable("error");
		const d1 = await h.dispatch("user");
		assert.equal(d1.target.id, "mid");
		assert.equal(h.state?.handoff, "locked");

		h.addMessage({ role: "toolResult", toolName: "write", isError: false });
		assert.equal((await h.dispatch("continuation")).target.id, "mid");
	});
});
