import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_CONFIG } from "../extensions/lib/config.ts";
import {
	createDiagnostics,
	failureCategory,
	safeUsage,
	sanitizeClassifierUsage,
} from "../extensions/lib/diagnostics.ts";
import { beginClassificationUsage, summarizeClassifierUsage, USAGE_ENTRY } from "../extensions/lib/usage.ts";

describe("diagnostics: sanitization and outcome correlation", () => {
	it("categorizes provider failures without exposing raw error text", () => {
		assert.equal(failureCategory("aborted", "anything"), "cancelled");
		assert.equal(failureCategory("stop", "rate limit"), null);
		assert.equal(failureCategory("error", "429 Too Many Requests"), "rate-limit");
		assert.equal(failureCategory("error", "request timed out"), "timeout");
		assert.equal(failureCategory("error", "503 server_error overloaded"), "overloaded");
		assert.equal(failureCategory("error", "401 unauthorized api key"), "authentication");
		assert.equal(failureCategory("error", "context window length exceeded"), "context-limit");
		assert.equal(failureCategory("error", "fetch failed ECONNRESET"), "network");
		assert.equal(failureCategory("error", "SECRET_PROVIDER_MSG"), "provider-error");
	});

	it("sanitizes usage and never treats all-zero catalog prices as free", () => {
		const zeroPriced = sanitizeClassifierUsage(
			{ input: 10, output: 3, cost: { total: 0 }, secret: "NOPE" },
			{ input: 0, output: 0 },
		);
		assert.deepEqual(zeroPriced, { tokens: { input: 10, output: 3 }, cost: "unknown" });

		const priced = sanitizeClassifierUsage(
			{ input: 10, output: 3, cost: { total: 0.05 } },
			{ input: 1 },
		);
		assert.deepEqual(priced, { tokens: { input: 10, output: 3 }, cost: 0.05 });

		const outcomeZero = safeUsage({ input: 10, output: 2, cost: { total: 0 } });
		assert.notEqual(outcomeZero, "unknown");
		if (outcomeZero !== "unknown") {
			assert.equal(outcomeZero.costSource, "unknown");
			assert.equal(outcomeZero.cost, null);
		}
	});

	it("correlates decision and outcome entries and isolates across session/branch/agent boundaries", () => {
		const entries: any[] = [];
		let branch = entries;
		let sessionId = "s1";
		const events = new Map<string, (...args: any[]) => void>();
		const pi: any = {
			appendEntry: (customType: string, data: any) => {
				const e = { type: "custom", customType, data, id: `e${entries.length + 1}` };
				entries.push(e);
				if (branch !== entries) branch.push(e);
			},
			on: (event: string, fn: any) => events.set(event, fn),
		};
		const ctx: any = {
			sessionManager: {
				getSessionId: () => sessionId,
				getBranch: () => branch,
			},
		};

		const recordDecision = createDiagnostics(pi, true);
		recordDecision(ctx, { requestReason: "user", to: { provider: "p", id: "m" } }, { provider: "p", id: "m" });
		const decision = entries.find((e) => e.customType === "pi-jev-router.decision")?.data;
		assert.ok(decision?.decisionId);

		events.get("message_end")!(
			{
				message: {
					role: "assistant",
					provider: "p",
					model: "m",
					stopReason: "error",
					thinkingLevel: "high",
					errorMessage: "SECRET_TOKEN 429 rate limit",
					usage: { input: 10, output: 5, cost: { total: 0.02 } },
				},
			},
			ctx,
		);
		const outcome = entries.find((e) => e.customType === "pi-jev-router.outcome")?.data;
		assert.equal(outcome.decisionId, decision.decisionId);
		assert.equal(outcome.failureCategory, "rate-limit");
		assert.equal(outcome.actualThinkingLevel, "high");
		assert.equal(outcome.succeeded, false);
		assert.doesNotMatch(JSON.stringify(entries), /SECRET_TOKEN/);

		// Direct requests record nothing.
		const before = entries.length;
		recordDecision(ctx, { requestReason: "direct" }, { provider: "p", id: "m" });
		assert.equal(entries.length, before);

		// Clearing boundary prevents stale correlation.
		recordDecision(ctx, { requestReason: "user" }, { provider: "p", id: "m" });
		events.get("agent_end")!();
		events.get("message_end")!(
			{ message: { role: "assistant", provider: "p", model: "m", stopReason: "stop" } },
			ctx,
		);
		assert.equal(entries.filter((e) => e.customType === "pi-jev-router.outcome").length, 1);

		// Session switch prevents cross-session attachment.
		recordDecision(ctx, { requestReason: "user" }, { provider: "p", id: "m" });
		sessionId = "s2";
		events.get("message_end")!(
			{ message: { role: "assistant", provider: "p", model: "m", stopReason: "stop" } },
			ctx,
		);
		assert.equal(entries.filter((e) => e.customType === "pi-jev-router.outcome").length, 1);
	});
});

