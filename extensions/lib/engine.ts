import { createHash } from "node:crypto";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

import { routingConfigHash } from "./config.ts";
import {
	buildClassifierInput,
	currentUser,
	hasSuccessfulWriteAfterBoundary,
	latestCompactionId,
	type CurrentUserTurn,
} from "./session-input.ts";
import {
	ALL_THINKING_LEVELS,
	STATE_VERSION,
	type Branch,
	type ClassifierInput,
	type ComplexityAssessment,
	type DecisionReason,
	type HandoffEvidence,
	type ModelTarget,
	type Projection,
	type RouterConfig,
	type RouterRequest,
	type RouteState,
	type SlotName,
} from "./types.ts";

const FIXED_WRITE_TOOLS = ["edit", "write"] as const;
const VALID_SLOTS = new Set<SlotName>(["complex", "standard", "implementation"]);

export interface RouteHost {
	branch: Branch;
	leaf: string | null;
	projection: Projection | undefined;
	exists: (provider: string, id: string) => boolean;
	modelThinkingLevels: Record<string, ModelThinkingLevel>;
	assess: (input: ClassifierInput, user: CurrentUserTurn | undefined) => Promise<ComplexityAssessment>;
}

export interface RouteDecision {
	target: { provider: string; id: string };
	thinkingLevel: ModelThinkingLevel;
	state?: RouteState;
	reason: DecisionReason;
	slot: SlotName | "direct";
	stageSeq: number | null;
}

function isValidThinking(value: unknown): value is ModelThinkingLevel {
	return typeof value === "string" && (ALL_THINKING_LEVELS as readonly string[]).includes(value);
}

function isNullableNonEmptyString(value: unknown): value is string | null {
	return value === null || (typeof value === "string" && value.length > 0);
}

function sameModel(a: { provider: string; id: string }, b: { provider: string; id: string }): boolean {
	return a.provider === b.provider && a.id === b.id;
}

export function statesEqual(a: RouteState, b: RouteState): boolean {
	return (
		a.version === b.version &&
		a.strategy === b.strategy &&
		a.configHash === b.configHash &&
		a.slot === b.slot &&
		a.provider === b.provider &&
		a.model === b.model &&
		a.stageSeq === b.stageSeq &&
		a.handoff === b.handoff &&
		a.handoffAnchorId === b.handoffAnchorId &&
		a.lastUserEntryId === b.lastUserEntryId &&
		a.lastCompactionId === b.lastCompactionId &&
		a.turnsInComplex === b.turnsInComplex &&
		a.thinkingMode === b.thinkingMode &&
		a.pinnedThinking === b.pinnedThinking &&
		a.lastRequestThinking === b.lastRequestThinking &&
		a.handoffEvidence?.inputHash === b.handoffEvidence?.inputHash &&
		a.handoffEvidence?.probability === b.handoffEvidence?.probability
	);
}

/**
 * Validates saved v4 branch state. Returns `undefined` when absent, legacy, corrupted,
 * incompatible with the current config, or pointing to a model no longer in the catalog.
 */
