import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";

import {
	AGENT_DIR_ENV,
	CONFIG_ENV,
	DEFAULT_CONFIG,
	loadConfig,
	parseDebugEnv,
	routingConfigHash,
} from "../extensions/lib/config.ts";

const saved = {
	explicit: process.env[CONFIG_ENV],
	agentDir: process.env[AGENT_DIR_ENV],
	cwd: process.cwd(),
};
const tempDirs: string[] = [];

function tempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-router-config-")));
	tempDirs.push(dir);
	return dir;
}

function write(dir: string, value: unknown, name = "jev-router.json"): string {
	const path = join(dir, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2));
	return path;
}

function load(path: string) {
	process.env[CONFIG_ENV] = path;
	return loadConfig();
}

function captureWarnings(): string[] {
	const messages: string[] = [];
	mock.method(console, "error", (...args: unknown[]) => void messages.push(args.join(" ")));
	return messages;
}

function reasons(messages: string[]): string[] {
	const prefix = "pi-jev-router: ";
	return messages.map((message) => {
		assert.ok(message.startsWith(prefix), `unexpected warning: ${message}`);
		const rest = message.slice(prefix.length);
		return rest.slice(rest.indexOf(": ") + 2);
	});
}

function assertFails(pattern: RegExp, path: string): void {
	process.env[CONFIG_ENV] = path;
	assert.throws(
		() => loadConfig(),
		(error: unknown) => {
			assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
			assert.ok(error.message.startsWith("pi-jev-router: "), `unexpected prefix: ${error.message}`);
			assert.ok(error.message.includes(path), `message does not name ${path}: ${error.message}`);
			assert.match(error.message, pattern);
			return true;
		},
	);
}

