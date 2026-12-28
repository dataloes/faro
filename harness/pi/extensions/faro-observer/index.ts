/**
 * faro-observer — passive FARO evidence extension for Pi (tested against pi-coding-agent 1.10.0).
 *
 * Design rules (each one is checked by the baseline comparison, `faro-pi bench`):
 *   1. PASSIVE. Every handler returns `undefined`. No tool, command, flag, provider, UI element or message
 *      is registered. No hook that exists to transform (context, context_with_system, input,
 *      before_agent_start, tool_call, tool_result, message_end, turn_end, agent_before_settle) is used.
 *      The only two non-notification hooks used are `before_provider_request` (returns undefined = payload
 *      unchanged) and `before_provider_headers` (read-only; never assigns into event.headers).
 *   2. INERT WITHOUT A SINK. With neither FARO_OBS_FD nor FARO_OBS_LOG set, nothing is registered at all.
 *   3. NO SECRETS. Header values are never emitted unless the header name is on a telemetry allowlist;
 *      credentials are reduced to a coarse class label. Payload content is emitted only when
 *      FARO_OBS_CONTENT=full, otherwise as sha256 + byte length.
 *   4. NEVER THROW INTO PI. All handler bodies are wrapped; failures are counted and reported on shutdown.
 *   5. NO CLAIMS. The observer reports what Pi exposed. It does not derive billing, and it reports a value
 *      as absent rather than as zero when Pi did not expose it.
 *
 * Sink: one JSON object per line.
 *   FARO_OBS_FD=<n>   write to an inherited pipe owned by the controller (preferred: the participant process
 *                     cannot rewrite what the controller has already received and chained).
 *   FARO_OBS_LOG=path append to a file (standalone use; the file is participant-writable, so weaker evidence).
 * Other knobs: FARO_OBS_CONTENT=hash|full (default hash), FARO_OBS_STREAM=summary|full (default summary),
 *              FARO_RUN_ID (echoed in the first record).
 */
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeSync } from "node:fs";
import { performance } from "node:perf_hooks";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const OBSERVER_VERSION = "0.1.0";

/** Response/request header names whose VALUES are telemetry and safe to record. Everything else: name only. */
const HEADER_VALUE_ALLOW: RegExp[] = [
	/^retry-after(-ms)?$/,
	/^x-should-retry$/,
	/^content-type$/,
	/^x-ratelimit-/,
	/^anthropic-ratelimit-/,
	/^anthropic-version$/,
	/^anthropic-beta$/,
	/^openai-processing-ms$/,
	/^openai-version$/,
	/^openai-beta$/,
	/^x-codex-/,
	/^x-request-id$/,
	/^request-id$/,
	/^cf-ray$/,
	/^server$/,
	/^date$/,
	/^user-agent$/,
	/^x-app$/,
	/^originator$/,
	/^service-tier$/,
	/^x-envoy-upstream-service-time$/,
	/^x-zero-data-retention$/,
	/^x-metering-/,
];
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "api-key", "proxy-authorization", "x-goog-api-key"]);

function sha256(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

/** Coarse, non-reversible label for a credential value. Never returns any part of the secret beyond a public scheme prefix. */
export function credentialClass(raw: unknown): { scheme: string; cls: string; len: number } {
	const v = typeof raw === "string" ? raw : "";
	let scheme = "raw";
	let tok = v;
	const m = /^(Bearer|Basic|Token)\s+(.*)$/i.exec(v);
	if (m) {
		scheme = m[1].toLowerCase();
		tok = m[2];
	}
	let cls = "other";
	if (tok.length === 0) cls = "empty";
	else if (/^sk-ant-oat/.test(tok)) cls = "anthropic-oauth-access-token";
	else if (/^sk-ant-api/.test(tok)) cls = "anthropic-api-key";
	else if (/^sk-ant-/.test(tok)) cls = "anthropic-other";
	else if (/^sk-or-/.test(tok)) cls = "openrouter-api-key";
	else if (/^sk-(proj|svcacct|admin)-/.test(tok)) cls = "openai-api-key";
	else if (/^xai-/.test(tok)) cls = "xai-api-key";
	else if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(tok)) cls = "jwt";
	else if (/^sk-/.test(tok)) cls = "sk-prefixed-key";
	else if (/^mock-/.test(tok)) cls = "mock-placeholder";
	return { scheme, cls, len: tok.length };
}

