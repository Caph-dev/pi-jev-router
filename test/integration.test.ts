import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";

import factory, { summarizeClassifierUsage } from "../extensions/jev-router.ts";
import { AGENT_DIR_ENV, CONFIG_ENV, DEBUG_ENV } from "../extensions/lib/config.ts";

const saved = {
	config: process.env[CONFIG_ENV],
	agentDir: process.env[AGENT_DIR_ENV],
	debug: process.env[DEBUG_ENV],
};
const tempDirs: string[] = [];

function tempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-router-int-")));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	mock.restoreAll();
	if (saved.config === undefined) delete process.env[CONFIG_ENV];
	else process.env[CONFIG_ENV] = saved.config;
	if (saved.agentDir === undefined) delete process.env[AGENT_DIR_ENV];
	else process.env[AGENT_DIR_ENV] = saved.agentDir;
	if (saved.debug === undefined) delete process.env[DEBUG_ENV];
	else process.env[DEBUG_ENV] = saved.debug;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupExtension(patch: Record<string, unknown> = {}, settingsLevels: Record<string, string> = {}) {
	const dir = tempDir();
	const configPath = join(dir, "jev-router.json");
	writeFileSync(
		configPath,
		JSON.stringify({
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
	process.env[CONFIG_ENV] = configPath;

	let definition: any;
	const registeredModels: any[] = [];
	const commands = new Map<string, any>();
	const events = new Map<string, any>();
	const entries: any[] = [];
	const branch: any[] = entries;
	let serial = 0;

	const pi: any = {
		getSettings: () => ({ modelThinkingLevels: settingsLevels }),
		registerVirtualModel: (def: any) => {
			definition = def;
			registeredModels.push(def);
		},
		registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
		on: (name: string, fn: any) => events.set(name, fn),
		appendEntry: (customType: string, data: any) => {
			entries.push({ type: "custom", customType, data, id: `c${++serial}` });
		},
	};
	factory(pi);
	assert.ok(definition, "extension must register virtual model");

	const catalog = new Map<string, any>([
		["p-strong/strong", { provider: "p-strong", id: "strong", contextWindow: 200_000, maxTokens: 32_000 }],
		["p/mid", { provider: "p", id: "mid", contextWindow: 150_000, maxTokens: 16_000 }],
		["p-fast/cheap", { provider: "p-fast", id: "cheap", contextWindow: 64_000, maxTokens: 8_000 }],
	]);
	let classifierModel: any = {
		provider: "typesafe",
		id: "jev-latest",
		api: "typesafe-system-one",
		cost: { input: 1 },
	};
	let classifyResult: any = {
		stopReason: "stop",
		api: "typesafe-system-one",
		answers: { complexity: { type: "choice", probabilities: { complex: 0.1 } } },
		usage: { input: 12, output: 3, totalTokens: 15, cost: { total: 0.01 } },
	};
	let classifyCount = 0;
	const notices: Array<{ text: string; level: string }> = [];

	const sessionManager: any = {
		getSessionId: () => "s1",
		getBranch: () => branch,
		getEntries: () => entries,
		getLeafId: () => branch.at(-1)?.id ?? null,
		buildSessionProjection: () => ({
			entries: branch.map((sourceEntry) => ({
				sourceEntry,
				messages: sourceEntry.message ? [sourceEntry.message] : [],
			})),
		}),
	};

	const ctx: any = {
		hasUI: true,
		ui: {
			notify: (text: string, level = "info") => notices.push({ text, level }),
		},
		sessionManager,
		getContextUsage: () => ({ tokens: 2000 }),
		modelRegistry: {
			find: (provider: string, id: string) => catalog.get(`${provider}/${id}`),
			findOfType: (_type: string, provider: string, id: string) =>
				classifierModel && classifierModel.provider === provider && classifierModel.id === id
					? classifierModel
					: undefined,
			classify: async (...args: any[]) => {
				classifyCount++;
				return typeof classifyResult === "function" ? classifyResult(...args) : classifyResult;
			},
		},
	};

	const currentBranchState = () => {
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i];
			if (e.type === "custom" && e.customType === "pi.virtual-model-state") {
				return e.data?.state;
			}
		}
		return undefined;
	};

	return {
		configPath,
		definition,
		registeredModels,
		commands,
		events,
		entries,
		branch,
		catalog,
		notices,
		ctx,
		get classifyCount() {
			return classifyCount;
		},
		setClassifierModel: (m: any) => {
			classifierModel = m;
		},
		setClassifyResult: (r: any) => {
			classifyResult = r;
		},
		addUser: (text = "hello") => {
			const e = { type: "message", id: `u${++serial}`, message: { role: "user", content: text } };
			branch.push(e);
			return e;
		},
		addToolResult: (msg: any) => {
			const e = { type: "message", id: `t${++serial}`, message: { role: "toolResult", ...msg } };
			branch.push(e);
			return e;
		},
		state: currentBranchState,
		async dispatch(reason = "user", extra: Record<string, any> = {}) {
			const state = currentBranchState();
			const result = await definition.route(
				{ reason, state, messages: [], thinkingLevel: extra.thinkingLevel ?? "medium", ...extra },
				ctx,
			);
			if (result.state !== undefined && result.state !== state) {
				pi.appendEntry("pi.virtual-model-state", { provider: "jev", modelId: "auto", state: result.state });
			}
			return result;
		},
		async runCommand(args: string, customCtx = ctx) {
			await commands.get("jev-router").handler(args, customCtx);
		},
	};
}

describe("extension entrypoint integration", () => {
	it("never rewrites user config files or creates jev-router-state.json on startup", () => {
		const h = setupExtension({ strategy: "fixed" });
		assert.equal(h.events.has("session_start"), false);
		assert.equal(h.notices.length, 0);
	});

	it("does not mutate virtual model limits on direct calls, but syncs before first agent-loop response", async () => {
		const h = setupExtension();
		const initialWindow = h.definition.contextWindow;
		const directRoute = await h.dispatch("direct", { thinkingLevel: "off" });
		assert.equal(directRoute.model.id, "cheap");
		assert.equal(directRoute.thinkingLevel, "off");
		// Direct call with smaller model (64k) must not mutate virtual model limits (272k).
		assert.equal(h.definition.contextWindow, initialWindow);
		assert.equal(h.registeredModels.length, 1);

		// First agent-loop route without previous response syncs limits to routed model (150k).
		h.addUser("simple");
		const first = await h.dispatch("user");
		assert.equal(first.model.id, "mid");
		assert.equal(h.definition.contextWindow, 150_000);
		assert.equal(h.registeredModels.length, 2);

		// Subsequent routes with previous response let pi handle limits natively (no extra re-registration).
		h.addToolResult({ toolName: "write", isError: false });
		await h.dispatch("continuation", { previous: { model: first.model } });
		assert.equal(h.registeredModels.length, 2);
	});

	it("reports clear configuration error when target model is missing from catalog", async () => {
		const h = setupExtension();
		h.catalog.delete("p/mid");
		h.addUser("hello");
		await assert.rejects(
			() => h.dispatch("user"),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.match(err.message, /p\/mid is not in the catalog/);
				assert.match(err.message, /pi --list-models/);
				assert.ok(err.message.includes(h.configPath));
				return true;
			},
		);
	});

	it("redacts prompt, tool, and provider error secrets from debug logs and diagnostics", async () => {
		const logs: string[] = [];
		mock.method(console, "error", (...args: unknown[]) => void logs.push(args.join(" ")));

		const h = setupExtension({ debug: true, diagnostics: { record: true } });
		h.addUser("TOP_SECRET_PROMPT");
		h.setClassifyResult(() => {
			throw new Error("TOP_SECRET_API_KEY");
		});
		await h.dispatch("user");

		assert.doesNotMatch(logs.join("\n"), /TOP_SECRET_PROMPT|TOP_SECRET_API_KEY/);
		const customEntries = h.entries.filter((e) => e.type === "custom");
		assert.ok(customEntries.length >= 3);
		assert.doesNotMatch(JSON.stringify(customEntries), /TOP_SECRET_PROMPT|TOP_SECRET_API_KEY/);
	});

	it("aborts cleanly on caller cancellation without persisting state", async () => {
		const h = setupExtension();
		h.addUser("task");
		const controller = new AbortController();
		h.setClassifyResult(() => {
			controller.abort();
			return new Promise(() => {});
		});
		await assert.rejects(() => h.dispatch("user", { signal: controller.signal }), { name: "AbortError" });
		assert.equal(h.state(), undefined);
		assert.equal(summarizeClassifierUsage(h.ctx.sessionManager).calls, 1);
	});
});

