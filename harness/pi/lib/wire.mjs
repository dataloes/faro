// Protocol-aware, read-only parsing of provider requests and responses (OpenAI chat completions, OpenAI/xAI/Codex
// Responses, Anthropic messages, llama.cpp). Used by the tap; the same field names are used by the observer extension.

/** Facts read from a request body. Never mutates. */
export function summarizeRequest(body) {
	const p = body && typeof body === "object" ? body : {};
	const tools = Array.isArray(p.tools) ? p.tools : [];
	const msgs = Array.isArray(p.messages) ? p.messages : Array.isArray(p.input) ? p.input : null;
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
		tool_names: tools.map((t) => t?.function?.name ?? t?.name ?? t?.type ?? "?"),
		message_count: msgs ? msgs.length : null,
		message_roles: msgs ? msgs.map((m) => m?.role ?? m?.type ?? "?") : null,
		top_level_keys: Object.keys(p).sort(),
	};
}

/** The single effort value a request puts on the wire, or null when the request carries none. */
export function wireEffort(fields) {
	if (!fields) return null;
	return fields.reasoning_effort ?? fields["reasoning.effort"] ?? fields["output_config.effort"] ?? null;
}

/** Some APIs express effort as a thinking-token budget instead of a named level. Returns the budget or null. */
export function wireThinkingBudget(fields) {
	if (!fields) return null;
	return typeof fields["thinking.budget_tokens"] === "number" ? fields["thinking.budget_tokens"] : null;
}

/** True when an HTTP attempt did not deliver a usable, complete response. */
export function callFailed(c) {
	return (c.status ?? 200) >= 400 || !["complete", "stream_observed"].includes(c.outcome) || (c.malformed_frames ?? 0) > 0;
}

/** Incremental accumulator for one response (SSE stream or a single JSON body). */
export class ResponseFacts {
	constructor() {
		this.models = [];
		this.ids = [];
		this.finish = [];
		this.service_tiers = [];
		this.usage = null; // merged raw usage object exactly as the provider named its fields
		this.usage_events = 0;
		this.tool_calls = [];
		this.frames = 0;
		this.malformed_frames = 0;
		this.done_marker = false;
		this.terminal_event = false; // the stream said it was finished ([DONE], message_stop, response.completed/failed/incomplete)
		this.error = null;
		this.timings = null;
		this.effort_echoed = []; // Responses-style APIs echo the applied reasoning effort in the response object
		this.text_chars = 0;
		this._buf = "";
	}
	_uniq(arr, v) {
		if (typeof v === "string" && v && !arr.includes(v) && arr.length < 8) arr.push(v);
	}
	object(d) {
		if (!d || typeof d !== "object") return;
		if (d.type === "message_stop" || d.type === "response.completed" || d.type === "response.failed" || d.type === "response.incomplete") this.terminal_event = true;
		this._uniq(this.models, d.model ?? d.message?.model ?? d.response?.model);
		this._uniq(this.ids, d.id ?? d.message?.id ?? d.response?.id);
		this._uniq(this.service_tiers, d.service_tier ?? d.response?.service_tier);
		const usage = d.usage ?? d.message?.usage ?? d.response?.usage;
		if (usage && typeof usage === "object") {
			this.usage_events++;
			this.usage = { ...(this.usage ?? {}), ...usage }; // Anthropic sends input side and output side in separate events
		}
		if (d.timings && typeof d.timings === "object") this.timings = d.timings;
		this._uniq(this.effort_echoed, d.response?.reasoning?.effort ?? d.reasoning?.effort);
		const err = d.error ?? (d.type === "error" ? d : null) ?? d.response?.error;
		if (err && typeof err === "object") {
			this.error = { type: err.type ?? null, code: err.code ?? null, message: typeof err.message === "string" ? err.message.slice(0, 500) : null, param: err.param ?? null };
		}
		if (Array.isArray(d.choices)) {
			for (const c of d.choices) {
				this._uniq(this.finish, c?.finish_reason);
				const m = c?.delta ?? c?.message;
				if (typeof m?.content === "string") this.text_chars += m.content.length;
				for (const tc of m?.tool_calls ?? []) if (tc?.id && tc?.function?.name) this.tool_calls.push({ id: tc.id, name: tc.function.name });
			}
		}
		// Anthropic
		this._uniq(this.finish, d.delta?.stop_reason ?? d.stop_reason);
		if (d.type === "content_block_start" && d.content_block?.type === "tool_use") this.tool_calls.push({ id: d.content_block.id, name: d.content_block.name });
		if (d.type === "content_block_delta" && typeof d.delta?.text === "string") this.text_chars += d.delta.text.length;
		if (d.type === "message" && Array.isArray(d.content)) {
			for (const b of d.content) {
				if (b?.type === "tool_use") this.tool_calls.push({ id: b.id, name: b.name });
				if (b?.type === "text" && typeof b.text === "string") this.text_chars += b.text.length;
			}
		}
		// Responses API
		if (d.type === "response.output_item.added" && d.item?.type === "function_call") this.tool_calls.push({ id: d.item.call_id ?? d.item.id, name: d.item.name });
		if (typeof d.type === "string" && d.type.startsWith("response.") && d.response?.status) this._uniq(this.finish, d.response.status);
		if (d.type === "response.output_text.delta" && typeof d.delta === "string") this.text_chars += d.delta.length;
	}
	/** Feed raw SSE text. Frames are separated by a blank line. */
	sse(chunkText) {
		this._buf += chunkText;
		for (;;) {
			const m = /\r?\n\r?\n/.exec(this._buf);
			if (!m) break;
			const frame = this._buf.slice(0, m.index);
			this._buf = this._buf.slice(m.index + m[0].length);
			this._frame(frame);
		}
	}
	_frame(frame) {
		const data = frame.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
		if (!data) return;
		this.frames++;
		if (data === "[DONE]") {
			this.done_marker = true;
			this.terminal_event = true;
			return;
		}
		try {
			this.object(JSON.parse(data));
		} catch {
			this.malformed_frames++;
		}
	}
	end(isSse, fullBodyText) {
		if (isSse) {
			if (this._buf.trim()) {
				this._frame(this._buf); // unterminated trailing frame
				this.trailing_unterminated = true;
			}
		} else if (fullBodyText) {
			try {
				this.object(JSON.parse(fullBodyText));
			} catch {
				this.malformed_frames++;
			}
		}
		const { _buf, ...rest } = this;
		return rest;
	}
}

