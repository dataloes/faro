// Pure parsers for Codex's own records. They keep counts, ids, numbers and hashes; message and command text is never
// copied out of the raw files (the raw files themselves are preserved in the bundle). An absent number stays null.
import { createHash } from "node:crypto";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** The five counters `codex exec --json` reports per turn. */
export const usage5 = (u) => (u && typeof u === "object" ? { input: n(u.input_tokens), cached_input: n(u.cached_input_tokens), cache_write_input: n(u.cache_write_input_tokens), output: n(u.output_tokens), reasoning_output: n(u.reasoning_output_tokens) } : null);
/** Rollout counters add total_tokens. */
export const usage6 = (u) => (u && typeof u === "object" ? { ...usage5(u), total: n(u.total_tokens) } : null);

const TOOL_TYPES = new Set(["command_execution", "file_change", "mcp_tool_call", "collab_tool_call", "web_search"]);
export const THREAD_ID = /^[A-Za-z0-9-]{8,64}$/;
const NOTICE = /^\s*reconnecting|\bretrying\b/i;

function lines(text) {
	const parts = text.split("\n");
	const partial = parts[parts.length - 1] !== ""; // an unfinished last line is reported, never parsed
	parts.pop();
	return { parts: parts.filter((l) => l.length), partial };
}

/** The JSONL on stdout of `codex exec --json`. */
export function parseExec(text) {
	const { parts, partial } = lines(text);
	const o = { lines: 0, bad: 0, partial, by_type: {}, thread_id: null, turn_started: 0, turn_completed: 0, turn_failed: [], turn_usage: [], errors: [], reconnect_notices: 0, items: [], final_message: null, agent_messages: 0, reasoning_items: 0 };
	const items = new Map();
	for (const l of parts) {
		let e;
		try {
			e = JSON.parse(l);
		} catch {
			o.bad++;
			continue;
		}
		o.lines++;
		const t = typeof e?.type === "string" ? e.type : "(no type)";
		o.by_type[t] = (o.by_type[t] ?? 0) + 1;
		if (t === "thread.started" && o.thread_id === null && typeof e.thread_id === "string") o.thread_id = e.thread_id;
		else if (t === "turn.started") o.turn_started++;
		else if (t === "turn.completed") {
			o.turn_completed++;
			o.turn_usage.push(usage5(e.usage));
		} else if (t === "turn.failed") o.turn_failed.push(String(e.error?.message ?? "").slice(0, 300));
		else if (t === "error") {
			const m = String(e.message ?? "").slice(0, 300);
			if (NOTICE.test(m)) o.reconnect_notices++;
			else o.errors.push({ source: "stream", message: m });
		} else if (t.startsWith("item.") && e.item && typeof e.item === "object") {
			const it = e.item;
			const cur = items.get(it.id) ?? { id: it.id, type: it.type, status: null, exit_code: null, completed: false };
			cur.type = it.type ?? cur.type;
			cur.status = it.status ?? cur.status;
			if (it.exit_code !== undefined) cur.exit_code = it.exit_code;
			if (it.type === "collab_tool_call") {
				cur.tool = it.tool ?? cur.tool ?? null;
				const ids = (Array.isArray(it.receiver_thread_ids) ? it.receiver_thread_ids : Array.isArray(it.receiverThreadIds) ? it.receiverThreadIds : []).filter((x) => typeof x === "string" && THREAD_ID.test(x));
				cur.receivers = [...new Set([...(cur.receivers ?? []), ...ids])];
			}
			if (t === "item.completed") cur.completed = true;
			if (typeof it.command === "string") Object.assign(cur, { command_sha256: sha(it.command), command_bytes: Buffer.byteLength(it.command) });
			items.set(it.id, cur);
			if (t === "item.completed" && it.type === "agent_message") {
				o.agent_messages++;
				const text2 = String(it.text ?? "");
				o.final_message = { sha256: sha(text2), bytes: Buffer.byteLength(text2) };
			} else if (t === "item.completed" && it.type === "reasoning") o.reasoning_items++;
			else if (t === "item.completed" && it.type === "error") {
				const m = String(it.message ?? "").slice(0, 300);
				if (NOTICE.test(m)) o.reconnect_notices++;
				else o.errors.push({ source: "item", message: m });
			}
		}
	}
	o.items = [...items.values()];
	// sub-agents run as their own threads with their own rollouts: the ids come from the parent's collab items
	const collab = o.items.filter((i) => i.type === "collab_tool_call");
	o.collab = { items: collab.length, receivers: [...new Set(collab.flatMap((i) => i.receivers ?? []))], unknown_receiver_items: collab.filter((i) => !(i.receivers ?? []).length && i.completed && i.status === "completed").length };
	o.tool_items = o.items.filter((i) => TOOL_TYPES.has(i.type));
	return o;
}

