// Readers for the three native planes of an official Claude Code run: the stream-json output, the session transcript
// and the hook log. Pure functions of file bytes. Nothing here infers hidden reasoning, billing or a price.
import { createHash } from "node:crypto";

export const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** JSONL text -> {lines:[{n, obj|null}], tail}. tail is an unfinished last line (no newline), kept as text; null if the file ends cleanly. */
export function parseJsonl(text) {
	const parts = text.split("\n");
	const tail = parts[parts.length - 1] === "" ? null : parts[parts.length - 1];
	const lines = [];
	parts.slice(0, -1).forEach((l, n) => {
		let obj = null;
		try {
			obj = l ? JSON.parse(l) : null;
		} catch {}
		lines.push({ n, obj });
	});
	return { lines, tail };
}

/** Token classes of one Anthropic usage object. input_tokens EXCLUDES cache reads and writes; output_tokens INCLUDES thinking tokens. */
export function usageClasses(u) {
	const none = { input_uncached: null, cache_read: null, cache_write: null, output_including_reasoning: null };
	if (!u || typeof u !== "object") return none;
	return { input_uncached: num(u.input_tokens), cache_read: num(u.cache_read_input_tokens), cache_write: num(u.cache_creation_input_tokens), output_including_reasoning: num(u.output_tokens) };
}
export const CLASSES = Object.keys(usageClasses(null));

/**
 * One API response is logged once per content block, all with the same message.id and the same usage object except that the
 * output counter grows while the response streams. De-duplicate by message.id and keep, per class, the largest value seen.
 * `duplicate_events` counts the repeats that were folded in; `variants` counts ids whose copies disagreed.
 */
export function dedupeUsage(entries) {
	const by = new Map();
	for (const e of entries) {
		if (!e.id) continue;
		const cur = by.get(e.id) ?? { id: e.id, events: 0, classes: usageClasses(null), raw: null, seen: new Set() };
		cur.events++;
		cur.seen.add(JSON.stringify(usageClasses(e.usage)));
		const c = usageClasses(e.usage);
		for (const k of CLASSES) if (c[k] !== null) cur.classes[k] = Math.max(cur.classes[k] ?? 0, c[k]);
		by.set(e.id, cur);
	}
	const list = [...by.values()];
	const total = Object.fromEntries(CLASSES.map((k) => [k, list.some((x) => x.classes[k] !== null) ? list.reduce((s, x) => s + (x.classes[k] ?? 0), 0) : null]));
	return { list, total, duplicate_events: list.reduce((s, x) => s + x.events - 1, 0), variants: list.filter((x) => x.seen.size > 1).length };
}

const blocks = (m) => (Array.isArray(m?.content) ? m.content : []);
const RATE_KEYS = ["status", "rateLimitType", "resetsAt", "isUsingOverage", "overageStatus", "overageDisabledReason", "utilization"];

/** stream-json lines -> facts. `n` of each request is the line index, joined with the receipt chain for timing. */
export function streamFacts(lines) {
	const f = { counts: {}, init: null, result: null, requests: new Map(), toolCalls: new Map(), toolResults: new Map(), retries: [], rateLimit: [], sessionIds: new Set(), unparsed: 0, synthetic: 0 };
	for (const { n, obj: o } of lines) {
		if (!o || typeof o !== "object") {
			f.unparsed++;
			continue;
		}
		const key = o.subtype ? `${o.type}/${o.subtype}` : String(o.type);
		f.counts[key] = (f.counts[key] ?? 0) + 1;
		if (typeof o.session_id === "string") f.sessionIds.add(o.session_id);
		if (o.type === "system" && o.subtype === "init" && !f.init) f.init = o;
		else if (o.type === "system" && o.subtype === "api_retry") f.retries.push({ n, attempt: o.attempt ?? null, max_retries: o.max_retries ?? null, error_status: o.error_status ?? null, error: o.error ?? null, retry_delay_ms: o.retry_delay_ms ?? null });
		else if (o.type === "rate_limit_event") f.rateLimit.push({ n, ...Object.fromEntries(RATE_KEYS.filter((k) => o.rate_limit_info?.[k] !== undefined).map((k) => [k, o.rate_limit_info[k]])) });
		else if (o.type === "result") f.result = o;
		else if (o.type === "assistant") {
			const m = o.message ?? {};
			if (m.model === "<synthetic>" || o.error) f.synthetic++;
			const r = f.requests.get(m.id) ?? { id: m.id, model: m.model ?? null, first_n: n, last_n: n, entries: [], stop_reason: null, tool_uses: 0, sidechain: o.parent_tool_use_id != null };
			r.last_n = n;
			r.entries.push({ id: m.id, usage: m.usage });
			if (m.stop_reason) r.stop_reason = m.stop_reason;
			for (const b of blocks(m)) if (b?.type === "tool_use" && b.id && !f.toolCalls.has(b.id)) {
				f.toolCalls.set(b.id, { name: b.name ?? null, n });
				r.tool_uses++;
			}
			if (m.id) f.requests.set(m.id, r);
		} else if (o.type === "user") {
			for (const b of blocks(o.message)) if (b?.type === "tool_result" && b.tool_use_id) f.toolResults.set(b.tool_use_id, { is_error: b.is_error === true });
		}
	}
	f.usage = dedupeUsage([...f.requests.values()].flatMap((r) => r.entries));
	return f;
}