/**
 * Provider-neutral token classes from a RAW wire usage object. Each class is either a number the provider reported
 * (possibly derived by subtraction from two reported numbers) or null = the provider did not report it.
 *   input_uncached  input tokens billed at the normal input rate
 *   cache_read      input tokens served from the provider's prompt cache
 *   cache_write     input tokens written to the cache
 *   output          all output tokens, INCLUDING reasoning
 *   reasoning       the reasoning/thinking subset of output
 */
export function normalizeWireUsage(u) {
	if (!u || typeof u !== "object") return null;
	const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
	if (num(u.prompt_tokens) !== null || num(u.completion_tokens) !== null) {
		// OpenAI chat completions style: prompt_tokens INCLUDES cached tokens
		const cached = num(u.prompt_tokens_details?.cached_tokens);
		const write = num(u.prompt_tokens_details?.cache_write_tokens ?? u.prompt_tokens_details?.cache_creation_tokens);
		const prompt = num(u.prompt_tokens);
		return {
			style: "openai-chat",
			input_uncached: prompt === null ? null : prompt - (cached ?? 0) - (write ?? 0),
			cache_read: cached,
			cache_write: write,
			output: num(u.completion_tokens),
			reasoning: num(u.completion_tokens_details?.reasoning_tokens),
			input_uncached_is_derived: cached !== null,
		};
	}
	if (num(u.cache_read_input_tokens) !== null || num(u.cache_creation_input_tokens) !== null || (num(u.input_tokens) !== null && u.input_tokens_details === undefined && u.output_tokens_details === undefined && u.total_tokens === undefined)) {
		// Anthropic style: input_tokens EXCLUDES cache reads and writes
		return {
			style: "anthropic",
			input_uncached: num(u.input_tokens),
			cache_read: num(u.cache_read_input_tokens),
			cache_write: num(u.cache_creation_input_tokens),
			output: num(u.output_tokens),
			reasoning: num(u.output_tokens_details?.thinking_tokens),
			input_uncached_is_derived: false,
		};
	}
	if (num(u.input_tokens) !== null || num(u.output_tokens) !== null) {
		// OpenAI Responses style: input_tokens INCLUDES cached tokens
		const cached = num(u.input_tokens_details?.cached_tokens);
		const write = num(u.input_tokens_details?.cache_write_tokens);
		const input = num(u.input_tokens);
		return {
			style: "openai-responses",
			input_uncached: input === null ? null : input - (cached ?? 0) - (write ?? 0),
			cache_read: cached,
			cache_write: write,
			output: num(u.output_tokens),
			reasoning: num(u.output_tokens_details?.reasoning_tokens),
			input_uncached_is_derived: cached !== null,
		};
	}
	return { style: "unrecognized", input_uncached: null, cache_read: null, cache_write: null, output: null, reasoning: null, input_uncached_is_derived: false };
}
