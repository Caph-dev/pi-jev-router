import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

import {
	ALL_THINKING_LEVELS,
	HANDOFF_POLICIES,
	PACKAGE_NAME,
	STRATEGIES,
	type ModelTarget,
	type RouterConfig,
} from "./types.ts";

export const CONFIG_FILE_NAME = "jev-router.json";
export const CONFIG_ENV = "JEV_ROUTER_CONFIG";
export const DEBUG_ENV = "JEV_ROUTER_DEBUG";
export const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

interface UnresolvedSlot {
	provider?: string;
	id: string;
	thinking?: ModelThinkingLevel;
}

interface UnresolvedConfig extends Omit<RouterConfig, "models"> {
	models: {
		complex: UnresolvedSlot;
		standard: UnresolvedSlot;
		implementation: UnresolvedSlot | null;
		direct: UnresolvedSlot | null;
	};
}

const DEFAULT_UNRESOLVED: UnresolvedConfig = {
	strategy: "adaptive",
	provider: "openai-codex",
	models: {
		complex: { id: "gpt-6.1-sol" },
		standard: { id: "gpt-6.1-terra" },
		implementation: { id: "gpt-6-luna" },
		direct: null,
	},
	classifier: {
		provider: "typesafe",
		id: "jev-latest",
		timeoutMs: 3000,
	},
	threshold: 0.5,
	promptLimit: 16_000,
	adaptive: {
		handoffPolicy: "guarded",
		handoffThreshold: 0.2,
		handoffTools: ["edit", "write"],
		downgradeThreshold: 0.15,
		minDwellTurns: 2,
		resetOnCompaction: false,
		historyMaxTurns: 4,
		historyCharLimit: 8000,
	},
	virtual: {
		provider: "jev",
		id: "auto",
		name: "Auto (Jev)",
		thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
		contextWindow: 272_000,
		maxTokens: 128_000,
	},
	diagnostics: {
		record: false,
	},
	debug: false,
};

function resolveSlot(slot: UnresolvedSlot, fallbackProvider: string): ModelTarget {
	return {
		provider: slot.provider ?? fallbackProvider,
		id: slot.id,
		...(slot.thinking !== undefined ? { thinking: slot.thinking } : {}),
	};
}

function finalizeConfig(raw: UnresolvedConfig): RouterConfig {
	return {
		...raw,
		models: {
			complex: resolveSlot(raw.models.complex, raw.provider),
			standard: resolveSlot(raw.models.standard, raw.provider),
			implementation: raw.models.implementation ? resolveSlot(raw.models.implementation, raw.provider) : null,
			direct: raw.models.direct ? resolveSlot(raw.models.direct, raw.provider) : null,
		},
	};
}

export const DEFAULT_CONFIG: RouterConfig = finalizeConfig(DEFAULT_UNRESOLVED);

const CONFIG_KEYS = new Set([
	"strategy",
	"provider",
	"models",
	"classifier",
	"threshold",
	"promptLimit",
	"adaptive",
	"virtual",
	"diagnostics",
	"debug",
]);
const MODEL_KEYS = new Set(["complex", "standard", "implementation", "direct"]);
const SLOT_KEYS = new Set(["provider", "id", "thinking"]);
const CLASSIFIER_KEYS = new Set(["provider", "id", "timeoutMs", "temperature"]);
const ADAPTIVE_KEYS = new Set([
	"handoffPolicy",
	"handoffThreshold",
	"handoffTools",
	"downgradeThreshold",
	"minDwellTurns",
	"resetOnCompaction",
	"historyMaxTurns",
	"historyCharLimit",
]);
const VIRTUAL_KEYS = new Set(["provider", "id", "name", "thinkingLevels", "contextWindow", "maxTokens"]);
const DIAGNOSTICS_KEYS = new Set(["record"]);
const FORBIDDEN_HANDOFF_TOOLS = new Set(["bash", "codemode"]);

export function fail(message: string): never {
	throw new Error(`${PACKAGE_NAME}: ${message}`);
}

export function warn(message: string): void {
	console.error(`${PACKAGE_NAME}: ${message}`);
}

export function agentDir(): string {
	const override = process.env[AGENT_DIR_ENV]?.trim();
	return override || join(homedir(), ".pi", "agent");
}

export function parseDebugEnv(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return !["", "0", "false", "no", "off"].includes(normalized);
}