export function parseRouteState(
	raw: unknown,
	config: RouterConfig,
	configHash: string,
	branch: Branch,
	exists: (provider: string, id: string) => boolean,
): RouteState | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const candidate = raw as Partial<RouteState>;
	if (candidate.version !== STATE_VERSION) return undefined;
	if (candidate.strategy !== config.strategy || candidate.configHash !== configHash) return undefined;
	if (!candidate.slot || !VALID_SLOTS.has(candidate.slot)) return undefined;
	if (typeof candidate.provider !== "string" || !candidate.provider) return undefined;
	if (typeof candidate.model !== "string" || !candidate.model) return undefined;
	if (!Number.isSafeInteger(candidate.stageSeq) || (candidate.stageSeq as number) < 1) return undefined;
	if (candidate.handoff !== "armed" && candidate.handoff !== "locked") return undefined;
	if (
		!isNullableNonEmptyString(candidate.handoffAnchorId) ||
		!isNullableNonEmptyString(candidate.lastUserEntryId) ||
		!isNullableNonEmptyString(candidate.lastCompactionId)
	) {
		return undefined;
	}
	if (!Number.isSafeInteger(candidate.turnsInComplex) || (candidate.turnsInComplex as number) < 0) return undefined;
	if (candidate.thinkingMode !== "slot" && candidate.thinkingMode !== "manual") return undefined;
	if (candidate.pinnedThinking !== undefined && !isValidThinking(candidate.pinnedThinking)) return undefined;
	if (candidate.lastRequestThinking !== undefined && !isValidThinking(candidate.lastRequestThinking)) return undefined;

	if (candidate.handoffEvidence !== undefined) {
		const ev = candidate.handoffEvidence;
		if (
			!ev ||
			typeof ev !== "object" ||
			typeof ev.inputHash !== "string" ||
			!ev.inputHash ||
			typeof ev.probability !== "number" ||
			!Number.isFinite(ev.probability) ||
			ev.probability < 0 ||
			ev.probability > 1
		) {
			return undefined;
		}
	}

	if (!exists(candidate.provider, candidate.model)) return undefined;

	const state = candidate as RouteState;
	if (state.handoff === "armed") {
		const anchorPresent = Boolean(
			state.handoffAnchorId && branch.some((entry) => entry.id === state.handoffAnchorId),
		);
		if (!anchorPresent || state.slot === "implementation") {
			return { ...state, handoff: "locked", handoffEvidence: undefined };
		}
	}
	return state;
}

function slotTarget(config: RouterConfig, slot: SlotName): ModelTarget {
	if (slot === "implementation" && config.models.implementation) return config.models.implementation;
	if (slot === "complex") return config.models.complex;
	return config.models.standard;
}

function slotForModel(config: RouterConfig, provider: string, id: string): SlotName {
	if (config.models.implementation && sameModel(config.models.implementation, { provider, id })) {
		return "implementation";
	}
	if (sameModel(config.models.complex, { provider, id })) return "complex";
	return "standard";
}

function previousPlanningSlot(
	request: RouterRequest,
	config: RouterConfig,
	exists: (provider: string, id: string) => boolean,
): SlotName | undefined {
	const prev = request.previous?.model;
	if (!prev || !exists(prev.provider, prev.id)) return undefined;
	if (sameModel(config.models.standard, prev)) return "standard";
	if (sameModel(config.models.complex, prev)) return "complex";
	return undefined;
}

function isConfiguredOrSaved(
	target: { provider: string; id: string },
	config: RouterConfig,
	saved: RouteState | undefined,
): boolean {
	const configured: Array<ModelTarget | null> = [
		config.models.complex,
		config.models.standard,
		config.models.implementation,
		config.models.direct,
	];
	if (configured.some((entry) => entry !== null && sameModel(entry, target))) return true;
	return Boolean(saved && saved.provider === target.provider && saved.model === target.model);
}

function resolveThinking(
	request: RouterRequest,
	state: RouteState,
	config: RouterConfig,
	modelThinkingLevels: Record<string, ModelThinkingLevel>,
	explicitOverride?: ModelThinkingLevel,
): { state: RouteState; thinkingLevel: ModelThinkingLevel } {
	if (explicitOverride !== undefined) {
		return { state, thinkingLevel: explicitOverride };
	}

	let nextState = state;
	const interactiveChange =
		state.lastRequestThinking !== undefined && request.thinkingLevel !== state.lastRequestThinking;

	if (interactiveChange) {
		nextState = {
			...state,
			thinkingMode: "manual",
			pinnedThinking: undefined,
			lastRequestThinking: request.thinkingLevel,
		};
	} else if (state.lastRequestThinking === undefined) {
		nextState = {
			...state,
			lastRequestThinking: request.thinkingLevel,
		};
	}

	if (nextState.thinkingMode === "manual") {
		return {
			state: nextState,
			thinkingLevel: nextState.pinnedThinking ?? request.thinkingLevel,
		};
	}

	const configuredSlot =
		nextState.slot === "implementation"
			? config.models.implementation
			: nextState.slot === "complex"
				? config.models.complex
				: config.models.standard;
	const slotThinking =
		configuredSlot && sameModel(configuredSlot, { provider: nextState.provider, id: nextState.model })
			? configuredSlot.thinking
			: undefined;
	const physicalKey = `${nextState.provider}/${nextState.model}`;
	const thinkingLevel = slotThinking ?? modelThinkingLevels[physicalKey] ?? request.thinkingLevel;

	return { state: nextState, thinkingLevel };
}

