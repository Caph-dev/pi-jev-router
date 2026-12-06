import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

import { agentDir, CONFIG_ENV, CONFIG_FILE_NAME, DEBUG_ENV, formatTarget, routingConfigHash } from "./config.ts";
import { diagnosticFailure } from "./diagnostics.ts";
import { parseRouteState } from "./engine.ts";
import { ALL_THINKING_LEVELS, type ModelTarget, type RouterConfig, type RouteState } from "./types.ts";
import { summarizeClassifierUsage } from "./usage.ts";

const VIRTUAL_MODEL_STATE_ENTRY = "pi.virtual-model-state";

function respond(ctx: ExtensionContext, text: string, level: "info" | "error"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(text, level);
		return;
	}
	try {
		(level === "error" ? console.error : console.log)(text);
	} catch {
		diagnosticFailure();
	}
}

function readRawBranchState(ctx: ExtensionContext, config: RouterConfig): unknown {
	const branch = ctx.sessionManager?.getBranch?.();
	if (!branch) return undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY) continue;
		const data = entry.data as { provider?: unknown; modelId?: unknown; state?: unknown } | undefined;
		if (data?.provider === config.virtual.provider && data?.modelId === config.virtual.id) {
			return data.state;
		}
	}
	return undefined;
}

function availabilityTag(ctx: ExtensionContext, target: ModelTarget): string {
	const find = ctx.modelRegistry?.find;
	if (typeof find !== "function") return "";
	return find.call(ctx.modelRegistry, target.provider, target.id) ? " [ok]" : " [missing]";
}

function classifierAvailabilityTag(ctx: ExtensionContext, provider: string, id: string): string {
	const findOfType = ctx.modelRegistry?.findOfType;
	if (typeof findOfType !== "function") return "";
	return findOfType.call(ctx.modelRegistry, "classifier", provider, id) ? " [ok]" : " [missing]";
}

function formatStatus(ctx: ExtensionContext, config: RouterConfig, files: string[], debug: boolean): string {
	const impl = config.models.implementation;
	const direct = config.models.direct ?? impl ?? config.models.standard;
	const directSource = config.models.direct
		? "models.direct"
		: impl
			? "follows models.implementation"
			: "follows models.standard";

	const classifierLine = config.classifier
		? `${config.classifier.provider}/${config.classifier.id} (timeout ${config.classifier.timeoutMs}ms` +
			`${config.classifier.temperature !== undefined ? `, temp ${config.classifier.temperature}` : ""})` +
			classifierAvailabilityTag(ctx, config.classifier.provider, config.classifier.id)
		: "disabled";

	const lines = [
		`Router status for ${config.virtual.provider}/${config.virtual.id}`,
		`strategy: ${config.strategy}`,
		`models:`,
		`  complex:        ${formatTarget(config.models.complex)}${availabilityTag(ctx, config.models.complex)}`,
		`  standard:       ${formatTarget(config.models.standard)}${availabilityTag(ctx, config.models.standard)}`,
		`  implementation: ${impl ? `${formatTarget(impl)}${availabilityTag(ctx, impl)}` : "disabled (null)"}`,
		`  direct:         ${formatTarget(direct)}${availabilityTag(ctx, direct)} (${directSource})`,
		`classifier: ${classifierLine}`,
		`threshold: ${config.threshold}; promptLimit: ${config.promptLimit} chars`,
	];

	if (config.strategy === "adaptive") {
		const a = config.adaptive;
		lines.push(
			`adaptive: handoff=${a.handoffPolicy} (p<=${a.handoffThreshold}, tools=[${a.handoffTools.join(", ")}]); ` +
				`downgrade<=${a.downgradeThreshold} (dwell ${a.minDwellTurns}); ` +
				`resetOnCompaction=${a.resetOnCompaction}; history=${a.historyMaxTurns} turns / ${a.historyCharLimit} chars`,
		);
	}

	const rawState = readRawBranchState(ctx, config);
	const branch = ctx.sessionManager?.getBranch?.() ?? [];
	const exists = (provider: string, id: string) =>
		typeof ctx.modelRegistry?.find === "function" ? Boolean(ctx.modelRegistry.find(provider, id)) : true;
	const activeState = parseRouteState(rawState, config, routingConfigHash(config), branch, exists);

	if (activeState) {
		const thinkingDesc =
			activeState.thinkingMode === "manual"
				? activeState.pinnedThinking
					? `manual (pinned ${activeState.pinnedThinking})`
					: `manual (following pi: ${activeState.lastRequestThinking ?? "request"})`
				: "slot (auto)";
		lines.push(
			`branch state: slot=${activeState.slot}, model=${activeState.provider}/${activeState.model}, ` +
				`stage=${activeState.stageSeq}, handoff=${activeState.handoff}, ` +
				`turnsInComplex=${activeState.turnsInComplex}, thinking=${thinkingDesc}`,
		);
	} else if (rawState !== undefined && rawState !== null) {
		lines.push("branch state: outdated/incompatible (will reset on next request)");
	} else {
		lines.push("branch state: uninitialized (will classify on next user message)");
	}

	lines.push(
		`diagnostics: ${config.diagnostics.record ? "on" : "off"}; ` +
			`debug: ${debug ? (config.debug ? "on" : `on ($${DEBUG_ENV})`) : "off"}`,
		`config: ${
			files.length > 0
				? files.join(", ")
				: `built-in defaults (no file read; expected ${join(agentDir(), CONFIG_FILE_NAME)} or $${CONFIG_ENV})`
		}`,
	);
	return lines.join("\n");
}