export function configFileCandidates(): string[] {
	const explicit = process.env[CONFIG_ENV]?.trim();
	if (explicit) return [explicit];
	return [join(agentDir(), CONFIG_FILE_NAME), join(process.cwd(), ".pi", CONFIG_FILE_NAME)];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConfigFile(path: string): Record<string, unknown> | undefined {
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		fail(`cannot read config file ${path}: ${String(cause)}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (cause) {
		fail(`config file ${path} is not valid JSON: ${String(cause)}`);
	}
	if (!isPlainObject(parsed)) fail(`config file ${path} must contain a JSON object`);
	return parsed;
}

function warnUnknownKeys(
	container: Record<string, unknown>,
	path: string,
	prefix: string,
	allowed: Set<string>,
): void {
	for (const key of Object.keys(container)) {
		if (!allowed.has(key)) {
			warn(`${path}: ignoring unknown key ${JSON.stringify(prefix ? `${prefix}.${key}` : key)}`);
		}
	}
}

function stringField(value: unknown, path: string, key: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim() === "") {
		fail(`${path}: "${key}" must be a non-empty string`);
	}
	return value.trim();
}

function numberField(value: unknown, path: string, key: string, min: number, max: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
		fail(`${path}: "${key}" must be a number between ${min} and ${max}`);
	}
	return value;
}

function integerField(value: unknown, path: string, key: string, min: number, max: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		fail(`${path}: "${key}" must be an integer between ${min} and ${max}`);
	}
	return value;
}

function booleanField(value: unknown, path: string, key: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") {
		fail(`${path}: "${key}" must be true or false`);
	}
	return value;
}

function enumField<T extends string>(value: unknown, path: string, key: string, choices: readonly T[]): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !choices.includes(value as T)) {
		fail(`${path}: "${key}" must be one of ${choices.join(", ")}`);
	}
	return value as T;
}

function objectField(value: unknown, path: string, key: string): Record<string, unknown> {
	if (value === undefined) return {};
	if (!isPlainObject(value)) fail(`${path}: "${key}" must be an object`);
	return value;
}

function thinkingLevelField(value: unknown, path: string, key: string): ModelThinkingLevel | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !ALL_THINKING_LEVELS.includes(value as ModelThinkingLevel)) {
		fail(`${path}: "${key}" must be one of ${ALL_THINKING_LEVELS.join(", ")}`);
	}
	return value as ModelThinkingLevel;
}

function thinkingLevelsField(value: unknown, path: string): ModelThinkingLevel[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length === 0) {
		fail(`${path}: "virtual.thinkingLevels" must be a non-empty array`);
	}
	const levels: ModelThinkingLevel[] = [];
	const seen = new Set<ModelThinkingLevel>();
	for (const entry of value) {
		if (typeof entry !== "string" || !ALL_THINKING_LEVELS.includes(entry as ModelThinkingLevel)) {
			fail(
				`${path}: "virtual.thinkingLevels" contains ${JSON.stringify(entry)}; allowed: ${ALL_THINKING_LEVELS.join(", ")}`,
			);
		}
		const level = entry as ModelThinkingLevel;
		if (!seen.has(level)) {
			seen.add(level);
			levels.push(level);
		}
	}
	return levels;
}

function parseSlot(
	value: unknown,
	base: UnresolvedSlot | null,
	path: string,
	key: string,
	nullable: boolean,
): UnresolvedSlot | null {
	if (value === undefined) return base;
	if (value === null) {
		if (nullable) return null;
		fail(`${path}: "models.${key}" must be a model id or object`);
	}
	if (typeof value === "string") {
		const id = value.trim();
		if (!id) fail(`${path}: "models.${key}" must be a non-empty string`);
		return { id };
	}
	if (!isPlainObject(value)) {
		fail(`${path}: "models.${key}" must be a model id${nullable ? ", object, or null" : " or object"}`);
	}
	warnUnknownKeys(value, path, `models.${key}`, SLOT_KEYS);

	let provider = base?.provider;
	if (Object.hasOwn(value, "provider")) {
		if (value.provider === null) {
			provider = undefined;
		} else {
			provider = stringField(value.provider, path, `models.${key}.provider`);
		}
	}

	const id = stringField(value.id, path, `models.${key}.id`) ?? base?.id;
	if (!id) {
		fail(`${path}: "models.${key}.id" must be a non-empty string`);
	}

	let thinking = base?.thinking;
	if (Object.hasOwn(value, "thinking")) {
		if (value.thinking === null) {
			thinking = undefined;
		} else {
			thinking = thinkingLevelField(value.thinking, path, `models.${key}.thinking`);
		}
	}

	return {
		...(provider !== undefined ? { provider } : {}),
		id,
		...(thinking !== undefined ? { thinking } : {}),
	};
}

function parseHandoffTools(value: unknown, base: string[], path: string): string[] {
	if (value === undefined) return [...base];
	if (!Array.isArray(value)) {
		fail(`${path}: "adaptive.handoffTools" must be an array of tool names`);
	}
	const result: string[] = [];
	const seen = new Set<string>();
	for (const entry of value) {
		if (typeof entry !== "string") {
			fail(`${path}: "adaptive.handoffTools" must be a string array excluding bash and codemode`);
		}
		const trimmed = entry.trim();
		if (!trimmed || FORBIDDEN_HANDOFF_TOOLS.has(trimmed)) {
			fail(`${path}: "adaptive.handoffTools" must be a string array excluding bash and codemode`);
		}
		if (!seen.has(trimmed)) {
			seen.add(trimmed);
			result.push(trimmed);
		}
	}
	return result;
}

function parseClassifier(
	value: unknown,
	base: UnresolvedConfig["classifier"],
	path: string,
): UnresolvedConfig["classifier"] {
	if (value === undefined) return base;
	if (value === null) return null;
	if (!isPlainObject(value)) fail(`${path}: "classifier" must be an object or null`);
	warnUnknownKeys(value, path, "classifier", CLASSIFIER_KEYS);

	const fallback = base ?? DEFAULT_UNRESOLVED.classifier!;
	let temperature = base?.temperature;
	if (Object.hasOwn(value, "temperature")) {
		if (value.temperature === null) {
			temperature = undefined;
		} else {
			const parsed = value.temperature;
			if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed <= 0 || parsed > 100) {
				fail(`${path}: "classifier.temperature" must be a finite number greater than 0 and at most 100`);
			}
			temperature = parsed;
		}
	}

	const timeoutMs = integerField(value.timeoutMs, path, "classifier.timeoutMs", 1, 60_000) ?? fallback.timeoutMs;
	const provider = stringField(value.provider, path, "classifier.provider") ?? fallback.provider;
	const id = stringField(value.id, path, "classifier.id") ?? fallback.id;

	return {
		provider,
		id,
		timeoutMs,
		...(temperature !== undefined ? { temperature } : {}),
	};
}

function mergeConfig(base: UnresolvedConfig, path: string): { config: UnresolvedConfig; found: boolean } {
	const patch = readConfigFile(path);
	if (!patch) return { config: base, found: false };
	warnUnknownKeys(patch, path, "", CONFIG_KEYS);

	const models = objectField(patch.models, path, "models");
	const adaptive = objectField(patch.adaptive, path, "adaptive");
	const virtual = objectField(patch.virtual, path, "virtual");
	const diagnostics = objectField(patch.diagnostics, path, "diagnostics");

	warnUnknownKeys(models, path, "models", MODEL_KEYS);
	warnUnknownKeys(adaptive, path, "adaptive", ADAPTIVE_KEYS);
	warnUnknownKeys(virtual, path, "virtual", VIRTUAL_KEYS);
	warnUnknownKeys(diagnostics, path, "diagnostics", DIAGNOSTICS_KEYS);

	const strategy = enumField(patch.strategy, path, "strategy", STRATEGIES) ?? base.strategy;
	const provider = stringField(patch.provider, path, "provider") ?? base.provider;

	return {
		found: true,
		config: {
			strategy,
			provider,
			models: {
				complex: parseSlot(models.complex, base.models.complex, path, "complex", false)!,
				standard: parseSlot(models.standard, base.models.standard, path, "standard", false)!,
				implementation: parseSlot(models.implementation, base.models.implementation, path, "implementation", true),
				direct: parseSlot(models.direct, base.models.direct, path, "direct", true),
			},
			classifier: parseClassifier(patch.classifier, base.classifier, path),
			threshold: numberField(patch.threshold, path, "threshold", 0, 1) ?? base.threshold,
			promptLimit: integerField(patch.promptLimit, path, "promptLimit", 1, 1_000_000) ?? base.promptLimit,
			adaptive: {
				handoffPolicy:
					enumField(adaptive.handoffPolicy, path, "adaptive.handoffPolicy", HANDOFF_POLICIES) ??
					base.adaptive.handoffPolicy,
				handoffThreshold:
					numberField(adaptive.handoffThreshold, path, "adaptive.handoffThreshold", 0, 1) ??
					base.adaptive.handoffThreshold,
				handoffTools: parseHandoffTools(adaptive.handoffTools, base.adaptive.handoffTools, path),
				downgradeThreshold:
					numberField(adaptive.downgradeThreshold, path, "adaptive.downgradeThreshold", 0, 1) ??
					base.adaptive.downgradeThreshold,
				minDwellTurns:
					integerField(adaptive.minDwellTurns, path, "adaptive.minDwellTurns", 1, 20) ??
					base.adaptive.minDwellTurns,
				resetOnCompaction:
					booleanField(adaptive.resetOnCompaction, path, "adaptive.resetOnCompaction") ??
					base.adaptive.resetOnCompaction,
				historyMaxTurns:
					integerField(adaptive.historyMaxTurns, path, "adaptive.historyMaxTurns", 1, 8) ??
					base.adaptive.historyMaxTurns,
				historyCharLimit:
					integerField(adaptive.historyCharLimit, path, "adaptive.historyCharLimit", 1, 32_000) ??
					base.adaptive.historyCharLimit,
			},
			virtual: {
				provider: stringField(virtual.provider, path, "virtual.provider") ?? base.virtual.provider,
				id: stringField(virtual.id, path, "virtual.id") ?? base.virtual.id,
				name: stringField(virtual.name, path, "virtual.name") ?? base.virtual.name,
				thinkingLevels: thinkingLevelsField(virtual.thinkingLevels, path) ?? base.virtual.thinkingLevels,
				contextWindow:
					integerField(virtual.contextWindow, path, "virtual.contextWindow", 1, Number.MAX_SAFE_INTEGER) ??
					base.virtual.contextWindow,
				maxTokens:
					integerField(virtual.maxTokens, path, "virtual.maxTokens", 1, Number.MAX_SAFE_INTEGER) ??
					base.virtual.maxTokens,
			},
			diagnostics: {
				record: booleanField(diagnostics.record, path, "diagnostics.record") ?? base.diagnostics.record,
			},
			debug: booleanField(patch.debug, path, "debug") ?? base.debug,
		},
	};
}

export function loadConfig(): { config: RouterConfig; files: string[] } {
	let raw = DEFAULT_UNRESOLVED;
	const files: string[] = [];
	for (const path of configFileCandidates()) {
		const merged = mergeConfig(raw, path);
		raw = merged.config;
		if (merged.found) files.push(path);
	}
	const config = finalizeConfig(raw);
	if (config.strategy === "adaptive" && config.adaptive.downgradeThreshold >= config.threshold) {
		fail(`${files.at(-1) ?? CONFIG_FILE_NAME}: "adaptive.downgradeThreshold" must be less than "threshold"`);
	}
	return { config, files };
}

/**
 * Deterministic short hash of the routing-relevant configuration.
 * Excludes direct/display/diagnostics/debug and per-slot thinking (which applies dynamically).
 */
export function routingConfigHash(config: RouterConfig): string {
	const canonical = {
		strategy: config.strategy,
		models: {
			complex: [config.models.complex.provider, config.models.complex.id],
			standard: [config.models.standard.provider, config.models.standard.id],
			implementation: config.models.implementation
				? [config.models.implementation.provider, config.models.implementation.id]
				: null,
		},
		classifier: config.classifier
			? {
					id: config.classifier.id,
					provider: config.classifier.provider,
					temperature: config.classifier.temperature ?? null,
					timeoutMs: config.classifier.timeoutMs,
				}
			: null,
		threshold: config.threshold,
		promptLimit: config.promptLimit,
		adaptive: {
			downgradeThreshold: config.adaptive.downgradeThreshold,
			handoffPolicy: config.adaptive.handoffPolicy,
			handoffThreshold: config.adaptive.handoffThreshold,
			handoffTools: config.adaptive.handoffTools,
			historyCharLimit: config.adaptive.historyCharLimit,
			historyMaxTurns: config.adaptive.historyMaxTurns,
			minDwellTurns: config.adaptive.minDwellTurns,
			resetOnCompaction: config.adaptive.resetOnCompaction,
		},
	};
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

export function formatTarget(target: ModelTarget): string {
	const base = `${target.provider}/${target.id}`;
	return target.thinking ? `${base}:${target.thinking}` : base;
}
