// Facts about a local model deployment (llama.cpp server). Each value is tagged with how it was obtained:
// observed = read by the controller from the server or from the artifact; requested = stated in the manifest.
import { spawnSync } from "node:child_process";
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";

const FILE_TYPES = { 0: "ALL_F32", 1: "MOSTLY_F16", 2: "MOSTLY_Q4_0", 3: "MOSTLY_Q4_1", 7: "MOSTLY_Q8_0", 8: "MOSTLY_Q5_0", 9: "MOSTLY_Q5_1", 10: "MOSTLY_Q2_K", 11: "MOSTLY_Q3_K_S", 12: "MOSTLY_Q3_K_M", 13: "MOSTLY_Q3_K_L", 14: "MOSTLY_Q4_K_S", 15: "MOSTLY_Q4_K_M", 16: "MOSTLY_Q5_K_S", 17: "MOSTLY_Q5_K_M", 18: "MOSTLY_Q6_K", 19: "MOSTLY_IQ2_XXS", 20: "MOSTLY_IQ2_XS", 24: "MOSTLY_IQ1_S", 25: "MOSTLY_IQ4_NL", 26: "MOSTLY_IQ3_S", 27: "MOSTLY_IQ3_M", 28: "MOSTLY_IQ2_S", 29: "MOSTLY_IQ2_M", 30: "MOSTLY_IQ4_XS", 32: "MOSTLY_BF16" };

/** Read scalar/string metadata from a GGUF header (first 8 MiB). Arrays are skipped, not loaded. */
export function readGgufMetadata(path, maxBytes = 8 * 1024 * 1024) {
	const fd = openSync(path, "r");
	const buf = Buffer.alloc(Math.min(maxBytes, statSync(path).size));
	readSync(fd, buf, 0, buf.length, 0);
	closeSync(fd);
	if (buf.toString("latin1", 0, 4) !== "GGUF") return { error: "not a GGUF file" };
	let o = 4;
	const version = buf.readUInt32LE(o); o += 4;
	const tensorCount = Number(buf.readBigUInt64LE(o)); o += 8;
	const kvCount = Number(buf.readBigUInt64LE(o)); o += 8;
	const meta = {};
	const str = () => { const n = Number(buf.readBigUInt64LE(o)); o += 8; const s = buf.toString("utf8", o, o + n); o += n; return s; };
	const sizes = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
	const scalar = (t) => {
		switch (t) {
			case 0: return buf.readUInt8(o++);
			case 1: return buf.readInt8(o++);
			case 2: { const v = buf.readUInt16LE(o); o += 2; return v; }
			case 3: { const v = buf.readInt16LE(o); o += 2; return v; }
			case 4: { const v = buf.readUInt32LE(o); o += 4; return v; }
			case 5: { const v = buf.readInt32LE(o); o += 4; return v; }
			case 6: { const v = buf.readFloatLE(o); o += 4; return v; }
			case 7: return buf.readUInt8(o++) !== 0;
			case 8: return str();
			case 10: { const v = Number(buf.readBigUInt64LE(o)); o += 8; return v; }
			case 11: { const v = Number(buf.readBigInt64LE(o)); o += 8; return v; }
			case 12: { const v = buf.readDoubleLE(o); o += 8; return v; }
			default: throw new Error(`unknown gguf type ${t}`);
		}
	};
	let parsed = 0;
	try {
		for (let i = 0; i < kvCount; i++) {
			const key = str();
			const t = buf.readUInt32LE(o); o += 4;
			if (t === 9) {
				const et = buf.readUInt32LE(o); o += 4;
				const n = Number(buf.readBigUInt64LE(o)); o += 8;
				if (et === 8) for (let j = 0; j < n; j++) { const l = Number(buf.readBigUInt64LE(o)); o += 8 + l; }
				else o += n * sizes[et];
				meta[key] = { array_of: et, count: n };
			} else {
				const v = scalar(t);
				meta[key] = typeof v === "string" && v.length > 300 ? { sha256: createHash("sha256").update(v).digest("hex"), chars: v.length } : v;
			}
			parsed++;
		}
	} catch {
		/* header larger than the window: keep what was read */
	}
	const keep = {};
	for (const [k, v] of Object.entries(meta)) if (/^general\.|\.context_length$|\.block_count$|\.embedding_length$|^tokenizer\.chat_template$|^tokenizer\.ggml\.model$/.test(k)) keep[k] = v;
	return { gguf_version: version, tensor_count: tensorCount, kv_count: kvCount, kv_parsed: parsed, file_type_name: FILE_TYPES[meta["general.file_type"]] ?? null, metadata: keep };
}