describe("usage: durable classifier ledger and summarization", () => {
	it("consolidates pending and terminal snapshots per callId and supersedes pending adapter", () => {
		const entries: any[] = [];
		const branch: any[] = entries;
		const pi: any = {
			appendEntry: (customType: string, data: any) => {
				entries.push({ type: "custom", customType, data, id: `e${entries.length + 1}` });
			},
		};
		const ctx: any = {
			sessionManager: {
				getSessionId: () => "s1",
				getBranch: () => branch,
				getEntries: () => entries,
			},
		};

		const finish = beginClassificationUsage(pi, ctx, DEFAULT_CONFIG, "typesafe-system-one");
		assert.equal(summarizeClassifierUsage(ctx.sessionManager).pendingCalls, 1);

		finish("stop", { tokens: { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 }, cost: 0.04 }, "openai-decisions");
		// Second finish call is a no-op.
		finish("error");

		const summary = summarizeClassifierUsage(ctx.sessionManager);
		assert.equal(summary.calls, 1);
		assert.equal(summary.pendingCalls, 0);
		assert.equal(summary.missingUsageCalls, 0);
		assert.equal(summary.tokens.totalTokens, 15);
		assert.equal(summary.cost, 0.04);
		assert.deepEqual(summary.apis, ["openai-decisions"]);
		assert.equal(entries.filter((e) => e.customType === USAGE_ENTRY).length, 2);
	});

	it("separates branch scope from session scope", () => {
		const all: any[] = [];
		const branchA: any[] = [];
		const add = (data: any, inA: boolean) => {
			const e = { type: "custom", customType: USAGE_ENTRY, data, id: `e${all.length + 1}` };
			all.push(e);
			if (inA) branchA.push(e);
		};
		add(
			{
				schemaVersion: 1,
				callId: "c1",
				virtual: { provider: "jev", id: "auto" },
				provider: "typesafe",
				model: "jev-latest",
				api: "typesafe-system-one",
				status: "stop",
				usage: { tokens: { input: 5, output: 1, totalTokens: 6 }, cost: "unknown" },
			},
			true,
		);
		add(
			{
				schemaVersion: 1,
				callId: "c2",
				virtual: { provider: "jev", id: "auto" },
				provider: "typesafe",
				model: "jev-latest",
				api: "llama-cpp-classify",
				status: "stop",
				usage: { tokens: { input: 7, output: 2, totalTokens: 9 }, cost: 0.01 },
			},
			false,
		);

		const manager = { getBranch: () => branchA, getEntries: () => all };
		const branchSummary = summarizeClassifierUsage(manager as any, undefined, "branch");
		const sessionSummary = summarizeClassifierUsage(manager as any, undefined, "session");

		assert.equal(branchSummary.calls, 1);
		assert.equal(branchSummary.tokens.totalTokens, 6);
		assert.deepEqual(branchSummary.apis, ["typesafe-system-one"]);

		assert.equal(sessionSummary.calls, 2);
		assert.equal(sessionSummary.tokens.totalTokens, 15);
		assert.equal(sessionSummary.knownCost, 0.01);
		assert.equal(sessionSummary.cost, "unknown");
		assert.deepEqual(sessionSummary.apis, ["llama-cpp-classify", "typesafe-system-one"]);
	});
});