afterEach(() => {
	mock.restoreAll();
	process.chdir(saved.cwd);
	if (saved.explicit === undefined) delete process.env[CONFIG_ENV];
	else process.env[CONFIG_ENV] = saved.explicit;
	if (saved.agentDir === undefined) delete process.env[AGENT_DIR_ENV];
	else process.env[AGENT_DIR_ENV] = saved.agentDir;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("config discovery", () => {
	it("falls back to built-in defaults when no file exists", () => {
		const { config, files } = load(join(tempDir(), "missing.json"));
		assert.deepEqual(config, DEFAULT_CONFIG);
		assert.deepEqual(files, []);
	});

	it("merges personal config then project config over it", () => {
		const root = tempDir();
		const personal = join(root, "agent");
		const project = join(root, "project");
		const personalFile = write(personal, {
			models: { complex: { id: "from-personal", thinking: "high" } },
		});
		const projectFile = write(join(project, ".pi"), {
			models: { standard: "from-project" },
		});

		delete process.env[CONFIG_ENV];
		process.env[AGENT_DIR_ENV] = personal;
		process.chdir(project);

		const { config, files } = loadConfig();
		assert.deepEqual(config.models.complex, {
			provider: DEFAULT_CONFIG.provider,
			id: "from-personal",
			thinking: "high",
		});
		assert.deepEqual(config.models.standard, {
			provider: DEFAULT_CONFIG.provider,
			id: "from-project",
		});
		assert.deepEqual(config.models.implementation, DEFAULT_CONFIG.models.implementation);
		assert.deepEqual(files, [personalFile, projectFile]);
	});

	it("reads only $JEV_ROUTER_CONFIG when explicitly set", () => {
		const root = tempDir();
		const project = join(root, "project");
		write(join(root, "agent"), { models: { complex: "from-personal" } });
		write(join(project, ".pi"), { models: { standard: "from-project" } });
		const explicit = write(tempDir(), { models: { complex: "from-explicit" } });

		process.env[AGENT_DIR_ENV] = join(root, "agent");
		process.chdir(project);

		const { config, files } = load(explicit);
		assert.equal(config.models.complex.id, "from-explicit");
		assert.equal(config.models.standard.id, DEFAULT_CONFIG.models.standard.id);
		assert.deepEqual(files, [explicit]);
	});
});

describe("example file", () => {
	const examplePath = fileURLToPath(new URL("../jev-router.example.json", import.meta.url));

	it("matches DEFAULT_CONFIG with zero warnings and spells out every built-in section", () => {
		const warnings = captureWarnings();
		const { config, files } = load(examplePath);
		assert.deepEqual(warnings, []);
		assert.deepEqual(files, [examplePath]);
		assert.deepEqual(config, DEFAULT_CONFIG);

		const raw = JSON.parse(readFileSync(examplePath, "utf-8")) as Record<string, unknown>;
		assert.deepEqual(Object.keys(raw).sort(), Object.keys(DEFAULT_CONFIG).sort());
		assert.deepEqual(
			Object.keys(raw.adaptive as Record<string, unknown>).sort(),
			Object.keys(DEFAULT_CONFIG.adaptive).sort(),
		);
	});
});

describe("cross-provider slots and per-slot thinking", () => {
	it("retargets inherited default slots when top-level provider changes", () => {
		const { config } = load(write(tempDir(), { provider: "codex-sub2api" }));
		assert.equal(config.models.complex.provider, "codex-sub2api");
		assert.equal(config.models.standard.provider, "codex-sub2api");
		assert.equal(config.models.implementation?.provider, "codex-sub2api");
	});

	it("supports explicit cross-provider slots alongside inherited slots", () => {
		const { config } = load(
			write(tempDir(), {
				provider: "openai-codex",
				models: {
					complex: { provider: "anthropic", id: "claude-opus-4-6", thinking: "high" },
					standard: "gpt-6.1-terra",
					implementation: { provider: "google", id: "gemini-2.5-flash", thinking: "low" },
					direct: { provider: "openai", id: "gpt-5-mini", thinking: "off" },
				},
			}),
		);
		assert.deepEqual(config.models.complex, {
			provider: "anthropic",
			id: "claude-opus-4-6",
			thinking: "high",
		});
		assert.deepEqual(config.models.standard, {
			provider: "openai-codex",
			id: "gpt-6.1-terra",
		});
		assert.deepEqual(config.models.implementation, {
			provider: "google",
			id: "gemini-2.5-flash",
			thinking: "low",
		});
		assert.deepEqual(config.models.direct, {
			provider: "openai",
			id: "gpt-5-mini",
			thinking: "off",
		});
	});

	it("keeps slashes inside model ids intact without mis-splitting providers", () => {
		const { config } = load(
			write(tempDir(), {
				provider: "openrouter",
				models: {
					complex: "anthropic/claude-opus-4-6",
					standard: "@cf/meta/llama-3.3",
				},
			}),
		);
		assert.deepEqual(config.models.complex, {
			provider: "openrouter",
			id: "anthropic/claude-opus-4-6",
		});
		assert.deepEqual(config.models.standard, {
			provider: "openrouter",
			id: "@cf/meta/llama-3.3",
		});
	});

	it("allows partial slot overlays and explicit null clearing of provider or thinking", () => {
		const root = tempDir();
		const personal = join(root, "agent");
		const project = join(root, "project");
		write(personal, {
			models: {
				complex: { provider: "anthropic", id: "claude-opus-4-6", thinking: "high" },
				implementation: { thinking: "max" },
			},
		});
		write(join(project, ".pi"), {
			provider: "custom-provider",
			models: {
				complex: { provider: null, thinking: null },
			},
		});

		delete process.env[CONFIG_ENV];
		process.env[AGENT_DIR_ENV] = personal;
		process.chdir(project);

		const { config } = loadConfig();
		assert.deepEqual(config.models.complex, {
			provider: "custom-provider",
			id: "claude-opus-4-6",
		});
		assert.deepEqual(config.models.implementation, {
			provider: "custom-provider",
			id: DEFAULT_CONFIG.models.implementation!.id,
			thinking: "max",
		});
	});

	it("preserves explicit slot provider when a later file changes top-level provider", () => {
		const root = tempDir();
		const personal = join(root, "agent");
		const project = join(root, "project");
		write(personal, {
			models: { complex: { provider: "anthropic", id: "claude-opus-4-6" } },
		});
		write(join(project, ".pi"), { provider: "codex-sub2api" });

		delete process.env[CONFIG_ENV];
		process.env[AGENT_DIR_ENV] = personal;
		process.chdir(project);

		const { config } = loadConfig();
		assert.equal(config.models.complex.provider, "anthropic");
		assert.equal(config.models.standard.provider, "codex-sub2api");
	});
});

describe("classifier, adaptive, and debug options", () => {
	it("merges classifier options and allows disabling with null", () => {
		const { config } = load(
			write(tempDir(), {
				classifier: { provider: "llama.cpp", id: "local", temperature: 2.5, timeoutMs: 15_000 },
			}),
		);
		assert.deepEqual(config.classifier, {
			provider: "llama.cpp",
			id: "local",
			temperature: 2.5,
			timeoutMs: 15_000,
		});

		assert.equal(load(write(tempDir(), { classifier: null })).config.classifier, null);
	});

	it("allows re-enabling classifier in project config after personal config disabled it", () => {
		const root = tempDir();
		const personal = join(root, "agent");
		const project = join(root, "project");
		write(personal, { classifier: null });
		write(join(project, ".pi"), { classifier: { id: "jev-custom" } });

		delete process.env[CONFIG_ENV];
		process.env[AGENT_DIR_ENV] = personal;
		process.chdir(project);

		const { config } = loadConfig();
		assert.deepEqual(config.classifier, {
			provider: "typesafe",
			id: "jev-custom",
			timeoutMs: 3000,
		});
	});

	it("deduplicates handoffTools and allows empty array to disable adaptive handoff", () => {
		const before = JSON.stringify(DEFAULT_CONFIG);
		const { config } = load(write(tempDir(), { adaptive: { handoffTools: ["save", " save "], resetOnCompaction: true } }));
		assert.deepEqual(config.adaptive.handoffTools, ["save"]);
		assert.equal(config.adaptive.resetOnCompaction, true);
		assert.equal(JSON.stringify(DEFAULT_CONFIG), before);

		assert.deepEqual(load(write(tempDir(), { adaptive: { handoffTools: [] } })).config.adaptive.handoffTools, []);
	});

	it("allows fixed strategy to lower threshold below adaptive.downgradeThreshold", () => {
		const { config } = load(write(tempDir(), { strategy: "fixed", threshold: 0.1 }));
		assert.equal(config.strategy, "fixed");
		assert.equal(config.threshold, 0.1);
	});

	it("parses JEV_ROUTER_DEBUG accurately without treating 0 or false as truthy", () => {
		for (const value of [undefined, "", "  ", "0", "false", "FALSE", "no", "off"]) {
			assert.equal(parseDebugEnv(value), false, `expected false for ${JSON.stringify(value)}`);
		}
		for (const value of ["1", "true", "TRUE", "yes", "on", "debug"]) {
			assert.equal(parseDebugEnv(value), true, `expected true for ${JSON.stringify(value)}`);
		}
	});
});

describe("unknown keys", () => {
	it("warns and ignores unknown keys including removed v3 fields", () => {
		const messages = captureWarnings();
		const { config } = load(
			write(tempDir(), {
				thrshold: 0.9,
				adaptive: {
					decisionTimeoutMs: 5000,
					maxHandoffContextTokens: 50000,
					contextMode: "last-user-only",
				},
			}),
		);
		assert.deepEqual(config, DEFAULT_CONFIG);
		assert.deepEqual(reasons(messages), [
			'ignoring unknown key "thrshold"',
			'ignoring unknown key "adaptive.decisionTimeoutMs"',
			'ignoring unknown key "adaptive.maxHandoffContextTokens"',
			'ignoring unknown key "adaptive.contextMode"',
		]);
	});
});

describe("strict validation", () => {
	it("rejects malformed JSON and non-object files", () => {
		assertFails(/is not valid JSON/, write(tempDir(), "{ broken"));
		assertFails(/must contain a JSON object/, write(tempDir(), [1, 2]));
	});

	it("rejects removed strategies shadow and record", () => {
		for (const strategy of ["shadow", "record", null, false, 1]) {
			assertFails(/"strategy" must be one of adaptive, fixed/, write(tempDir(), { strategy }));
		}
	});

	it("rejects null on non-nullable fields consistently", () => {
		const cases: Array<[string, Record<string, unknown>]> = [
			["provider", { provider: null }],
			["models", { models: null }],
			["models.complex", { models: { complex: null } }],
			["models.standard", { models: { standard: null } }],
			["threshold", { threshold: null }],
			["promptLimit", { promptLimit: null }],
			["debug", { debug: null }],
			["adaptive", { adaptive: null }],
			["virtual", { virtual: null }],
			["virtual.thinkingLevels", { virtual: { thinkingLevels: null } }],
			["diagnostics", { diagnostics: null }],
			["diagnostics.record", { diagnostics: { record: null } }],
			["classifier.timeoutMs", { classifier: { timeoutMs: null } }],
		];
		for (const [label, patch] of cases) {
			assertFails(new RegExp(label.replace(".", "\\.")), write(tempDir(), patch));
		}
	});

	it("rejects false on nullable slots and classifier (only null disables)", () => {
		assertFails(/models\.implementation/, write(tempDir(), { models: { implementation: false } }));
		assertFails(/models\.direct/, write(tempDir(), { models: { direct: false } }));
		assertFails(/"classifier"/, write(tempDir(), { classifier: false }));
	});

	it("rejects direct object overlay without an id when direct is currently null", () => {
		assertFails(/models\.direct\.id/, write(tempDir(), { models: { direct: { thinking: "low" } } }));
	});

	it("rejects floats on integer fields", () => {
		assertFails(/"promptLimit" must be an integer/, write(tempDir(), { promptLimit: 100.5 }));
		assertFails(/"virtual\.contextWindow" must be an integer/, write(tempDir(), { virtual: { contextWindow: 1000.5 } }));
		assertFails(/"virtual\.maxTokens" must be an integer/, write(tempDir(), { virtual: { maxTokens: 50.2 } }));
		assertFails(/"classifier\.timeoutMs" must be an integer/, write(tempDir(), { classifier: { timeoutMs: 1.5 } }));
		assertFails(/"adaptive\.minDwellTurns" must be an integer/, write(tempDir(), { adaptive: { minDwellTurns: 1.5 } }));
	});

	it("rejects invalid handoffTools, temperature, thinking levels, and adaptive threshold inversion", () => {
		for (const tools of [null, "write", [""], ["bash"], ["codemode"], [1]]) {
			assertFails(/adaptive\.handoffTools/, write(tempDir(), { adaptive: { handoffTools: tools } }));
		}
		for (const temp of [0, -1, 100.5, "2", true]) {
			assertFails(/classifier\.temperature/, write(tempDir(), { classifier: { temperature: temp } }));
		}
		assertFails(/models\.complex\.thinking/, write(tempDir(), { models: { complex: { thinking: "turbo" } } }));
		assertFails(/adaptive\.downgradeThreshold/, write(tempDir(), { adaptive: { downgradeThreshold: 0.5 } }));
		assertFails(/adaptive\.resetOnCompaction/, write(tempDir(), { adaptive: { resetOnCompaction: "yes" } }));
	});
});

describe("routingConfigHash", () => {
	it("produces a short deterministic digest ignoring display, direct, diagnostics, debug, and slot thinking", () => {
		const base = load(write(tempDir(), {})).config;
		const cosmetic = load(
			write(tempDir(), {
				models: {
					complex: { thinking: "max" },
					direct: { provider: "other", id: "mini", thinking: "off" },
				},
				virtual: { name: "Renamed", contextWindow: 100_000 },
				diagnostics: { record: true },
				debug: true,
			}),
		).config;
		const changed = load(write(tempDir(), { threshold: 0.6 })).config;

		const hBase = routingConfigHash(base);
		assert.match(hBase, /^[0-9a-f]{16}$/);
		assert.equal(routingConfigHash(cosmetic), hBase);
		assert.notEqual(routingConfigHash(changed), hBase);
	});
});