function sha256FileStream(path) {
	return new Promise((res, rej) => {
		const h = createHash("sha256");
		createReadStream(path).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
	});
}
async function getJson(url) {
	try {
		const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
		if (!r.ok) return { error: `HTTP ${r.status}` };
		return await r.json();
	} catch (e) {
		return { error: String(e.cause?.code ?? e.message) };
	}
}
const obs = (v, src, note) => ({ v, p: v === null || v === undefined ? "unavailable" : "observed", src, ...(note ? { note } : {}) });
const req = (v, note) => ({ v: v ?? null, p: v === undefined || v === null ? "unavailable" : "requested", src: "manifest.local_model", ...(note ? { note } : {}) });

export async function collectLocalModelFacts({ baseOrigin, declared = {}, phase = "before" }) {
	const props = await getJson(`${baseOrigin}/props`);
	const models = await getJson(`${baseOrigin}/v1/models`);
	const health = await getJson(`${baseOrigin}/health`);
	const out = { phase, endpoint: baseOrigin, measured_conditions: { loadavg: os.loadavg(), mem_free_bytes: os.freemem(), t_unix: Date.now() / 1000 } };
	if (phase === "after") return { ...out, health: obs(health.error ? null : health, "GET /health") };
	const modelPath = !props.error ? (props.model_path ?? null) : null;
	const m0 = !models.error ? (models.data?.[0] ?? null) : null;
	out.runtime = {
		name: req(declared.runtime ?? "llama.cpp"),
		build_info: obs(!props.error ? (props.build_info ?? null) : null, "GET /props .build_info"),
		server_binary: req(declared.server_binary),
		server_binary_sha256: declared.server_binary && existsSync(declared.server_binary) ? obs(await sha256FileStream(declared.server_binary), "controller sha256 of file") : obs(null, "controller"),
		server_version_output: (() => {
			if (!declared.server_binary || !existsSync(declared.server_binary)) return obs(null, "controller");
			const r = spawnSync(declared.server_binary, ["--version"], { encoding: "utf8", timeout: 10000 });
			return obs(`${r.stdout ?? ""}${r.stderr ?? ""}`.trim().slice(0, 600) || null, "server --version");
		})(),
		server_args: req(declared.server_args, "as launched by the operator; not independently observable from the API beyond /props"),
		release_artifact: req(declared.release_artifact),
		release_artifact_sha256: req(declared.release_artifact_sha256),
		total_slots: obs(!props.error ? (props.total_slots ?? null) : null, "GET /props"),
		n_ctx_runtime: obs(!props.error ? (props.default_generation_settings?.n_ctx ?? null) : null, "GET /props .default_generation_settings.n_ctx"),
		chat_template_sha256: obs(!props.error && typeof props.chat_template === "string" ? createHash("sha256").update(props.chat_template).digest("hex") : null, "GET /props .chat_template"),
		health: obs(health.error ? null : health, "GET /health"),
		props_error: props.error ?? null,
	};
	out.artifact = {
		model_id_served: obs(m0?.id ?? null, "GET /v1/models"),
		model_path_reported: obs(modelPath, "GET /props .model_path"),
		source_url: req(declared.source_url),
		server_meta: obs(m0?.meta ?? null, "GET /v1/models .meta"),
	};
	const path = modelPath && existsSync(modelPath) ? modelPath : declared.model_file && existsSync(declared.model_file) ? declared.model_file : null;
	if (path) {
		out.artifact.file_bytes = obs(statSync(path).size, "controller stat");
		out.artifact.file_sha256 = obs(await sha256FileStream(path), "controller sha256 of the GGUF file the server reports");
		const g = readGgufMetadata(path);
		out.artifact.gguf = obs(g, "GGUF header parsed by controller");
		out.artifact.quantization = obs(g.file_type_name ?? null, "GGUF general.file_type");
	} else {
		out.artifact.file_sha256 = obs(null, "controller", "model file not readable from the controller");
		out.artifact.quantization = req(declared.quantization, "declared only");
	}
	let flags = [];
	try {
		flags = (/^flags\s*:\s*(.*)$/m.exec(readFileSync("/proc/cpuinfo", "utf8"))?.[1] ?? "").split(" ").filter((f) => /^(avx|avx2|avx512f|fma|f16c|sse4_2|bmi2)$/.test(f));
	} catch {}
	const rd = (p) => { try { return readFileSync(p, "utf8").trim(); } catch { return null; } };
	out.hardware = {
		cpu_model: obs(os.cpus()[0]?.model ?? null, "os.cpus"),
		logical_cpus: obs(os.cpus().length, "os.cpus"),
		cpu_quota: obs(rd("/sys/fs/cgroup/cpu.max"), "cgroup cpu.max"),
		simd_flags: obs(flags, "/proc/cpuinfo"),
		mem_total_bytes: obs(os.totalmem(), "os.totalmem"),
		gpu: obs(existsSync("/proc/driver/nvidia") || existsSync("/dev/dri/renderD128") ? "present (not characterized)" : "none detected", "/proc/driver/nvidia, /dev/dri"),
		gpu_offload: req(declared.gpu_layers ?? 0, "layers offloaded as declared"),
	};
	return out;
}
