/**
 * pi-jev-router - a virtual pi model that routes between physical models by complexity and phase.
 *
 * Registers one virtual model (default `jev/auto`) supporting two strategies:
 * - `adaptive` (default): classifies on new user and compaction boundaries, hands off from
 *   `standard` to `implementation` after a qualifying write, and stays sticky in `implementation`
 *   across simple follow-ups until a complex prompt upgrades to `complex`.
 * - `fixed`: classifies once on the first user message, hands off to `implementation` on the
 *   first successful write, and stays there for the rest of the branch.
 *
 * Supports cross-provider model slots and per-slot thinking levels. Configuration is loaded from
 * `$JEV_ROUTER_CONFIG`, or `~/.pi/agent/jev-router.json` merged with `<cwd>/.pi/jev-router.json`.
 */

import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext, ModelRoute } from "@earendil-works/pi-coding-agent";

import { classifyComplexity } from "./lib/classifier.ts";
import { registerRouterCommand } from "./lib/commands.ts";
import {
	agentDir,
	CONFIG_ENV,
	CONFIG_FILE_NAME,
	DEBUG_ENV,
	DEFAULT_CONFIG,
	fail,
	formatTarget,
	loadConfig,
	parseDebugEnv,
} from "./lib/config.ts";
import { createDiagnostics, diagnosticFailure, finiteNonnegative } from "./lib/diagnostics.ts";
import { routeRequest } from "./lib/engine.ts";
import { PACKAGE_NAME, STATE_VERSION, type ClassifierUsage, type ComplexityAssessment, type RouterRequest, type RouteState } from "./lib/types.ts";
import { summarizeClassifierUsage } from "./lib/usage.ts";

export { DEFAULT_CONFIG, loadConfig, summarizeClassifierUsage };
export type { RouterConfig, RouteState } from "./lib/types.ts";

export default function (pi: ExtensionAPI) {
	const { config, files } = loadConfig();
	const debug = config.debug || parseDebugEnv(process.env[DEBUG_ENV]);
	const recordDecision = createDiagnostics(pi, config.diagnostics.record);

	const log = (message: string) => {
		if (!debug) return;
		try {
			console.error(`[${PACKAGE_NAME}] ${message}`);
		} catch {
			diagnosticFailure();
		}
	};

	const configLocation =
		files.length > 0
			? files.join(" or ")
			: `${join(agentDir(), CONFIG_FILE_NAME)} (or a file named by $${CONFIG_ENV})`;

	log(`config: ${files.length > 0 ? files.join(", ") : "built-in defaults"}`);
	log(
		`strategy=${config.strategy} | complex=${formatTarget(config.models.complex)} | ` +
			`standard=${formatTarget(config.models.standard)} | ` +
			`implementation=${config.models.implementation ? formatTarget(config.models.implementation) : "none"}`,
	);

	registerRouterCommand(pi, config, files, debug);

	const definition = {
		provider: config.virtual.provider,
		id: config.virtual.id,
		name: config.virtual.name,
		thinkingLevels: config.virtual.thinkingLevels,
		contextWindow: config.virtual.contextWindow,
		maxTokens: config.virtual.maxTokens,
		async route(request: RouterRequest, ctx: ExtensionContext): Promise<ModelRoute<RouteState>> {
			request.signal?.throwIfAborted();

			const manager = ctx.sessionManager;
			if (
				request.reason !== "direct" &&
				config.strategy === "adaptive" &&
				(!manager ||
					typeof manager.getBranch !== "function" ||
					typeof manager.getLeafId !== "function" ||
					typeof manager.buildSessionProjection !== "function")
			) {
				fail("adaptive requires host branch/projection support; upgrade pi or use strategy fixed");
			}

			let classifierStatus = "not-called";
			let classifierDurationMs = 0;
			let classifierApi: string | null = null;
			let probability: number | undefined;
			let usage: ClassifierUsage | undefined;

			const branch = manager?.getBranch?.() ?? [];
			const leaf = manager?.getLeafId?.() ?? null;
			const projection = manager?.buildSessionProjection?.();
			const sessionId = manager?.getSessionId?.();

			const decision = await routeRequest(request, config, {
				branch,
				leaf,
				projection,
				exists: (provider, id) => Boolean(ctx.modelRegistry.find(provider, id)),
				modelThinkingLevels: pi.getSettings()?.modelThinkingLevels ?? {},
				assess: async (input, user): Promise<ComplexityAssessment> => {
					const result = await classifyComplexity(pi, request, ctx, config, input, {
						sessionId,
						sourceLeaf: leaf,
						user,
					});
					if (result.kind === "cancelled") {
						throw new DOMException("Classification cancelled", "AbortError");
					}
					classifierStatus = result.kind === "unavailable" ? result.reason : result.kind;
					classifierDurationMs = result.durationMs;
					classifierApi = result.api ?? null;
					probability = result.kind === "classified" ? result.probability : undefined;
					usage = result.usage;
					return result;
				},
			});

			request.signal?.throwIfAborted();
			const model = ctx.modelRegistry.find(decision.target.provider, decision.target.id);
			if (!model) {
				fail(
					`model ${decision.target.provider}/${decision.target.id} is not in the catalog. ` +
						`Run \`pi --list-models\` and set "provider" and "models" in ${configLocation} to models you have configured.`,
				);
			}

			// Sync virtual limits only before the first agent-loop response; direct calls never mutate limits.
			if (
				request.reason !== "direct" &&
				!request.previous &&
				(model.contextWindow !== definition.contextWindow || model.maxTokens !== definition.maxTokens)
			) {
				try {
					pi.registerVirtualModel({
						...definition,
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
					});
					definition.contextWindow = model.contextWindow;
					definition.maxTokens = model.maxTokens;
				} catch {
					log("limits-update-failed");
				}
			}

			const prevState =
				request.state && typeof request.state === "object"
					? (request.state as Partial<RouteState>)
					: undefined;
			const fromProvider = prevState?.provider ?? request.previous?.model.provider ?? null;
			const fromId = prevState?.model ?? request.previous?.model.id ?? null;
			const switched =
				fromId !== null && (fromId !== decision.target.id || fromProvider !== decision.target.provider);

			log(
				`${request.reason} → ${decision.target.provider}/${decision.target.id} • ${decision.thinkingLevel}` +
					` • ${decision.reason} • ctx ${model.contextWindow}/${model.maxTokens}`,
			);

			const recordPayload = {
				version: STATE_VERSION,
				strategy: config.strategy,
				requestReason: request.reason,
				stageSeq: decision.stageSeq,
				from: fromId && fromProvider ? { provider: fromProvider, id: fromId } : null,
				to: { provider: decision.target.provider, id: decision.target.id },
				slot: decision.slot,
				decisionReason: decision.reason,
				classifierStatus,
				classifierApi,
				probability,
				classifierDurationMs,
				switched,
				...(usage ? { usage } : {}),
			};
			log(JSON.stringify(recordPayload));

			request.signal?.throwIfAborted();
			recordDecision(
				ctx,
				{
					...recordPayload,
					requestedThinkingLevel: decision.thinkingLevel,
					contextTokens: finiteNonnegative(ctx.getContextUsage?.()?.tokens),
				},
				model,
			);
			request.signal?.throwIfAborted();

			return {
				model,
				thinkingLevel: decision.thinkingLevel,
				state: decision.state,
			};
		},
	};

	pi.registerVirtualModel(definition);
}