/** A rollout file. `promptSha` (optional) lets the parser say whether the declared prompt is among the user messages, without keeping any text. */
export function parseRollout(text, { promptSha = null } = {}) {
	const { parts, partial } = lines(text);
	const o = { lines: 0, bad: 0, partial, session: null, turn_contexts: [], thread_settings: [], config_efforts: [], requests: [], token_counts: [], turns: [], aborted: [], task_started: 0, item_durations: new Map(), tool_calls: {}, event_error_types: {}, error_kinds: [], prompt_found: promptSha === null ? null : false };
	for (const l of parts) {
		let e;
		try {
			e = JSON.parse(l);
		} catch {
			o.bad++;
			continue;
		}
		o.lines++;
		const p = e?.payload ?? {};
		switch (e?.type) {
			case "session_meta":
				o.session = { id: p.id ?? p.session_id ?? null, cli_version: p.cli_version ?? null, model_provider: p.model_provider ?? null, originator: p.originator ?? null, source: p.source ?? null };
				break;
			case "turn_context":
				o.turn_contexts.push({ turn_id: p.turn_id ?? null, model: p.model ?? null, effort: p.effort ?? null });
				break;
			case "token_usage_record":
				o.requests.push({ response_id: p.response_id ?? null, turn_id: p.turn_id ?? null, model: p.model ?? null, usage: usage6(p.usage), turn_usage: usage6(p.turn_token_usage), thread_usage: usage6(p.thread_token_usage) });
				break;
			case "response_item":
				if (typeof p.type === "string" && /_call$/.test(p.type)) {
					const k = p.name ?? p.type;
					o.tool_calls[k] = (o.tool_calls[k] ?? 0) + 1;
				} else if (p.type === "configuration_update" && p.reasoning?.effort) o.config_efforts.push(p.reasoning.effort);
				else if (p.type === "message" && p.role === "user" && promptSha && (p.content ?? []).some((c) => typeof c?.text === "string" && sha(c.text) === promptSha)) o.prompt_found = true;
				break;
			case "event_msg":
				switch (p.type) {
					case "task_started":
						o.task_started++;
						break;
					case "task_complete":
						o.turns.push({ turn_id: p.turn_id ?? null, duration_ms: n(p.duration_ms), time_to_first_token_ms: n(p.time_to_first_token_ms) });
						if (p.error) o.error_kinds.push(errorKind(p.error.codex_error_info));
						break;
					case "error":
						o.error_kinds.push(errorKind(p.codex_error_info));
						o.event_error_types.error = (o.event_error_types.error ?? 0) + 1;
						break;
					case "turn_aborted":
						o.aborted.push({ turn_id: p.turn_id ?? null, reason: String(p.reason ?? "").slice(0, 40), duration_ms: n(p.duration_ms) });
						break;
					case "thread_settings_applied":
						o.thread_settings.push({ model: p.thread_settings?.model ?? null, reasoning_effort: p.thread_settings?.reasoning_effort ?? null, service_tier: p.thread_settings?.service_tier ?? null, model_provider_id: p.thread_settings?.model_provider_id ?? null });
						break;
					case "token_count": {
						const r = p.rate_limits ?? {};
						o.token_counts.push({ total: usage6(p.info?.total_token_usage), last: usage6(p.info?.last_token_usage), last_includes_reasoning: typeof p.info?.last_usage_includes_reasoning === "boolean" ? p.info.last_usage_includes_reasoning : null, plan_type: typeof r.plan_type === "string" ? r.plan_type.slice(0, 40) : null, has_credits: typeof r.credits?.has_credits === "boolean" ? r.credits.has_credits : null, primary: meter(r.primary), secondary: meter(r.secondary) });
						break;
					}
					case "item_completed": {
						const it = p.item ?? {};
						const d = n(p.completed_at_ms) !== null && n(p.started_at_ms) !== null ? p.completed_at_ms - p.started_at_ms : it.duration && typeof it.duration === "object" ? Math.round((it.duration.secs ?? 0) * 1000 + (it.duration.nanos ?? 0) / 1e6) : null;
						if (it.id !== undefined && d !== null) o.item_durations.set(it.id, d);
						break;
					}
					case "user_message":
						if (promptSha && typeof p.message === "string" && sha(p.message) === promptSha) o.prompt_found = true;
						break;
					default:
						if (/error|failed/i.test(String(p.type))) o.event_error_types[p.type] = (o.event_error_types[p.type] ?? 0) + 1;
				}
		}
	}
	return o;
}
const meter = (m) => (m && n(m.used_percent) !== null ? { used_percent: m.used_percent, window_minutes: n(m.window_minutes) } : null);

/** Codex's structured error kind (rollout `codex_error_info`: a snake_case string, or an object with one key), or "unstructured". */
function errorKind(info) {
	const k = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : null;
	return typeof k === "string" && /^[A-Za-z_]{1,60}$/.test(k) ? k.replace(/([A-Z])/g, "_$1").toLowerCase() : "unstructured";
}