function guardedEvidence(
	slot: SlotName,
	completeInput: boolean,
	result: ComplexityAssessment | undefined,
	inputHash: string,
	config: RouterConfig,
): HandoffEvidence | undefined {
	if (
		slot === "standard" &&
		completeInput &&
		result?.kind === "classified" &&
		result.probability < config.threshold &&
		result.probability <= config.adaptive.handoffThreshold
	) {
		return { inputHash, probability: result.probability };
	}
	return undefined;
}

function canArmAdaptiveHandoff(
	slot: SlotName,
	user: CurrentUserTurn | undefined,
	leafInBranch: boolean,
	evidence: HandoffEvidence | undefined,
	config: RouterConfig,
): boolean {
	if (slot !== "standard") return false;
	if (!user || !leafInBranch || !config.models.implementation || config.adaptive.handoffTools.length === 0) {
		return false;
	}
	return config.adaptive.handoffPolicy === "first-write" || evidence !== undefined;
}

function finalizeDecision(
	request: RouterRequest,
	candidate: RouteState,
	originalValid: RouteState | undefined,
	reason: DecisionReason,
	config: RouterConfig,
	modelThinkingLevels: Record<string, ModelThinkingLevel>,
	explicitThinking?: ModelThinkingLevel,
): RouteDecision {
	request.signal?.throwIfAborted();
	const resolved = resolveThinking(request, candidate, config, modelThinkingLevels, explicitThinking);
	let finalState = resolved.state;

	if (originalValid && request.state && typeof request.state === "object" && statesEqual(finalState, originalValid)) {
		// Return the exact incoming reference when nothing changed so pi does not write a duplicate state entry.
		const raw = request.state as RouteState;
		if (statesEqual(raw, finalState)) {
			finalState = raw;
		}
	}

	return {
		target: { provider: finalState.provider, id: finalState.model },
		thinkingLevel: resolved.thinkingLevel,
		state: finalState,
		reason,
		slot: finalState.slot,
		stageSeq: finalState.stageSeq,
	};
}