function formatUsageText(summary: ReturnType<typeof summarizeClassifierUsage>): string {
	return [
		`Classifier usage (${summary.scope}): ${summary.calls} calls (${summary.pendingCalls} pending, ${summary.missingUsageCalls} missing usage)`,
		`tokens: input ${summary.tokens.input}, output ${summary.tokens.output}, cacheRead ${summary.tokens.cacheRead}, cacheWrite ${summary.tokens.cacheWrite}, total ${summary.tokens.totalTokens}`,
		`cost: ${summary.cost} (known subtotal: ${summary.knownCost})`,
		`apis: ${summary.apis.length > 0 ? summary.apis.join(", ") : "none"}`,
		"Note: separate from /session; reported tokens are not a billing statement.",
	].join("\n");
}

const HELP_TEXT = [
	"Usage: /jev-router <command>",
	"  status                        Config, catalog availability, and live branch routing state",
	"  usage [--session] [--json]    Classifier usage and cost for this branch or the whole session",
	"  reset                         Reset current branch routing state (re-classifies on next user turn)",
	"  thinking [auto|<level>]       Show or override thinking mode for this branch",
	"  help                          Show this help text",
].join("\n");

export function registerRouterCommand(
	pi: ExtensionAPI,
	config: RouterConfig,
	files: string[],
	debug: boolean,
): void {
	if (typeof pi.registerCommand !== "function") return;

	pi.registerCommand("jev-router", {
		description: "Inspect or control pi-jev-router: /jev-router status | usage | reset | thinking | help",
		handler: async (args, ctx) => {
			const [sub, ...rest] = String(args ?? "")
				.trim()
				.split(/\s+/)
				.filter(Boolean);

			if (sub === undefined || ["help", "--help", "-h"].includes(sub)) {
				respond(ctx, HELP_TEXT, "info");
				return;
			}

			if (sub === "status") {
				if (rest.length > 0) {
					respond(ctx, "Usage: /jev-router status", "error");
					return;
				}
				respond(ctx, formatStatus(ctx, config, files, debug), "info");
				return;
			}

			if (sub === "usage") {
				if (rest.some((flag) => flag !== "--session" && flag !== "--json")) {
					respond(ctx, "Usage: /jev-router usage [--session] [--json]", "error");
					return;
				}
				if (!ctx.sessionManager?.getBranch || !ctx.sessionManager?.getEntries) {
					respond(ctx, "Session manager unavailable for usage query.", "error");
					return;
				}
				const scope = rest.includes("--session") ? "session" : "branch";
				const summary = summarizeClassifierUsage(ctx.sessionManager, config.virtual, scope);
				respond(ctx, rest.includes("--json") ? JSON.stringify(summary) : formatUsageText(summary), "info");
				return;
			}

			if (sub === "reset") {
				if (rest.length > 0) {
					respond(ctx, "Usage: /jev-router reset", "error");
					return;
				}
				if (typeof pi.appendEntry !== "function") {
					respond(ctx, "Cannot reset routing state: host does not support session entries.", "error");
					return;
				}
				try {
					pi.appendEntry(VIRTUAL_MODEL_STATE_ENTRY, {
						provider: config.virtual.provider,
						modelId: config.virtual.id,
						state: null,
					});
					respond(ctx, "Routing state reset for this branch. The next user message will classify fresh.", "info");
				} catch {
					diagnosticFailure();
					respond(ctx, "Failed to persist routing state reset.", "error");
				}
				return;
			}

			if (sub === "thinking") {
				if (rest.length > 1) {
					respond(ctx, `Usage: /jev-router thinking [auto|${ALL_THINKING_LEVELS.join("|")}]`, "error");
					return;
				}
				const rawState = readRawBranchState(ctx, config);
				const branch = ctx.sessionManager?.getBranch?.() ?? [];
				const exists = (provider: string, id: string) =>
					typeof ctx.modelRegistry?.find === "function" ? Boolean(ctx.modelRegistry.find(provider, id)) : true;
				const activeState = parseRouteState(rawState, config, routingConfigHash(config), branch, exists);

				if (rest.length === 0) {
					if (!activeState) {
						respond(ctx, "Thinking mode: slot (auto; no active branch state yet).", "info");
						return;
					}
					const mode =
						activeState.thinkingMode === "manual"
							? activeState.pinnedThinking
								? `manual (pinned: ${activeState.pinnedThinking})`
								: `manual (following pi: ${activeState.lastRequestThinking ?? "request"})`
							: "slot (auto)";
					respond(ctx, `Thinking mode: ${mode}`, "info");
					return;
				}

				const arg = rest[0];
				if (arg !== "auto" && !(ALL_THINKING_LEVELS as readonly string[]).includes(arg)) {
					respond(
						ctx,
						`Invalid thinking level ${JSON.stringify(arg)}. Allowed: auto, ${ALL_THINKING_LEVELS.join(", ")}`,
						"error",
					);
					return;
				}

				if (!activeState) {
					if (arg === "auto") {
						respond(ctx, "Already in automatic slot-thinking mode.", "info");
					} else {
						respond(
							ctx,
							"No active routing state on this branch yet. Select a thinking level in pi (Shift+Tab) or run this after the first turn.",
							"info",
						);
					}
					return;
				}

				if (typeof pi.appendEntry !== "function") {
					respond(ctx, "Cannot update thinking mode: host does not support session entries.", "error");
					return;
				}

				const nextState: RouteState =
					arg === "auto"
						? {
								...activeState,
								thinkingMode: "slot",
								pinnedThinking: undefined,
								lastRequestThinking: undefined,
							}
						: {
								...activeState,
								thinkingMode: "manual",
								pinnedThinking: arg as ModelThinkingLevel,
							};

				try {
					pi.appendEntry(VIRTUAL_MODEL_STATE_ENTRY, {
						provider: config.virtual.provider,
						modelId: config.virtual.id,
						state: nextState,
					});
					respond(
						ctx,
						arg === "auto"
							? "Thinking mode set to slot (auto) for this branch."
							: `Thinking level pinned to "${arg}" for this branch. Run /jev-router thinking auto to restore slot defaults.`,
						"info",
					);
				} catch {
					diagnosticFailure();
					respond(ctx, "Failed to update thinking mode.", "error");
				}
				return;
			}

			respond(ctx, `Unknown command ${JSON.stringify(sub)}.\n${HELP_TEXT}`, "error");
		},
	});
}
