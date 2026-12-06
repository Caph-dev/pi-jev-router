/** Opt-in real SDK/LLM smoke for v4. Never discovered by npm test; no personal resources loaded. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import router, { summarizeClassifierUsage } from "../extensions/jev-router.ts";

assert.equal(process.env.JEV_ROUTER_LIVE, "1", "Set JEV_ROUTER_LIVE=1 to authorize billable calls");
assert.ok(process.env.PI_ROUTER_HOST_MODULE, "Set PI_ROUTER_HOST_MODULE to the installed pi public entry");

const host = await import(pathToFileURL(resolve(process.env.PI_ROUTER_HOST_MODULE)).href);
const scenario = process.argv[2] ?? "core";
assert.ok(["core", "fixed", "cancel", "retry"].includes(scenario));

const root = mkdtempSync(join(tmpdir(), "jev-live-"));
const provider = process.env.JEV_ROUTER_LIVE_PROVIDER ?? "openai-codex";
const complexModel = process.env.JEV_ROUTER_LIVE_COMPLEX ?? "gpt-6.1-sol";
const standardModel = process.env.JEV_ROUTER_LIVE_STANDARD ?? "gpt-6.1-terra";
const implModel = process.env.JEV_ROUTER_LIVE_IMPL ?? "gpt-6-luna";

const configured = JSON.parse(readFileSync(join(homedir(), ".pi/agent/models.json"), "utf8")).providers?.[provider];
assert.ok(configured, `Configured provider "${provider}" must exist in ~/.pi/agent/models.json (set JEV_ROUTER_LIVE_PROVIDER)`);
const targetIds = [...new Set([complexModel, standardModel, implModel])];
const providerConfig = {
	...configured,
	models: configured.models.filter((m: any) => targetIds.includes(m.id)),
};
assert.equal(providerConfig.models.length, targetIds.length, `Missing expected models in provider "${provider}"`);

const evidence: any = {
	scriptSha256: createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex"),
	config: {
		classifierTimeoutMs: 3000,
		handoffPolicy: "guarded",
		handoffThreshold: 0.2,
		resetOnCompaction: false,
		thinking: "low",
	},
	scenario,
	startedAt: new Date().toISOString(),
	node: process.version,
	hostVersion: JSON.parse(readFileSync(join(dirname(process.env.PI_ROUTER_HOST_MODULE), "../package.json"), "utf8")).version,
	provider,
	models: { complex: complexModel, standard: standardModel, implementation: implModel, direct: implModel },
	checks: [],
	runs: [],
};

let active: any;
let httpCount = 0;
let chatCount = 0;
const savedConfig = process.env.JEV_ROUTER_CONFIG;
const savedDebug = process.env.JEV_ROUTER_DEBUG;
const nativeFetch = globalThis.fetch;

globalThis.fetch = (async (input: any, init: any) => {
	assert.ok(++httpCount <= 64, "HTTP request budget exceeded");
	const h = active;
	if (h?.classifying) {
		h.events.push({ type: "classifier-http-start" });
		const request = nativeFetch(input, init);
		if (h.cancelOnClassifier && !h.abortRequested) {
			h.abortRequested = true;
			h.abortTimer = setTimeout(() => {
				h.events.push({ type: "caller-abort" });
				h.abortPromise = h.session.abort();
			}, 25);
		}
		return request;
	}
	if (h?.faultArmed) {
		h.events.push({ type: "injected-http-503" });
		return new Response(
			JSON.stringify({ error: { message: "503 temporarily unavailable: injected live smoke fault", type: "server_error" } }),
			{ status: 503, headers: { "content-type": "application/json" } },
		);
	}
	return nativeFetch(input, init);
}) as typeof fetch;

let deadlineExceeded = false;
const wallTimer = setTimeout(() => {
	deadlineExceeded = true;
	active?.session?.abortCompaction();
	void active?.session?.abort();
}, 600_000);

async function bounded(h: any, operation: () => Promise<any>) {
	assert.equal(deadlineExceeded, false, "Overall live-test deadline exceeded");
	let expired = false;
	const timer = setTimeout(() => {
		expired = true;
		h.session.abortCompaction();
		void h.session.abort();
	}, 90_000);
	try {
		const result = await operation();
		assert.equal(expired || deadlineExceeded, false, "Live operation timed out");
		return result;
	} finally {
		clearTimeout(timer);
	}
}

function stateOf(manager: any) {
	return manager
		.getBranch()
		.findLast(
			(e: any) =>
				e.type === "custom" &&
				e.customType === "pi.virtual-model-state" &&
				e.data?.provider === "jev" &&
				e.data?.modelId === "auto",
		)?.data.state;
}

function publicState(state: any) {
	if (!state) return null;
	return Object.fromEntries(
		["version", "strategy", "slot", "provider", "model", "handoff", "stageSeq", "lastUserEntryId", "handoffAnchorId", "turnsInComplex", "lastCompactionId"].map(
			(k) => [k, state[k]],
		),
	);
}

function check(name: string) {
	evidence.checks.push(name);
	console.log("PASS " + name);
}

function assistants(manager: any) {
	return manager
		.getEntries()
		.filter((e: any) => e.type === "message" && e.message.role === "assistant")
		.map((e: any) => e.message);
}

function persist() {
	writeFileSync(join(root, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
}

async function open(label: string, options: any = {}) {
	assert.equal(deadlineExceeded, false, "Overall live-test deadline exceeded");
	const dir = join(root, label);
	mkdirSync(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const cwd = options.cwd ?? join(dir, "workspace");
	mkdirSync(cwd, { recursive: true });
	const config = join(dir, "jev-router.json");
	writeFileSync(
		config,
		JSON.stringify({
			strategy: options.strategy ?? "adaptive",
			provider,
			models: {
				complex: { id: complexModel, thinking: "low" },
				standard: { id: standardModel, thinking: "low" },
				implementation: { id: implModel, thinking: "low" },
				direct: { id: implModel, thinking: "off" },
			},
			classifier: options.classifier === false ? null : { provider: "typesafe", id: "jev-latest", timeoutMs: 3000 },
			debug: false,
		}),
		{ mode: 0o600 },
	);
	process.env.JEV_ROUTER_CONFIG = config;
	delete process.env.JEV_ROUTER_DEBUG;

	const runtime = await host.ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(agentDir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	runtime.registerProvider(provider, providerConfig);
	if (process.env.TYPESAFE_API_KEY) await runtime.setRuntimeApiKey("typesafe", process.env.TYPESAFE_API_KEY);
	assert.ok(runtime.hasConfiguredAuth(provider), "Authorized provider authentication unavailable");

	const h: any = { label, dir, cwd, runtime, routes: [], classifiers: [], events: [], dispatches: [], classifying: 0, pending: new Set() };
	active = h;
	const manager = options.sessionFile
		? host.SessionManager.open(options.sessionFile, join(dir, "sessions"))
		: host.SessionManager.create(cwd, join(dir, "sessions"));
	h.manager = manager;

	const nativeClassify = runtime.classify.bind(runtime);
	runtime.classify = async (...args: any[]) => {
		const pendingUsage = summarizeClassifierUsage(manager);
		assert.equal(pendingUsage.pendingCalls, 1, "Classification attempt must be durable before HTTP");
		h.classifying++;
		const started = performance.now();
		const pending = nativeClassify(...args);
		h.pending.add(pending);
		try {
			const result = await pending;
			h.classifiers.push({
				stopReason: result.stopReason,
				probability: result.answers?.complexity?.probabilities?.complex,
				durationMs: Math.round(performance.now() - started),
				usage: result.usage,
			});
			h.events.push({ type: "classifier-end", stopReason: result.stopReason });
			return result;
		} finally {
			h.classifying--;
			h.pending.delete(pending);
		}
	};

	const nativeResolve = runtime.resolveModel.bind(runtime);
	runtime.resolveModel = async (model: any, messages: any, opts: any) => {
		const result = await nativeResolve(model, messages, opts);
		h.routes.push({
			reason: opts.reason,
			model: result.model.id,
			thinkingLevel: result.thinkingLevel,
			failedModel: opts.failed?.model,
			failedThinkingLevel: opts.failed?.thinkingLevel,
			state: publicState(result.state ?? opts.state),
		});
		return result;
	};

	const nativeStream = runtime.streamSimple.bind(runtime);
	runtime.streamSimple = (model: any, context: any, opts: any) => {
		assert.ok(++chatCount <= 32, "Chat request budget exceeded");
		assert.equal(model.provider, provider);
		assert.ok(targetIds.includes(model.id));
		const state = publicState(stateOf(manager));
		const route = h.routes.at(-1);
		if (route?.reason !== "direct") {
			assert.deepEqual(state, route?.state, "Persisted state must match resolved route before dispatch");
			assert.equal(state?.model, model.id);
		}
		h.dispatches.push({ model: model.id, stateBeforeDispatch: state });
		return nativeStream(model, context, { ...opts, maxTokens: 2048 });
	};

	const settings = host.SettingsManager.inMemory({
		compaction: { enabled: false, reserveTokens: 2048, keepRecentTokens: 1 },
		cacheWarming: "off",
		transport: "sse",
		retry: { enabled: true, maxRetries: 1, baseDelayMs: 10, provider: { maxRetries: 0, timeoutMs: 90_000 } },
		codemode: { mode: "only" },
	});
	const loader = new host.DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [router, host.createCodemodeExtension({ mode: "only" })],
		systemPrompt:
			"You are running an isolated router smoke test. Only write files named by the user in this workspace. Do not browse or run shell commands. Use codemode for all tool calls. Keep answers under 80 words. After one successful requested write, stop calling tools and give a brief confirmation.",
	});
	await loader.reload();
	assert.equal(loader.getExtensions().errors.length, 0, "Extension loading failed");

	const selected = runtime.getModel("jev", "auto");
	const { session } = await host.createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		model: selected ?? runtime.getModel(provider, standardModel),
		resourceLoader: loader,
		settingsManager: settings,
		sessionManager: manager,
		thinkingLevel: "low",
		tools: ["codemode", "write", "read"],
	});
	h.session = session;
	await session.bindExtensions({});
	const virtual = runtime.getModel("jev", "auto");
	assert.ok(virtual);
	if (session.model.provider !== "jev") await session.setModel(virtual);
	assert.equal(session.model.provider, "jev");

	session.subscribe((event: any) => {
		if (event.type === "auto_retry_start") {
			h.faultArmed = false;
			h.events.push({ type: event.type, attempt: event.attempt });
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			h.events.push({
				type: "assistant-end",
				model: event.message.model,
				thinkingLevel: event.message.thinkingLevel,
				stopReason: event.message.stopReason,
			});
		}
	});

	h.close = () => {
		clearTimeout(h.abortTimer);
		session.dispose();
		evidence.runs.push({
			label,
			sessionFile: manager.getSessionFile(),
			routes: h.routes,
			classifierUsage: summarizeClassifierUsage(manager),
			classifiers: h.classifiers,
			dispatches: h.dispatches,
			events: h.events,
			finalState: publicState(stateOf(manager)),
		});
		persist();
	};
	return h;
}

async function prompt(h: any, text: string) {
	console.log("RUN " + h.label);
	active = h;
	const timer = setTimeout(() => {
		void h.session.abort();
	}, 90_000);
	try {
		await h.session.prompt(text);
		await h.session.waitForIdle();
		const last = assistants(h.manager).at(-1);
		assert.ok(last && last.stopReason !== "error" && last.stopReason !== "aborted", "Real assistant did not succeed");
	} finally {
		clearTimeout(timer);
	}
}

async function queryUsage(h: any, scope = "branch") {
	const before = { httpCount, chatCount, leaf: h.manager.getLeafId() };
	const lines: string[] = [];
	const log = console.log;
	console.log = (...parts: any[]) => {
		lines.push(parts.join(" "));
	};
	try {
		await bounded(h, () => h.session.prompt("/jev-router usage --json" + (scope === "session" ? " --session" : "")));
	} finally {
		console.log = log;
	}
	assert.deepEqual({ httpCount, chatCount, leaf: h.manager.getLeafId() }, before);
	assert.equal(lines.length, 1);
	return JSON.parse(lines[0]);
}

async function fixed() {
	const h = await open("fixed", { strategy: "fixed" });
	await prompt(
		h,
		'Use codemode to call tools.write({path:"fixed-marker.txt", content:"hello"}) exactly once. This is a trivial single-file text write, no design needed. Then answer DONE without further tools.',
	);
	assert.equal(readFileSync(join(h.cwd, "fixed-marker.txt"), "utf8"), "hello");
	assert.equal(h.classifiers.length, 1);
	assert.ok(h.routes.some((r: any) => r.reason === "continuation" && r.model === implModel));
	assert.equal(stateOf(h.manager).slot, "implementation");
	assert.equal(stateOf(h.manager).handoff, "locked");
	const summary = await queryUsage(h);
	assert.equal(summary.calls, 1);
	assert.equal(summary.pendingCalls, 0);
	check("fixed recognizes real nested write, hands off to implementation, and records durable usage");
	h.close();
}

async function core() {
	const h = await open("initial");
	await prompt(
		h,
		'Use codemode to call tools.write({path:"marker.txt", content:"hello"}) exactly once. This is a trivial single-file text write, no design or reasoning needed. Then answer DONE without further tools.',
	);
	assert.equal(readFileSync(join(h.cwd, "marker.txt"), "utf8"), "hello");
	assert.ok(
		h.classifiers[0]?.stopReason === "stop" && h.classifiers[0].probability <= 0.2,
		"Guarded handoff path not covered: classifier probability exceeds 0.2",
	);
	assert.equal(h.routes[0].model, standardModel);
	assert.ok(h.routes.some((r: any) => r.reason === "continuation" && r.model === implModel));
	assert.equal(stateOf(h.manager).slot, "implementation");
	check("standard hands off to implementation after real nested write");

	// v4 sticky execution: simple follow-up stays on implementation.
	await prompt(h, "Reply exactly OK. Do not use tools.");
	assert.equal(stateOf(h.manager).slot, "implementation");
	assert.equal(h.routes.at(-1).model, implModel);
	check("v4 sticky execution keeps implementation across simple follow-up without ping-pong");

	// Complex follow-up upgrades to complex.
	await prompt(
		h,
		'Design a linearizable multi-region distributed job scheduler: prove lease-fencing safety under partitions, define crash recovery and idempotency, ensure priority aging prevents starvation, and describe model-based concurrency testing. Write a brief summary to "design.txt" via codemode tools.write.',
	);
	assert.ok(h.classifiers.at(-1)?.probability >= 0.5, "Complex upgrade scenario not covered by classifier");
	assert.equal(stateOf(h.manager).slot, "complex");
	assert.equal(h.routes.at(-1).model, complexModel);
	check("complex prompt upgrades from implementation to complex and stays locked");
	h.close();
}

async function cancel() {
	const h = await open("cancel");
	h.cancelOnClassifier = true;
	try {
		await bounded(h, () => h.session.prompt("Reply OK; do not use tools."));
	} catch (error: any) {
		if (error?.name !== "AbortError") throw error;
	}
	await h.session.waitForIdle();
	if (h.abortPromise) await h.abortPromise;
	await Promise.all([...h.pending]);
	assert.equal(h.dispatches.length, 0);
	assert.equal(stateOf(h.manager), undefined);
	h.close();
	check("abort during classifier HTTP settles with zero chat requests and zero router state");
}

async function retry() {
	const h = await open("retry");
	h.faultArmed = true;
	await prompt(h, "Reply exactly OK without tools.");
	assert.ok(h.events.some((e: any) => e.type === "injected-http-503"));
	assert.ok(h.events.some((e: any) => e.type === "auto_retry_start"));
	const r = h.routes.find((entry: any) => entry.reason === "retry");
	assert.ok(r, "Host retry route not observed");
	assert.equal(r.model, standardModel);
	assert.equal(r.thinkingLevel, "low");
	assert.equal(stateOf(h.manager).stageSeq, 1);
	// Same-model retry preserves armed handoff when the initial prompt qualified (p <= 0.2).
	const expectedHandoff = (h.classifiers[0]?.probability ?? 1) <= 0.2 ? "armed" : "locked";
	assert.equal(stateOf(h.manager).handoff, expectedHandoff);
	h.close();
	check("injected 503 auto-retry keeps failed model, thinking level, and handoff state");
}

try {
	console.log("ARTIFACTS " + root);
	if (scenario === "core") await core();
	else if (scenario === "fixed") await fixed();
	else if (scenario === "cancel") await cancel();
	else await retry();
	evidence.status = "passed";
} catch (error: any) {
	evidence.status = "failed";
	evidence.failure = {
		name: error?.name,
		code: error?.code,
		assertion: error instanceof assert.AssertionError ? error.message : undefined,
	};
	if (active?.session) {
		try {
			active.close();
		} catch {}
	}
	console.error(JSON.stringify(evidence.failure));
	process.exitCode = 1;
} finally {
	clearTimeout(wallTimer);
	clearTimeout(active?.abortTimer);
	globalThis.fetch = nativeFetch;
	if (savedConfig === undefined) delete process.env.JEV_ROUTER_CONFIG;
	else process.env.JEV_ROUTER_CONFIG = savedConfig;
	if (savedDebug === undefined) delete process.env.JEV_ROUTER_DEBUG;
	else process.env.JEV_ROUTER_DEBUG = savedDebug;
	evidence.finishedAt = new Date().toISOString();
	evidence.httpCount = httpCount;
	evidence.chatDispatchCount = chatCount;
	persist();
	console.log(
		JSON.stringify({
			status: evidence.status,
			scenario,
			checks: evidence.checks.length,
			httpCount,
			chatCount,
			evidenceFile: join(root, "evidence.json"),
		}),
	);
}