export async function routeRequest(
	request: RouterRequest,
	config: RouterConfig,
	host: RouteHost,
): Promise<RouteDecision> {
	request.signal?.throwIfAborted();

	if (request.reason === "direct") {
		const target = config.models.direct ?? config.models.implementation ?? config.models.standard;
		return {
			target: { provider: target.provider, id: target.id },
			// Only an explicit direct slot thinking overrides the host's direct thinking level (usually "off").
			thinkingLevel: config.models.direct?.thinking ?? request.thinkingLevel,
			reason: "direct",
			slot: "direct",
			stageSeq: null,
		};
	}

	const { branch, leaf, projection, exists, modelThinkingLevels, assess } = host;
	const configHash = routingConfigHash(config);
	const compaction = latestCompactionId(branch);
	const leafInBranch = Boolean(leaf && branch.some((entry) => entry.id === leaf));
	const user = projection ? currentUser(projection) : undefined;
	const validState = parseRouteState(request.state, config, configHash, branch, exists);
	const hadSavedState = request.state !== undefined && request.state !== null;

	// 1. Sticky retry: never classifies, never hands off, never consumes a pending compaction.
	if (request.reason === "retry") {
		const failed = request.failed;
		const failedEligible = Boolean(
			failed &&
				exists(failed.model.provider, failed.model.id) &&
				isConfiguredOrSaved(failed.model, config, validState),
		);

		if (failedEligible && failed) {
			if (validState && validState.provider === failed.model.provider && validState.model === failed.model.id) {
				// Same-model retry keeps armed handoff, evidence, and anchor intact.
				return finalizeDecision(
					request,
					validState,
					validState,
					"retry-sticky",
					config,
					modelThinkingLevels,
					failed.thinkingLevel,
				);
			}
			const nextSlot = slotForModel(config, failed.model.provider, failed.model.id);
			const nextState: RouteState = validState
				? {
						...validState,
						slot: nextSlot,
						provider: failed.model.provider,
						model: failed.model.id,
						stageSeq: validState.stageSeq + 1,
						handoff: "locked",
						handoffEvidence: undefined,
						handoffAnchorId: leaf,
						turnsInComplex: nextSlot === "complex" ? validState.turnsInComplex : 0,
					}
				: {
						version: STATE_VERSION,
						strategy: config.strategy,
						configHash,
						slot: nextSlot,
						provider: failed.model.provider,
						model: failed.model.id,
						stageSeq: 1,
						handoff: "locked",
						handoffAnchorId: leaf,
						lastUserEntryId: user?.id ?? null,
						lastCompactionId: null,
						turnsInComplex: 0,
						thinkingMode: "slot",
					};
			return finalizeDecision(
				request,
				nextState,
				validState,
				"retry-sticky",
				config,
				modelThinkingLevels,
				failed.thinkingLevel,
			);
		}

		if (validState) {
			return finalizeDecision(request, validState, validState, "retry-sticky", config, modelThinkingLevels);
		}

		const fallbackSlot = previousPlanningSlot(request, config, exists) ?? "standard";
		const fallbackTarget = slotTarget(config, fallbackSlot);
		const retryState: RouteState = {
			version: STATE_VERSION,
			strategy: config.strategy,
			configHash,
			slot: fallbackSlot,
			provider: fallbackTarget.provider,
			model: fallbackTarget.id,
			stageSeq: 1,
			handoff: "locked",
			handoffAnchorId: leaf,
			lastUserEntryId: user?.id ?? null,
			lastCompactionId: null,
			turnsInComplex: 0,
			thinkingMode: "slot",
		};
		return finalizeDecision(request, retryState, validState, "retry-sticky", config, modelThinkingLevels);
	}

	const input: ClassifierInput =
		config.strategy === "adaptive" && projection
			? buildClassifierInput(config, projection, branch, user)
			: { prompt: (user?.text ?? "").slice(0, config.promptLimit) };
	const inputHash = createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16);
	const completeInput = Boolean(user && user.text.trim() && !user.hasImages && user.text.length <= config.promptLimit);

	// 2. Initialization (fresh branch or graceful reset after legacy/incompatible/missing-model state).
	if (!validState) {
		const prevSlot = previousPlanningSlot(request, config, exists);
		let slot: SlotName = "standard";
		let reason: DecisionReason = hadSavedState ? "state-reset" : "initial";
		let assessment: ComplexityAssessment | undefined;

		if (request.reason === "user") {
			assessment = await assess(input, user);
			if (assessment.kind === "classified") {
				slot = assessment.probability >= config.threshold ? "complex" : "standard";
			} else if (prevSlot) {
				slot = prevSlot;
				if (!hadSavedState) reason = "previous-reused";
			}
		} else if (prevSlot) {
			slot = prevSlot;
			if (!hadSavedState) reason = "previous-reused";
		}

		const target = slotTarget(config, slot);
		const evidence =
			config.strategy === "adaptive" ? guardedEvidence(slot, completeInput, assessment, inputHash, config) : undefined;
		const armed =
			config.strategy === "fixed"
				? request.reason === "user" && Boolean(config.models.implementation && user && leafInBranch)
				: request.reason === "user" && canArmAdaptiveHandoff(slot, user, leafInBranch, evidence, config);

		const initialState: RouteState = {
			version: STATE_VERSION,
			strategy: config.strategy,
			configHash,
			slot,
			provider: target.provider,
			model: target.id,
			stageSeq: 1,
			handoff: armed ? "armed" : "locked",
			handoffAnchorId: leaf,
			...(armed && evidence ? { handoffEvidence: evidence } : {}),
			lastUserEntryId: user?.id ?? null,
			lastCompactionId: compaction,
			turnsInComplex: 0,
			thinkingMode: "slot",
		};
		return finalizeDecision(request, initialState, undefined, reason, config, modelThinkingLevels);
	}

	// 3. Fixed strategy continuation/subsequent turns.
	if (config.strategy === "fixed") {
		const implementation = config.models.implementation;
		if (
			request.reason === "continuation" &&
			validState.handoff === "armed" &&
			validState.slot !== "implementation" &&
			implementation &&
			hasSuccessfulWriteAfterBoundary(branch, validState.handoffAnchorId, user?.id, FIXED_WRITE_TOOLS)
		) {
			if (!exists(implementation.provider, implementation.id)) {
				const locked: RouteState = { ...validState, handoff: "locked", handoffEvidence: undefined };
				return finalizeDecision(
					request,
					locked,
					validState,
					"handoff-model-unavailable",
					config,
					modelThinkingLevels,
				);
			}
			const handedOff: RouteState = {
				...validState,
				slot: "implementation",
				provider: implementation.provider,
				model: implementation.id,
				stageSeq: validState.stageSeq + 1,
				handoff: "locked",
				handoffAnchorId: leaf,
				handoffEvidence: undefined,
				turnsInComplex: 0,
			};
			return finalizeDecision(request, handedOff, validState, "handoff-write", config, modelThinkingLevels);
		}
		return finalizeDecision(request, validState, validState, "keep-state", config, modelThinkingLevels);
	}

	// 4. Adaptive strategy: user & compaction boundaries (sticky execution + upgrade/downgrade).
	const newUser = request.reason === "user" && Boolean(user && user.id !== validState.lastUserEntryId);
	const pendingCompaction = compaction !== null && compaction !== validState.lastCompactionId;

	if (newUser || ((request.reason === "user" || request.reason === "continuation") && pendingCompaction)) {
		const point: "user" | "compaction" = newUser ? "user" : "compaction";
		const turnsInComplex = validState.slot === "complex" ? validState.turnsInComplex + (newUser ? 1 : 0) : 0;
		const result = await assess(input, user);

		let nextSlot: SlotName = validState.slot;
		let nextProvider = validState.provider;
		let nextModel = validState.model;
		let nextTurns = turnsInComplex;
		let reason: DecisionReason;

		if (validState.slot === "implementation") {
			if (result.kind === "classified" && result.probability >= config.threshold) {
				const complex = config.models.complex;
				if (exists(complex.provider, complex.id)) {
					nextSlot = "complex";
					nextProvider = complex.provider;
					nextModel = complex.id;
					nextTurns = 0;
					reason = point === "compaction" ? "compaction-upgrade" : "upgrade";
				} else {
					reason = "target-missing";
				}
			} else if (point === "compaction" && config.adaptive.resetOnCompaction) {
				const standard = config.models.standard;
				if (exists(standard.provider, standard.id)) {
					nextSlot = "standard";
					nextProvider = standard.provider;
					nextModel = standard.id;
					nextTurns = 0;
					reason = "compaction-reset";
				} else {
					reason = "target-missing";
				}
			} else {
				reason =
					result.kind !== "classified"
						? point === "compaction"
							? "compaction-unavailable"
							: "stay-unavailable"
						: point === "compaction"
							? "compaction-hold"
							: "stay-implementation";
			}
		} else if (validState.slot === "complex") {
			if (result.kind !== "classified") {
				reason = point === "compaction" ? "compaction-unavailable" : "stay-unavailable";
			} else if (completeInput && result.probability <= config.adaptive.downgradeThreshold) {
				if (turnsInComplex >= config.adaptive.minDwellTurns) {
					const standard = config.models.standard;
					if (exists(standard.provider, standard.id)) {
						nextSlot = "standard";
						nextProvider = standard.provider;
						nextModel = standard.id;
						nextTurns = 0;
						reason = point === "compaction" ? "compaction-downgrade" : "downgrade";
					} else {
						reason = "target-missing";
					}
				} else {
					reason = point === "compaction" ? "compaction-hold" : "hold-dwell";
				}
			} else {
				reason = point === "compaction" ? "compaction-hold" : "stay-complex";
			}
		} else {
			// validState.slot === "standard"
			if (result.kind === "classified" && result.probability >= config.threshold) {
				const complex = config.models.complex;
				if (exists(complex.provider, complex.id)) {
					nextSlot = "complex";
					nextProvider = complex.provider;
					nextModel = complex.id;
					nextTurns = 0;
					reason = point === "compaction" ? "compaction-upgrade" : "upgrade";
				} else {
					reason = "target-missing";
				}
			} else {
				reason =
					result.kind !== "classified"
						? point === "compaction"
							? "compaction-unavailable"
							: "stay-unavailable"
						: point === "compaction"
							? "compaction-hold"
							: "stay-standard";
			}
		}

		const evidence = guardedEvidence(nextSlot, completeInput, result, inputHash, config);
		const armed = canArmAdaptiveHandoff(nextSlot, user, leafInBranch, evidence, config);
		const stageChanged =
			nextSlot !== validState.slot || nextProvider !== validState.provider || nextModel !== validState.model;

		const nextState: RouteState = {
			...validState,
			slot: nextSlot,
			provider: nextProvider,
			model: nextModel,
			stageSeq: validState.stageSeq + (stageChanged ? 1 : 0),
			handoff: armed ? "armed" : "locked",
			handoffAnchorId: stageChanged || armed ? leaf : validState.handoffAnchorId,
			handoffEvidence: armed ? evidence : undefined,
			lastUserEntryId: newUser ? user!.id : validState.lastUserEntryId,
			lastCompactionId: compaction,
			turnsInComplex: nextTurns,
		};
		return finalizeDecision(request, nextState, validState, reason, config, modelThinkingLevels);
	}

	// 5. Adaptive write handoff (standard -> implementation).
	const implementation = config.models.implementation;
	if (
		request.reason === "continuation" &&
		validState.slot === "standard" &&
		validState.handoff === "armed" &&
		implementation &&
		user?.id === validState.lastUserEntryId &&
		hasSuccessfulWriteAfterBoundary(branch, validState.handoffAnchorId, user?.id, config.adaptive.handoffTools)
	) {
		if (config.adaptive.handoffPolicy === "guarded") {
			const ev = validState.handoffEvidence;
			const evidenceValid = Boolean(
				completeInput &&
					ev &&
					ev.inputHash === inputHash &&
					ev.probability < config.threshold &&
					ev.probability <= config.adaptive.handoffThreshold,
			);
			if (!evidenceValid) {
				const locked: RouteState = { ...validState, handoff: "locked", handoffEvidence: undefined };
				return finalizeDecision(request, locked, validState, "handoff-no-evidence", config, modelThinkingLevels);
			}
		}

		if (!exists(implementation.provider, implementation.id)) {
			const locked: RouteState = { ...validState, handoff: "locked", handoffEvidence: undefined };
			return finalizeDecision(
				request,
				locked,
				validState,
				"handoff-model-unavailable",
				config,
				modelThinkingLevels,
			);
		}

		const handedOff: RouteState = {
			...validState,
			slot: "implementation",
			provider: implementation.provider,
			model: implementation.id,
			stageSeq: validState.stageSeq + 1,
			handoff: "locked",
			handoffAnchorId: leaf,
			handoffEvidence: undefined,
			turnsInComplex: 0,
		};
		return finalizeDecision(request, handedOff, validState, "handoff-write", config, modelThinkingLevels);
	}

	const idleReason: DecisionReason = request.reason === "user" ? "already-evaluated" : "keep-state";
	return finalizeDecision(request, validState, validState, idleReason, config, modelThinkingLevels);
}