describe("/jev-router command surface", () => {
	it("shows config, adaptive settings, catalog availability, and live branch state in status", async () => {
		const h = setupExtension();
		h.catalog.delete("p-strong/strong");
		h.setClassifierModel(undefined);

		await h.runCommand("status");
		const beforeText = h.notices.at(-1)!.text;
		assert.match(beforeText, /strategy: adaptive/);
		assert.match(beforeText, /complex:\s+p-strong\/strong:high \[missing\]/);
		assert.match(beforeText, /standard:\s+p\/mid \[ok\]/);
		assert.match(beforeText, /implementation:\s+p-fast\/cheap:max \[ok\]/);
		assert.match(beforeText, /classifier: typesafe\/jev-latest \(timeout 3000ms\) \[missing\]/);
		assert.match(beforeText, /adaptive: handoff=guarded/);
		assert.match(beforeText, /branch state: uninitialized/);

		h.addUser("simple edit");
		await h.dispatch("user");
		await h.runCommand("status");
		const afterText = h.notices.at(-1)!.text;
		assert.match(afterText, /branch state: slot=standard, model=p\/mid, stage=1, handoff=locked/);
	});

	it("supports reset and thinking subcommands on the active branch", async () => {
		const h = setupExtension();
		h.addUser("easy task");
		await h.dispatch("user");
		h.addToolResult({ toolName: "write", isError: false });
		await h.dispatch("continuation");
		assert.equal(h.state()?.slot, "implementation");

		// Pin thinking level explicitly.
		await h.runCommand("thinking low");
		assert.equal(h.notices.at(-1)?.level, "info");
		assert.equal((await h.dispatch("continuation")).thinkingLevel, "low");

		// Restore automatic slot thinking (implementation -> max).
		await h.runCommand("thinking auto");
		assert.equal((await h.dispatch("continuation")).thinkingLevel, "max");

		// Reset branch state so next user message classifies fresh.
		await h.runCommand("reset");
		assert.equal(h.state(), null);
		h.addUser("new task");
		h.setClassifyResult({
			stopReason: "stop",
			answers: { complexity: { type: "choice", probabilities: { complex: 0.9 } } },
		});
		const fresh = await h.dispatch("user");
		assert.equal(fresh.model.id, "strong");
		assert.equal(fresh.thinkingLevel, "high");
	});

	it("renders usage in both readable text (with apis) and JSON, and works headlessly", async () => {
		const h = setupExtension();
		h.addUser("task");
		await h.dispatch("user");

		await h.runCommand("usage");
		const text = h.notices.at(-1)!.text;
		assert.match(text, /Classifier usage \(branch\): 1 calls/);
		assert.match(text, /apis: typesafe-system-one/);

		await h.runCommand("usage --json");
		const parsed = JSON.parse(h.notices.at(-1)!.text);
		assert.equal(parsed.calls, 1);
		assert.deepEqual(parsed.apis, ["typesafe-system-one"]);

		const stdout: string[] = [];
		const stderr: string[] = [];
		mock.method(console, "log", (...parts: unknown[]) => void stdout.push(parts.join(" ")));
		mock.method(console, "error", (...parts: unknown[]) => void stderr.push(parts.join(" ")));
		const headless = { ...h.ctx, hasUI: false };

		await h.runCommand("help", headless);
		await h.runCommand("bogus", headless);
		assert.equal(stdout.length, 1);
		assert.match(stdout[0], /^Usage: \/jev-router <command>/);
		assert.equal(stderr.length, 1);
		assert.match(stderr[0], /^Unknown command "bogus"/);
	});
});
