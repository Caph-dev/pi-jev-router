/** Real public pi SessionManager integration tests with deterministic classifier/catalog fixtures. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import factory, { summarizeClassifierUsage } from "../extensions/jev-router.ts";

const hostPath = process.env.PI_ROUTER_HOST_MODULE;
// A configured broken import must fail rather than silently turning into a skip.
const host = hostPath ? await import(hostPath.startsWith("/") ? pathToFileURL(hostPath).href : hostPath) : undefined;
const saved = process.env.JEV_ROUTER_CONFIG;
const dirs: string[] = [];

afterEach(() => {
	if (saved === undefined) delete process.env[CONFIG_ENV];
	else process.env[CONFIG_ENV] = saved;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CONFIG_ENV = "JEV_ROUTER_CONFIG";

function assistant(text: string) {
	return {
		role: "assistant",
		api: "test",
		provider: "p",
		model: "mid",
		stopReason: "stop",
		timestamp: Date.now(),
		content: [{ type: "text", text }],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function nativeUser(text: string) {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function stateOf(manager: any) {
	return manager
		.getBranch()
		.findLast(
			(entry: any) =>
				entry.type === "custom" &&
				entry.customType === "pi.virtual-model-state" &&
				entry.data?.provider === "jev" &&
				entry.data?.modelId === "auto",
		)?.data.state;
}

function setup(patch: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "jev-host-"));
	dirs.push(dir);
	const configFile = join(dir, "jev-router.json");
	writeFileSync(
		configFile,
		JSON.stringify({
			strategy: "adaptive",
			provider: "p",
			models: {
				complex: { provider: "p-strong", id: "strong", thinking: "high" },
				standard: "mid",
				implementation: { provider: "p-fast", id: "cheap", thinking: "max" },
				direct: null,
			},
			...patch,
		}),
	);
	process.env[CONFIG_ENV] = configFile;

	let definition: any;
	let activeManager: any;
	let usage: any;
	const commands = new Map<string, any>();

	(factory as any)({
		registerVirtualModel: (value: any) => {
			definition = value;
		},
		registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
		getSettings: () => ({}),
		appendEntry: (type: string, data: any) => activeManager.appendCustomEntry(type, data),
	});

	const models = new Map<string, any>([
		["p-strong/strong", { id: "strong", provider: "p-strong", contextWindow: 200_000, maxTokens: 32_000 }],
		["p/mid", { id: "mid", provider: "p", contextWindow: 150_000, maxTokens: 16_000 }],
		["p-fast/cheap", { id: "cheap", provider: "p-fast", contextWindow: 100_000, maxTokens: 8_000 }],
	]);
	const inputs: any[] = [];
	let probability = 0.1;

	return {
		dir,
		inputs,
		models,
		commands,
		set probability(value: number) {
			probability = value;
		},
		set usage(value: any) {
			usage = value;
		},
		async dispatch(manager: any, reason = "user", extra: Record<string, any> = {}) {
			activeManager = manager;
			const state = stateOf(manager);
			const result = await definition.route(
				{
					reason,
					state,
					thinkingLevel: extra.thinkingLevel ?? "medium",
					messages: host.convertToLlm(manager.buildSessionProjection().messages),
					...extra,
				},
				{
					sessionManager: manager,
					getContextUsage: () => ({ tokens: 100 }),
					modelRegistry: {
						find: (provider: string, id: string) => models.get(`${provider}/${id}`),
						findOfType: () => ({ provider: "typesafe", id: "jev-latest", api: "typesafe-system-one" }),
						classify: async (_model: any, input: any) => {
							inputs.push(input.state);
							return {
								stopReason: "stop",
								api: "typesafe-system-one",
								answers: { complexity: { type: "choice", probabilities: { complex: probability } } },
								usage,
							};
						},
					},
				},
			);
			if (result.state !== undefined && result.state !== state) {
				manager.appendCustomEntry("pi.virtual-model-state", {
					provider: "jev",
					modelId: "auto",
					state: result.state,
				});
			}
			return result;
		},
	};
}

const hostOptions = { skip: host ? false : "set PI_ROUTER_HOST_MODULE to the installed pi public entry" };

describe("real SessionManager: fixed strategy", () => {
	it("classifies visible native text despite context edits and injected custom messages", hostOptions, async () => {
		const h = setup({ strategy: "fixed" });
		const manager = host.SessionManager.inMemory(h.dir);
		const user = manager.appendMessage(nativeUser("RAW_SECRET"));
		manager.appendContextEdit(user, { content: [{ type: "text", text: "visible" }] });
		manager.appendCustomMessageEntry("injected", "CUSTOM_SECRET", false);

		await h.dispatch(manager);
		assert.deepEqual(h.inputs, [{ prompt: "visible" }]);
	});

	it("preserves armed handoff across retry and reopen, and resets cleanly when saved model disappears", hostOptions, async () => {
		const h = setup({ strategy: "fixed" });
		h.probability = 1;
		const manager = host.SessionManager.create(h.dir, h.dir);
		manager.appendMessage(nativeUser("first"));
		await h.dispatch(manager);

		manager.appendMessage({
			role: "toolResult",
			toolCallId: "w",
			toolName: "write",
			isError: false,
			content: [],
			timestamp: Date.now(),
		});
		const retry = await h.dispatch(manager, "retry", {
			failed: { model: h.models.get("p-strong/strong"), thinkingLevel: "high" },
		});
		assert.equal(retry.model.id, "strong");
		assert.equal(retry.thinkingLevel, "high");

		const reopened = host.SessionManager.open(manager.getSessionFile(), h.dir);
		assert.equal((await h.dispatch(reopened, "continuation")).model.id, "cheap");
		assert.equal(h.inputs.length, 1);

		h.models.delete("p-fast/cheap");
		const recovered = await h.dispatch(reopened, "continuation");
		assert.equal(recovered.model.id, "mid");
		assert.equal(stateOf(reopened).handoff, "locked");
	});
});

describe("real SessionManager: v4 adaptive lifecycle", () => {
	it("persists v4 state across reopen, stays sticky in implementation across simple follow-ups, and upgrades on complex", hostOptions, async () => {
		const h = setup();
		const manager = host.SessionManager.create(h.dir, h.dir);
		manager.appendMessage(nativeUser("simple edit"));
		await h.dispatch(manager);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "w",
			toolName: "codemode",
			isError: true,
			content: [],
			timestamp: Date.now(),
			nestedCalls: { complete: false, calls: [{ id: "w/1", name: "write", status: "ok", durationMs: 1 }] },
		});
		const handedOff = await h.dispatch(manager, "continuation");
		assert.equal(handedOff.model.id, "cheap");
		assert.equal(handedOff.model.provider, "p-fast");
		assert.equal(handedOff.thinkingLevel, "max");

		const reopened = host.SessionManager.open(manager.getSessionFile(), h.dir);
		reopened.appendMessage(assistant("done"));
		reopened.appendMessage(nativeUser("one more tiny tweak"));
		h.probability = 0.1;
		const sticky = await h.dispatch(reopened, "user");
		assert.equal(sticky.model.id, "cheap");
		assert.equal(stateOf(reopened).slot, "implementation");

		reopened.appendMessage(assistant("done"));
		reopened.appendMessage(nativeUser("redesign the distributed protocol"));
		h.probability = 0.9;
		const upgraded = await h.dispatch(reopened, "user");
		assert.equal(upgraded.model.id, "strong");
		assert.equal(upgraded.model.provider, "p-strong");
		assert.equal(upgraded.thinkingLevel, "high");
	});

	it("gracefully resets a persisted legacy v3 state entry on reopen without throwing", hostOptions, async () => {
		const h = setup();
		const manager = host.SessionManager.create(h.dir, h.dir);
		manager.appendCustomEntry("pi.virtual-model-state", {
			provider: "jev",
			modelId: "auto",
			state: { schemaVersion: 1, policyVersion: "adaptive-v3", phase: "implementation", slot: "implementation", model: "cheap" },
		});
		manager.appendMessage(nativeUser("new work"));
		const reopened = host.SessionManager.open(manager.getSessionFile(), h.dir);
		h.probability = 0.85;
		const routed = await h.dispatch(reopened, "user");
		assert.equal(routed.model.id, "strong");
		assert.equal(stateOf(reopened).version, 4);
	});

	it("handles compaction without kicking implementation back to standard and evaluates each compaction once", hostOptions, async () => {
		const h = setup();
		const manager = host.SessionManager.inMemory(h.dir);
		const u1 = manager.appendMessage(nativeUser("task"));
		await h.dispatch(manager);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "w",
			toolName: "write",
			isError: false,
			content: [],
			timestamp: Date.now(),
		});
		assert.equal((await h.dispatch(manager, "continuation")).model.id, "cheap");

		const c1 = manager.appendCompaction("summary", u1, 1000);
		h.probability = 0.1;
		assert.equal((await h.dispatch(manager, "continuation")).model.id, "cheap");
		assert.equal(stateOf(manager).lastCompactionId, c1);
		assert.equal(h.inputs.length, 2);

		await h.dispatch(manager, "continuation");
		assert.equal(h.inputs.length, 2);
	});

	it("isolates forks, preserves classifier usage ledger, and respects context edits", hostOptions, async () => {
		const h = setup();
		h.usage = { input: 10, output: 3, cacheRead: 2, cacheWrite: 0, totalTokens: 15 };
		const manager = host.SessionManager.create(h.dir, h.dir);
		const u1 = manager.appendMessage(nativeUser("RAW_SECRET"));
		manager.appendContextEdit(u1, { content: [{ type: "text", text: "visible" }] });
		await h.dispatch(manager);
		const ancestorLeaf = manager.getLeafId();
		const initialUsage = summarizeClassifierUsage(manager);
		assert.equal(initialUsage.calls, 1);
		assert.equal(initialUsage.tokens.totalTokens, 15);
		assert.doesNotMatch(JSON.stringify(h.inputs), /RAW_SECRET/);

		manager.appendMessage(assistant("reply"));
		manager.appendMessage(nativeUser("complex follow-up"));
		h.probability = 0.9;
		await h.dispatch(manager);
		assert.equal(stateOf(manager).slot, "complex");
		assert.equal(summarizeClassifierUsage(manager).calls, 2);

		const source = host.SessionManager.open(manager.getSessionFile(), h.dir);
		const forkFile = source.createBranchedSession(ancestorLeaf);
		const fork = host.SessionManager.open(forkFile, h.dir);
		assert.equal(stateOf(fork).slot, "standard");
		assert.deepEqual(summarizeClassifierUsage(fork), initialUsage);
		assert.doesNotMatch(JSON.stringify(manager.buildSessionProjection().messages), /classifier-usage|callId/);
	});

	it("merges consecutive steering native user messages in real projection", hostOptions, async () => {
		const h = setup();
		const manager = host.SessionManager.inMemory(h.dir);
		manager.appendMessage(nativeUser("Primary architecture task"));
		manager.appendMessage(nativeUser("Also make it lock-free"));
		await h.dispatch(manager);
		assert.equal(h.inputs[0].current, "Primary architecture task\n\nAlso make it lock-free");
	});
});