function describeHeaders(headers: Record<string, unknown> | undefined) {
	const names: string[] = [];
	const values: Record<string, string> = {};
	const credentials: Record<string, { scheme: string; cls: string; len: number }> = {};
	for (const [k, v] of Object.entries(headers ?? {})) {
		if (v === null || v === undefined) continue;
		const name = k.toLowerCase();
		names.push(name);
		if (CREDENTIAL_HEADERS.has(name)) credentials[name] = credentialClass(v);
		else if (HEADER_VALUE_ALLOW.some((re) => re.test(name))) values[name] = String(v).slice(0, 400);
	}
	names.sort();
	return { names, values, credentials };
}

function jsonBytes(value: unknown): { text: string; sha256: string; bytes: number } | undefined {
	try {
		const text = JSON.stringify(value);
		if (text === undefined) return undefined;
		return { text, sha256: sha256(text), bytes: Buffer.byteLength(text) };
	} catch {
		return undefined;
	}
}

/** API-agnostic facts read from a provider request payload. Reads only; never mutates. */
function summarizePayload(payload: any) {
	const p = payload && typeof payload === "object" ? payload : {};
	const tools: any[] = Array.isArray(p.tools) ? p.tools : [];
	const toolNames = tools.map((t) => t?.function?.name ?? t?.name ?? t?.type ?? "?");
	const msgs: any[] | undefined = Array.isArray(p.messages) ? p.messages : Array.isArray(p.input) ? p.input : undefined;
	let system: unknown = p.system ?? p.instructions;
	if (system === undefined && msgs) {
		const lead = msgs.filter((m) => m && (m.role === "system" || m.role === "developer"));
		if (lead.length) system = lead.map((m) => m.content);
	}
	const sys = system === undefined ? undefined : jsonBytes(system);
	const toolsJ = tools.length ? jsonBytes(tools) : undefined;
	return {
		model: typeof p.model === "string" ? p.model : null,
		stream: typeof p.stream === "boolean" ? p.stream : null,
		effort_fields: {
			reasoning_effort: p.reasoning_effort ?? null,
			"reasoning.effort": p.reasoning?.effort ?? null,
			"output_config.effort": p.output_config?.effort ?? null,
			"thinking.type": p.thinking?.type ?? null,
			"thinking.budget_tokens": p.thinking?.budget_tokens ?? null,
			enable_thinking: p.enable_thinking ?? null,
		},
		max_tokens_field:
			p.max_completion_tokens !== undefined
				? { name: "max_completion_tokens", value: p.max_completion_tokens }
				: p.max_output_tokens !== undefined
					? { name: "max_output_tokens", value: p.max_output_tokens }
					: p.max_tokens !== undefined
						? { name: "max_tokens", value: p.max_tokens }
						: null,
		temperature: p.temperature ?? null,
		service_tier: p.service_tier ?? null,
		store: p.store ?? null,
		fallbacks_present: p.fallbacks !== undefined || p.fallback_models !== undefined,
		tool_names: toolNames,
		tools_sha256: toolsJ?.sha256 ?? null,
		message_count: msgs ? msgs.length : null,
		system_sha256: sys?.sha256 ?? null,
		system_bytes: sys?.bytes ?? null,
		top_level_keys: Object.keys(p).sort(),
	};
}

