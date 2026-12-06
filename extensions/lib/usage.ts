import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { diagnosticFailure, finiteNonnegative, sanitizeTokenCounts, USAGE_TOKEN_FIELDS } from "./diagnostics.ts";
import type { ClassifierUsage, RouterConfig } from "./types.ts";

export const USAGE_ENTRY = "pi-jev-router.classifier-usage";
const VALID_STATUSES = new Set(["pending", "stop", "error", "aborted", "timeout", "length"]);
const TERMINAL_STATUSES = new Set(["stop", "error", "aborted", "timeout", "length"]);

export interface ClassificationRecord {
	schemaVersion: 1;
	callId: string;
	virtual: { provider: string; id: string };
	provider: string;
	model: string;
	api?: string;
	status: "pending" | "stop" | "error" | "aborted" | "timeout" | "length";
	usage?: ClassifierUsage;
}

export interface ClassifierUsageSummary {
	scope: "branch" | "session";
	calls: number;
	pendingCalls: number;
	missingUsageCalls: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
	};
	knownCost: number;
	unknownCostCalls: number;
	cost: number | "unknown";
	apis: string[];
}

/** Reconstruct branch/session snapshots; a call ID contributes at most once. */
export function summarizeClassifierUsage(
	manager: Pick<ExtensionContext["sessionManager"], "getBranch" | "getEntries">,
	virtual = { provider: "jev", id: "auto" },
	scope: "branch" | "session" = "branch",
): ClassifierUsageSummary {
	const calls = new Map<string, ClassificationRecord>();
	const apis = new Set<string>();
	const entries = scope === "session" ? manager.getEntries() : manager.getBranch();

	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== USAGE_ENTRY) continue;
		const data = entry.data as ClassificationRecord | undefined;
		if (
			!data ||
			data.schemaVersion !== 1 ||
			typeof data.callId !== "string" ||
			!data.callId ||
			data.virtual?.provider !== virtual.provider ||
			data.virtual?.id !== virtual.id ||
			!VALID_STATUSES.has(data.status)
		) {
			continue;
		}
		const existing = calls.get(data.callId);
		if (existing && existing.status !== "pending" && data.status === "pending") continue;
		calls.set(data.callId, data);
	}

	for (const record of calls.values()) {
		if (typeof record.api === "string" && record.api) apis.add(record.api);
	}

	const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	let pendingCalls = 0;
	let missingUsageCalls = 0;
	let knownCost = 0;
	let unknownCostCalls = 0;

	for (const record of calls.values()) {
		if (record.status === "pending") pendingCalls++;
		const safe = record.usage?.tokens ? sanitizeTokenCounts(record.usage.tokens) : {};
		if (Object.keys(safe).length === 0) {
			missingUsageCalls++;
		} else {
			for (const key of USAGE_TOKEN_FIELDS) tokens[key] += safe[key] ?? 0;
			if (safe.totalTokens === undefined) {
				tokens.totalTokens +=
					(safe.input ?? 0) + (safe.output ?? 0) + (safe.cacheRead ?? 0) + (safe.cacheWrite ?? 0);
			}
		}
		const cost = finiteNonnegative(record.usage?.cost);
		if (cost !== null) knownCost += cost;
		else unknownCostCalls++;
	}

	return {
		scope,
		calls: calls.size,
		pendingCalls,
		missingUsageCalls,
		tokens,
		knownCost,
		unknownCostCalls,
		cost: unknownCostCalls > 0 ? "unknown" : knownCost,
		apis: [...apis].sort(),
	};
}

/** Pending is durable before the call; only the bounded caller writes a terminal snapshot. */
export function beginClassificationUsage(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	config: RouterConfig,
	api?: string,
): (status: string, usage?: ClassifierUsage, resultApi?: string) => void {
	if (typeof pi.appendEntry !== "function" || !config.classifier) {
		return () => {};
	}
	const sessionId = ctx.sessionManager?.getSessionId?.();
	const record: ClassificationRecord = {
		schemaVersion: 1,
		callId: randomUUID(),
		virtual: { provider: config.virtual.provider, id: config.virtual.id },
		provider: config.classifier.provider,
		model: config.classifier.id,
		status: "pending",
		...(api ? { api } : {}),
	};
	try {
		pi.appendEntry(USAGE_ENTRY, record);
	} catch {
		diagnosticFailure();
		return () => {};
	}

	let finished = false;
	return (status: string, usage?: ClassifierUsage, resultApi?: string) => {
		if (finished) return;
		finished = true;
		const sameSession = ctx.sessionManager?.getSessionId?.() === sessionId;
		const onBranch = ctx.sessionManager
			?.getBranch?.()
			.some(
				(entry) =>
					entry.type === "custom" &&
					entry.customType === USAGE_ENTRY &&
					(entry.data as ClassificationRecord | undefined)?.callId === record.callId,
			);
		if (!sameSession || !onBranch) return;

		const finalStatus = TERMINAL_STATUSES.has(status) ? (status as ClassificationRecord["status"]) : "error";
		const finalApi = resultApi ?? api;
		try {
			pi.appendEntry(USAGE_ENTRY, {
				...record,
				status: finalStatus,
				...(finalApi ? { api: finalApi } : {}),
				...(usage ? { usage } : {}),
			});
		} catch {
			diagnosticFailure();
		}
	};
}