/** transcript JSONL -> facts (per message id usage, tool ids, first user prompt). Its entry format is internal to Claude Code and version-specific. */
export function transcriptFacts(lines) {
	const f = { entries: 0, requests: new Map(), toolCalls: new Map(), toolResults: new Map(), sessionIds: new Set(), firstUserText: null, userPrompts: 0, unparsed: 0, requestIds: new Set() };
	for (const { obj: o } of lines) {
		if (!o || typeof o !== "object") {
			f.unparsed++;
			continue;
		}
		f.entries++;
		if (typeof o.sessionId === "string") f.sessionIds.add(o.sessionId);
		const m = o.message;
		if (o.type === "assistant" && m?.id) {
			const r = f.requests.get(m.id) ?? { id: m.id, entries: [], model: m.model ?? null };
			r.entries.push({ id: m.id, usage: m.usage });
			f.requests.set(m.id, r);
			if (o.requestId) f.requestIds.add(o.requestId);
			for (const b of blocks(m)) if (b?.type === "tool_use" && b.id) f.toolCalls.set(b.id, { name: b.name ?? null });
		} else if (o.type === "user" && m) {
			const results = blocks(m).filter((b) => b?.type === "tool_result" && b.tool_use_id);
			for (const b of results) f.toolResults.set(b.tool_use_id, { is_error: b.is_error === true });
			if (!results.length && !o.isMeta) {
				f.userPrompts++;
				if (f.firstUserText === null) f.firstUserText = typeof m.content === "string" ? m.content : blocks(m).filter((b) => b?.type === "text").map((b) => b.text).join("");
			}
		}
	}
	f.usage = dedupeUsage([...f.requests.values()].flatMap((r) => r.entries));
	return f;
}

/** hook log lines ({t_unix_ms, payload}) -> facts. Hooks are notifications only: this log never carries a decision. */
export function hookFacts(lines) {
	const f = { records: 0, events: {}, tools: { pre: {}, post: {}, failed: {} }, effort: [], models: [], permissionModes: [], sessionIds: new Set(), transcriptPath: null, unparsed: 0 };
	const add = (a, v) => v !== undefined && v !== null && !a.includes(v) && a.push(v);
	for (const { obj: o } of lines) {
		const p = o?.payload;
		if (!p || typeof p !== "object") {
			f.unparsed++;
			continue;
		}
		f.records++;
		const ev = p.hook_event_name ?? "unknown";
		f.events[ev] = (f.events[ev] ?? 0) + 1;
		const slot = { PreToolUse: "pre", PostToolUse: "post", PostToolUseFailure: "failed" }[ev];
		if (slot && p.tool_name) f.tools[slot][p.tool_name] = (f.tools[slot][p.tool_name] ?? 0) + 1;
		add(f.effort, p.effort?.level);
		add(f.models, p.model);
		add(f.permissionModes, p.permission_mode);
		if (typeof p.session_id === "string") f.sessionIds.add(p.session_id);
		if (!f.transcriptPath && typeof p.transcript_path === "string") f.transcriptPath = p.transcript_path;
	}
	return f;
}
