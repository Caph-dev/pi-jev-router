import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { ALL_THINKING_LEVELS, PACKAGE_NAME, type ClassifierUsage } from "./types.ts";

export const USAGE_TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
const STOP_REASONS = new Set(["stop", "length", "toolUse", "error", "aborted"]);

export function finiteNonnegative(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function sanitizeTokenCounts(raw: Record<string, unknown>): Record<string, number> {
	const tokens: Record<string, number> = {};
	for (const key of USAGE_TOKEN_FIELDS) {
		const value = finiteNonnegative(raw[key]);
		if (value !== null) tokens[key] = value;
	}
	return tokens;
}

export function sanitizeClassifierUsage(usage: unknown, price: unknown): ClassifierUsage | undefined {
	if (!usage || typeof usage !== "object") return undefined;
	const raw = usage as Record<string, unknown>;
	const tokens = sanitizeTokenCounts(raw);
	const knownPrice =
		Boolean(price) &&
		typeof price === "object" &&
		Object.values(price as Record<string, unknown>).some((value) => typeof value === "number" && value > 0);
	const rawCost = raw.cost && typeof raw.cost === "object" ? (raw.cost as Record<string, unknown>) : undefined;
	const total = finiteNonnegative(rawCost?.total);
	return {
		tokens,
		cost: knownPrice && total !== null ? total : "unknown",
	};
}

export function safeUsage(raw: unknown) {
	if (!raw || typeof raw !== "object") return "unknown" as const;
	const record = raw as Record<string, unknown>;
	const rawCost =
		record.cost && typeof record.cost === "object" ? (record.cost as Record<string, unknown>) : undefined;
	const cost = Object.fromEntries(COST_FIELDS.map((key) => [key, finiteNonnegative(rawCost?.[key])]));
	// Catalogs use all-zero prices for unpriced models too; zero cannot establish free billing.
	const estimated = Object.values(cost).some((value) => value !== null && value > 0);
	return {
		input: finiteNonnegative(record.input),
		output: finiteNonnegative(record.output),
		cacheRead: finiteNonnegative(record.cacheRead),
		cacheWrite: finiteNonnegative(record.cacheWrite),
		cacheWrite1h: finiteNonnegative(record.cacheWrite1h),
		reasoning: finiteNonnegative(record.reasoning),
		totalTokens: finiteNonnegative(record.totalTokens),
		costSource: estimated ? ("catalog-estimate" as const) : ("unknown" as const),
		cost: estimated ? cost : null,
	};
}

export function failureCategory(stopReason: unknown, error: unknown): string | null {
	if (stopReason === "aborted") return "cancelled";
	if (stopReason !== "error") return null;
	const text = typeof error === "string" ? error : "";
	if (/timeout|timed out|deadline/i.test(text)) return "timeout";
	if (/overload|overloaded|capacity|server_error/i.test(text)) return "overloaded";
	if (/rate.limit|too many requests|\b429\b/i.test(text)) return "rate-limit";
	if (/unauthori[sz]ed|forbidden|api.?key|\b40[13]\b/i.test(text)) return "authentication";
	if (/context.{0,30}(length|limit|window)|too many tokens/i.test(text)) return "context-limit";
	if (/network|fetch failed|econnreset|enotfound/i.test(text)) return "network";
	return "provider-error";
}

/** Diagnostics cannot change a routing decision or expose raw persistence/provider errors. */
export function diagnosticFailure(): void {
	try {
		console.error(`[${PACKAGE_NAME}] diagnostics-unavailable`);
	} catch {
		/* best effort */
	}
}

interface PendingOutcome {
	decisionId: string;
	provider: string;
	model: string;
	started: number;
	sessionId: string | undefined;
}

export function createDiagnostics(pi: ExtensionAPI, enabled: boolean) {
	let pending: PendingOutcome | undefined;

	if (enabled && typeof pi.on === "function") {
		pi.on("message_end", (event, ctx) => {
			const message = event.message;
			if (
				message.role !== "assistant" ||
				!pending ||
				message.provider !== pending.provider ||
				message.model !== pending.model
			) {
				return;
			}
			const item = pending;
			pending = undefined;
			const currentSessionId = ctx.sessionManager?.getSessionId?.();
			const onBranch = ctx.sessionManager
				?.getBranch?.()
				.some(
					(entry) =>
						entry.type === "custom" &&
						entry.customType === "pi-jev-router.decision" &&
						(entry.data as { decisionId?: unknown } | undefined)?.decisionId === item.decisionId,
				);
			if (currentSessionId !== item.sessionId || !onBranch) return;

			const level = (message as { thinkingLevel?: unknown }).thinkingLevel;
			const actualThinkingLevel =
				typeof level === "string" && (ALL_THINKING_LEVELS as readonly string[]).includes(level) ? level : null;
			try {
				pi.appendEntry("pi-jev-router.outcome", {
					schemaVersion: 1,
					decisionId: item.decisionId,
					provider: item.provider,
					model: item.model,
					stopReason: STOP_REASONS.has(message.stopReason) ? message.stopReason : "unknown",
					succeeded: message.stopReason === "stop" || message.stopReason === "toolUse",
					failureCategory: failureCategory(message.stopReason, message.errorMessage),
					actualThinkingLevel,
					elapsedMs: finiteNonnegative(performance.now() - item.started),
					usage: safeUsage(message.usage),
				});
			} catch {
				diagnosticFailure();
			}
		});

		const clear = () => {
			pending = undefined;
		};
		pi.on("agent_end", clear);
		pi.on("session_start", clear);
		pi.on("session_before_switch", clear);
		pi.on("session_tree", clear);
		pi.on("session_shutdown", clear);
	}

	return (ctx: ExtensionContext, decision: Record<string, unknown>, model: { provider: string; id: string }) => {
		if (!enabled || decision.requestReason === "direct") return;
		pending = undefined;
		if (typeof pi.appendEntry !== "function") return;
		try {
			const decisionId = randomUUID();
			pi.appendEntry("pi-jev-router.decision", { schemaVersion: 1, ...decision, decisionId });
			pending = {
				decisionId,
				provider: model.provider,
				model: model.id,
				started: performance.now(),
				sessionId: ctx.sessionManager?.getSessionId?.(),
			};
		} catch {
			diagnosticFailure();
		}
	};
}