export default function faroObserver(pi: ExtensionAPI) {
	const fdRaw = process.env.FARO_OBS_FD;
	const logPath = process.env.FARO_OBS_LOG;
	if (!fdRaw && !logPath) return; // rule 2: inert without a sink

	const fd = fdRaw ? Number.parseInt(fdRaw, 10) : undefined;
	const contentFull = process.env.FARO_OBS_CONTENT === "full";
	const streamFull = process.env.FARO_OBS_STREAM === "full";
	const runId = process.env.FARO_RUN_ID ?? null;
	// Do not let the observer's own configuration leak into what the agent can see: tool subprocesses inherit
	// Pi's environment, and an agent that can read FARO_* knows it is being observed. (HOME, PATH etc. are untouched.)
	for (const k of Object.keys(process.env)) if (k.startsWith("FARO_")) delete process.env[k];

	let n = 0;
	let handlerErrors = 0;
	let sinkErrors = 0;
	let sinkDead = false;

	function emit(kind: string, fields: Record<string, unknown> = {}) {
		if (sinkDead) return;
		const line = `${JSON.stringify({ k: kind, n: n++, mono_ms: Math.round(performance.now() * 1000) / 1000, wall_ms: Date.now(), ...fields })}\n`;
		try {
			if (fd !== undefined && Number.isInteger(fd)) {
				const buf = Buffer.from(line);
				let off = 0;
				let spins = 0;
				while (off < buf.length) {
					try {
						off += writeSync(fd, buf, off, buf.length - off);
					} catch (e: any) {
						if (e?.code === "EAGAIN" && spins++ < 20000) continue;
						throw e;
					}
				}
			} else if (logPath) {
				appendFileSync(logPath, line);
			}
		} catch {
			sinkErrors++;
			if (sinkErrors > 3) sinkDead = true; // controller went away: stop trying, never disturb Pi
		}
	}

	function safe<E, C>(name: string, fn: (event: E, ctx: C) => void) {
		return (event: E, ctx: C): undefined => {
			try {
				fn(event, ctx);
			} catch (e: any) {
				handlerErrors++;
				emit("obs.handler_error", { handler: name, error: String(e?.message ?? e).slice(0, 300) });
			}
			return undefined; // rule 1
		};
	}

	const content = (value: unknown) => {
		const j = jsonBytes(value);
		if (!j) return { sha256: null, bytes: null };
		return contentFull ? { sha256: j.sha256, bytes: j.bytes, value } : { sha256: j.sha256, bytes: j.bytes };
	};

	/**
	 * Which KIND of credential Pi resolved for the selected model, by Pi's own account (never the credential).
	 * The header hook does not see the Authorization header (the client library adds it later), so without a wire
	 * tap this is the only in-process signal that a subscription route did not fall back to an API key.
	 */
	function authKind(ctx: any): { is_using_oauth: boolean | null; has_configured_auth: boolean | null } {
		const out = { is_using_oauth: null as boolean | null, has_configured_auth: null as boolean | null };
		try {
			if (ctx.model && ctx.modelRegistry) {
				out.is_using_oauth = ctx.modelRegistry.isUsingOAuth(ctx.model) === true;
				out.has_configured_auth = ctx.modelRegistry.hasConfiguredAuth(ctx.model) === true;
			}
		} catch {
			/* not exposed in this Pi version: stays null = unavailable */
		}
		return out;
	}

	// ---- per-request stream aggregation (summary mode keeps handlers O(1) and allocation-light)
	let reqSeq = 0;
	let agg: any;
	const newAgg = () => ({
		request_n: reqSeq,
		events: 0,
		t_first: null as number | null,
		t_last: null as number | null,
		models_seen: [] as string[],
		response_ids: [] as string[],
		finish_reasons: [] as string[],
		usage_events: 0,
		last_usage: null as unknown,
		service_tiers: [] as string[],
		timings: null as unknown,
		event_types: {} as Record<string, number>,
	});
	const pushUniq = (arr: string[], v: unknown) => {
		if (typeof v === "string" && v && !arr.includes(v) && arr.length < 8) arr.push(v);
	};
	function flushAgg(reason: string) {
		if (!agg) return;
		emit("obs.provider_stream_summary", { reason, ...agg });
		agg = undefined;
	}

	// ---------------------------------------------------------------- session / configuration facts
	pi.on(
		"session_start",
		safe("session_start", (event: any, ctx: any) => {
			let self: { path: string | null; sha256: string | null } = { path: null, sha256: null };
			try {
				const p = new URL(import.meta.url).pathname;
				self = { path: p, sha256: sha256(readFileSync(p)) };
			} catch {
				/* jiti may not expose a file URL; the controller hashes the file independently */
			}
			let tools: unknown = null;
			let active: unknown = null;
			let commands: unknown = null;
			try {
				active = pi.getActiveTools();
				tools = pi.getAllTools().map((t: any) => ({
					name: t.name,
					source: t.sourceInfo?.source ?? t.sourceInfo?.scope ?? null,
					path: t.sourceInfo?.path ?? null,
					definition_sha256: jsonBytes({ d: t.description, p: t.parameters })?.sha256 ?? null,
				}));
				commands = pi.getCommands().map((c: any) => ({ name: c.name, source: c.source, path: c.sourceInfo?.path ?? null }));
			} catch (e: any) {
				emit("obs.note", { note: "tool/command enumeration unavailable", error: String(e?.message ?? e).slice(0, 200) });
			}
			const model = ctx.model;
			const sysPrompt = (() => {
				try {
					return ctx.getSystemPrompt();
				} catch {
					return undefined;
				}
			})();
			emit("obs.session_start", {
				observer_version: OBSERVER_VERSION,
				observer_self: self,
				run_id: runId,
				reason: event.reason,
				pid: process.pid,
				ppid: process.ppid,
				node: process.version,
				platform: `${process.platform}/${process.arch}`,
				// Flag names only: values (prompt text, --api-key, paths) are not repeated here. The controller's
				// launch.json holds the full command line; this hash lets the two be matched.
				argv_flags: process.argv.slice(2).filter((a) => /^--?[a-z][a-z-]*$/.test(a)),
				argv_sha256: sha256(JSON.stringify(process.argv.slice(2))),
				mode: ctx.mode,
				cwd: ctx.cwd,
				session_id: ctx.sessionManager?.getSessionId?.() ?? null,
				session_file: ctx.sessionManager?.getSessionFile?.() ?? null,
				model: model
					? {
							provider: model.provider,
							id: model.id,
							api: model.api,
							name: model.name ?? null,
							base_url: model.baseUrl ?? null,
							reasoning: model.reasoning ?? null,
							context_window: model.contextWindow ?? null,
							max_tokens: model.maxTokens ?? null,
							cost_table: model.cost ?? null,
							thinking_level_map: model.thinkingLevelMap ?? null,
							compat_keys: model.compat ? Object.keys(model.compat).sort() : [],
						}
					: null,
				thinking_level_effective: ctx.thinkingLevel ?? null,
				pi_auth: authKind(ctx),
				active_tools: active,
				all_tools: tools,
				commands,
				system_prompt: sysPrompt === undefined ? null : contentFull ? { sha256: sha256(sysPrompt), bytes: Buffer.byteLength(sysPrompt), value: sysPrompt } : { sha256: sha256(sysPrompt), bytes: Buffer.byteLength(sysPrompt) },
				content_mode: contentFull ? "full" : "hash",
				stream_mode: streamFull ? "full" : "summary",
			});
		}),
	);

	pi.on(
		"session_shutdown",
		safe("session_shutdown", (event: any) => {
			flushAgg("session_shutdown");
			emit("obs.session_shutdown", { reason: event.reason, handler_errors: handlerErrors, sink_errors: sinkErrors, records: n + 1 });
		}),
	);

	pi.on(
		"model_select",
		safe("model_select", (event: any) => {
			emit("obs.model_select", {
				source: event.source,
				model: { provider: event.model?.provider, id: event.model?.id, api: event.model?.api },
				previous: event.previousModel ? { provider: event.previousModel.provider, id: event.previousModel.id } : null,
			});
		}),
	);
	pi.on(
		"thinking_level_select",
		safe("thinking_level_select", (event: any) => {
			emit("obs.thinking_level_select", { level: event.level, previous: event.previousLevel ?? null });
		}),
	);

	// ---------------------------------------------------------------- agent / turn lifecycle
	pi.on(
		"agent_start",
		safe("agent_start", (_e: any, ctx: any) => {
			emit("obs.agent_start", { thinking_level_effective: ctx.thinkingLevel ?? null, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null });
		}),
	);
	pi.on(
		"agent_end",
		safe("agent_end", (event: any) => {
			flushAgg("agent_end");
			const msgs: any[] = Array.isArray(event.messages) ? event.messages : [];
			emit("obs.agent_end", {
				will_retry: event.willRetry ?? null,
				assistant_messages: msgs
					.filter((m) => m?.role === "assistant")
					.map((m) => ({
						provider: m.provider ?? null,
						api: m.api ?? null,
						model: m.model ?? null,
						response_model: m.responseModel ?? null,
						response_id: m.responseId ?? null,
						stop_reason: m.stopReason ?? null,
						error_message: typeof m.errorMessage === "string" ? m.errorMessage.slice(0, 500) : null,
						thinking_level: m.thinkingLevel ?? null,
						provider_thinking_level: m.providerThinkingLevel ?? null,
						duration_ms: m.durationMs ?? null,
						usage: m.usage ?? null,
						content_blocks: Array.isArray(m.content) ? m.content.map((b: any) => b?.type ?? "?") : null,
						content: content(m.content),
					})),
				message_roles: msgs.map((m) => m?.role ?? "?"),
			});
		}),
	);
	pi.on(
		"agent_settled",
		safe("agent_settled", (event: any) => {
			emit("obs.agent_settled", { aborted: event.aborted ?? null });
		}),
	);
	pi.on(
		"turn_start",
		safe("turn_start", (event: any) => {
			emit("obs.turn_start", { turn_index: event.turnIndex ?? null });
		}),
	);

	// ---------------------------------------------------------------- provider boundary
	pi.on(
		"before_provider_headers",
		safe("before_provider_headers", (event: any) => {
			emit("obs.provider_headers", { request_n: reqSeq + 1, headers: describeHeaders(event.headers) });
		}),
	);
	pi.on(
		"before_provider_request",
		safe("before_provider_request", (event: any, ctx: any) => {
			flushAgg("next_request");
			reqSeq++;
			agg = newAgg();
			const j = jsonBytes(event.payload);
			emit("obs.provider_request", {
				request_n: reqSeq,
				selected_model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id, api: ctx.model.api, base_url: ctx.model.baseUrl ?? null } : null,
				thinking_level_effective: ctx.thinkingLevel ?? null,
				pi_auth: authKind(ctx),
				payload_sha256: j?.sha256 ?? null,
				payload_bytes: j?.bytes ?? null,
				summary: summarizePayload(event.payload),
				...(contentFull ? { payload: event.payload } : {}),
			});
		}),
	);
	pi.on(
		"after_provider_response",
		safe("after_provider_response", (event: any) => {
			emit("obs.provider_response", { request_n: reqSeq, status: event.status, headers: describeHeaders(event.headers) });
		}),
	);
	pi.on(
		"provider_stream_event",
		safe("provider_stream_event", (event: any) => {
			const d: any = event.data;
			if (!agg) agg = newAgg();
			const now = Math.round(performance.now() * 1000) / 1000;
			agg.events++;
			if (agg.t_first === null) agg.t_first = now;
			agg.t_last = now;
			if (d && typeof d === "object") {
				const type = typeof d.type === "string" ? d.type : typeof d.object === "string" ? d.object : "untyped";
				agg.event_types[type] = (agg.event_types[type] ?? 0) + 1;
				pushUniq(agg.models_seen, d.model ?? d.message?.model ?? d.response?.model);
				pushUniq(agg.response_ids, d.id ?? d.message?.id ?? d.response?.id);
				pushUniq(agg.service_tiers, d.service_tier ?? d.response?.service_tier);
				const usage = d.usage ?? d.message?.usage ?? d.response?.usage;
				if (usage && typeof usage === "object") {
					agg.usage_events++;
					// Anthropic splits usage over message_start (input side) and message_delta (output side): merge, do not replace.
					agg.last_usage = { ...(agg.last_usage as object | null), ...usage };
				}
				if (Array.isArray(d.choices)) for (const c of d.choices) pushUniq(agg.finish_reasons, c?.finish_reason);
				pushUniq(agg.finish_reasons, d.delta?.stop_reason ?? d.response?.status);
				if (d.timings && typeof d.timings === "object") agg.timings = d.timings; // llama.cpp measured speed
			}
			if (streamFull) emit("obs.provider_stream_event", { request_n: reqSeq, provider: event.provider, api: event.api, model: event.model, data: content(d) });
		}),
	);

	// ---------------------------------------------------------------- tools
	pi.on(
		"tool_execution_start",
		safe("tool_execution_start", (event: any) => {
			emit("obs.tool_start", { tool_call_id: event.toolCallId, tool: event.toolName, parent_tool_call_id: event.parentToolCallId ?? null, args: content(event.args) });
		}),
	);
	pi.on(
		"tool_execution_end",
		safe("tool_execution_end", (event: any) => {
			emit("obs.tool_end", {
				tool_call_id: event.toolCallId,
				tool: event.toolName,
				is_error: event.isError ?? null,
				duration_ms: event.durationMs ?? null,
				result: content(event.result?.content ?? event.result),
			});
		}),
	);

	// ---------------------------------------------------------------- compaction (changes what the model sees; must be visible)
	pi.on(
		"session_compact",
		safe("session_compact", (event: any) => {
			emit("obs.session_compact", { reason: event.reason ?? null, from_extension: event.fromExtension ?? null, will_retry: event.willRetry ?? null });
		}),
	);
	pi.on(
		"session_compact_failed",
		safe("session_compact_failed", (event: any) => {
			emit("obs.session_compact_failed", { reason: event.reason ?? null, aborted: event.aborted ?? null, error: typeof event.errorMessage === "string" ? event.errorMessage.slice(0, 300) : null });
		}),
	);
}
