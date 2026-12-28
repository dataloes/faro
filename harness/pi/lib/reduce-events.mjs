// Content-free projection of Pi's native JSON event stream, for experiments on private data.
// Allowlist-based: only structural and telemetry fields survive; every text, argument and result is replaced by
// its sha256 and byte length. Used when manifest.instrumentation.native_content = "drop".
import { createHash } from "node:crypto";

const h = (v) => {
	const s = typeof v === "string" ? v : JSON.stringify(v ?? null);
	return { sha256: createHash("sha256").update(s).digest("hex"), bytes: Buffer.byteLength(s) };
};
function message(m) {
	if (!m || typeof m !== "object") return m;
	const blocks = Array.isArray(m.content) ? m.content : typeof m.content === "string" ? [{ type: "text", text: m.content }] : [];
	const text = blocks.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("");
	return {
		role: m.role, api: m.api, provider: m.provider, model: m.model, responseModel: m.responseModel, responseId: m.responseId, usage: m.usage, stopReason: m.stopReason,
		errorMessage: m.errorMessage, timestamp: m.timestamp, durationMs: m.durationMs, thinkingLevel: m.thinkingLevel, providerThinkingLevel: m.providerThinkingLevel,
		toolCallId: m.toolCallId, toolName: m.toolName, isError: m.isError,
		content_redacted: true,
		content_blocks: blocks.map((b) => ({ type: b?.type ?? "?", ...(b?.type === "toolCall" ? { id: b.id, name: b.name, arguments: h(b.arguments) } : h(b?.text ?? b?.thinking ?? b)) })),
		content_text: h(text),
	};
}
export function reduceEvent(e) {
	switch (e?.type) {
		case "session": return e;
		case "message_start": case "message_end": return { type: e.type, message: message(e.message) };
		case "turn_end": return { type: e.type, message: message(e.message), toolResults: Array.isArray(e.toolResults) ? e.toolResults.length : null };
		case "message_update": {
			const a = e.assistantMessageEvent ?? {};
			return { type: e.type, usage: e.usage, assistantMessageEvent: { type: a.type, contentIndex: a.contentIndex, id: a.id, toolName: a.toolName, ...(typeof a.delta === "string" ? { delta_bytes: Buffer.byteLength(a.delta) } : {}), ...(a.content !== undefined ? { content: h(a.content) } : {}), ...(a.toolCall ? { toolCall: { id: a.toolCall.id, name: a.toolCall.name, arguments: h(a.toolCall.arguments) } } : {}) } };
		}
		case "tool_execution_start": return { type: e.type, toolCallId: e.toolCallId, toolName: e.toolName, args: h(e.args), args_redacted: true };
		case "tool_execution_update": return { type: e.type, toolCallId: e.toolCallId, toolName: e.toolName };
		case "tool_execution_end": return { type: e.type, toolCallId: e.toolCallId, toolName: e.toolName, isError: e.isError, durationMs: e.durationMs, result: h(e.result?.content ?? e.result), result_redacted: true };
		case "agent_end": return { type: e.type, willRetry: e.willRetry, messages: Array.isArray(e.messages) ? e.messages.map((m) => ({ role: m?.role })) : null };
		case "agent_start": case "turn_start": case "agent_settled": case "auto_retry_start": case "auto_retry_end": case "thinking_level_changed": case "compaction_start":
		case "summarization_retry_scheduled": case "summarization_retry_attempt_start": case "summarization_retry_finished":
			return e;
		case "compaction_end": return { type: e.type, reason: e.reason, aborted: e.aborted, willRetry: e.willRetry, errorMessage: e.errorMessage, result: e.result ? { tokensBefore: e.result.tokensBefore, estimatedTokensAfter: e.result.estimatedTokensAfter, usage: e.result.usage, summary: h(e.result.summary) } : undefined };
		case "queue_update": return { type: e.type, steering: e.steering?.length ?? null, followUp: e.followUp?.length ?? null };
		default: return { type: e?.type ?? "unknown", redacted_unknown_event: h(e) };
	}
}
