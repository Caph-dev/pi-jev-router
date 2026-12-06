import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

export const PACKAGE_NAME = "pi-jev-router";

export const ALL_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export const STRATEGIES = ["adaptive", "fixed"] as const;
export type RouterStrategy = (typeof STRATEGIES)[number];

export const HANDOFF_POLICIES = ["guarded", "first-write"] as const;
export type HandoffPolicy = (typeof HANDOFF_POLICIES)[number];

export type SlotName = "complex" | "standard" | "implementation";

export interface ModelTarget {
	provider: string;
	id: string;
	thinking?: ModelThinkingLevel;
}

export interface RouterConfig {
	strategy: RouterStrategy;
	/** Default provider for model slots that do not specify their own provider. */
	provider: string;
	models: {
		complex: ModelTarget;
		standard: ModelTarget;
		implementation: ModelTarget | null;
		direct: ModelTarget | null;
	};
	classifier: {
		provider: string;
		id: string;
		timeoutMs: number;
		temperature?: number;
	} | null;
	threshold: number;
	promptLimit: number;
	adaptive: {
		handoffPolicy: HandoffPolicy;
		handoffThreshold: number;
		handoffTools: string[];
		downgradeThreshold: number;
		minDwellTurns: number;
		resetOnCompaction: boolean;
		historyMaxTurns: number;
		historyCharLimit: number;
	};
	virtual: {
		provider: string;
		id: string;
		name: string;
		thinkingLevels: readonly ModelThinkingLevel[];
		contextWindow: number;
		maxTokens: number;
	};
	diagnostics: {
		record: boolean;
	};
	debug: boolean;
}

export const STATE_VERSION = 4 as const;

export interface HandoffEvidence {
	inputHash: string;
	probability: number;
}

export interface RouteState {
	version: typeof STATE_VERSION;
	strategy: RouterStrategy;
	configHash: string;
	slot: SlotName;
	provider: string;
	model: string;
	stageSeq: number;
	handoff: "armed" | "locked";
	handoffAnchorId: string | null;
	handoffEvidence?: HandoffEvidence;
	lastUserEntryId: string | null;
	lastCompactionId: string | null;
	turnsInComplex: number;
	thinkingMode: "slot" | "manual";
	pinnedThinking?: ModelThinkingLevel;
	lastRequestThinking?: ModelThinkingLevel;
}

export type RouterRequest = ModelRouteRequest<unknown>;
export type Branch = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
export type Projection = ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>;

export type UnavailableReason =
	| "disabled"
	| "missing-classifier"
	| "timeout"
	| "error"
	| "invalid-answer"
	| "missing-input";

export interface ClassifierUsage {
	tokens: Record<string, number>;
	cost: number | "unknown";
}

export type ComplexityAssessment = (
	| { kind: "classified"; probability: number; durationMs: number }
	| { kind: "unavailable"; reason: UnavailableReason; durationMs: number }
) & {
	usage?: ClassifierUsage;
	api?: string;
};

export type ComplexityResult = ComplexityAssessment | { kind: "cancelled"; durationMs: number };

export type DecisionReason =
	| "direct"
	| "initial"
	| "previous-reused"
	| "state-reset"
	| "retry-sticky"
	| "handoff-write"
	| "handoff-no-evidence"
	| "handoff-model-unavailable"
	| "upgrade"
	| "downgrade"
	| "hold-dwell"
	| "stay-standard"
	| "stay-complex"
	| "stay-implementation"
	| "stay-unavailable"
	| "compaction-upgrade"
	| "compaction-downgrade"
	| "compaction-hold"
	| "compaction-reset"
	| "compaction-unavailable"
	| "target-missing"
	| "already-evaluated"
	| "keep-state";

export interface RecentTurn {
	user: string;
	assistant: string[];
}

export interface AdaptiveClassifierInput {
	current: string;
	recentTurns: RecentTurn[];
	historyPartial: boolean;
}

export type ClassifierInput = AdaptiveClassifierInput | { prompt: string };
