// FARO-Codex runner: the controller side of one run of the OFFICIAL, unmodified `codex` binary.
//   manifest -> preflight (sign-in, route, arguments) -> ONE `codex exec --json` invocation -> evidence bundle -> seal -> status
// Passive by construction: the prompt is the manifest's text as the last argument, the arguments are exactly the ones the
// manifest declares, stdin is /dev/null, there is no proxy, no tap and no hook. The only sources are Codex's own JSONL on
// stdout, its rollout file, and the kernel's process accounting. The sign-in file is read by Codex itself, in place; this
// module looks at its shape (booleans) and never copies, links, hashes, logs or records it.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { ChainLog, canonical, sha256 } from "../../pi/lib/chainlog.mjs";
import { Receipts, headsOf } from "../../pi/lib/custody.mjs";
import { dataUseCheck, dataUseFacts, validateDataUse } from "../../pi/lib/data-use.mjs";
import { finalise } from "../../pi/lib/finalise.mjs";
import { evidenceRoot, isRunning, onStop, processMark } from "../../pi/lib/process.mjs";
import { scanForSecrets } from "../../pi/lib/redact.mjs";
import { STATUS_FILE, buildRunStatus, outcomeOf, validateLimits, wallLimitMs, writeStatusAtomic } from "../../pi/lib/run-status.mjs";
import { listTree, treeHash } from "../../pi/lib/runner.mjs";
import { appendAnchor, seal } from "../../pi/lib/seal.mjs";
import { auditCodex } from "./audit.mjs";
import { THREAD_ID, parseExec } from "./native.mjs";
import { buildCodexRunRecord, classifyCodexState } from "./record.mjs";
import { codexHome, probeSignin } from "./signin.mjs";

export const HARNESS_VERSION = "0.1.0";
const HERE = dirname(fileURLToPath(import.meta.url));
const CODEX_ROOT = resolve(HERE, "..");
const RUSAGE = resolve(HERE, "../../pi/lib/rusage_exec.py"); // the accounting wrapper harness/pi uses: same method, same numbers
export const ROUTE = "chatgpt-signin";
// Nobody verified OpenAI's data-use terms for the ChatGPT sign-in route, so it never satisfies TRAINING_PROHIBITED.
export const ROUTE_TRAINING = "unverified";
// The child gets exactly these (when set) and nothing else. Credentials-by-environment never pass: no API key, no access token, no base URL.
const ENV_PASS = ["PATH", "HOME", "CODEX_HOME", "LANG", "LC_ALL", "TZ", "TERM", "USER", "LOGNAME", "SHELL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];
const PROXY_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]; // existing egress settings pass unchanged; the adapter adds none
const WITHHELD = ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT", "CHATGPT_BASE_URL"];
const SAFE_VALUES = ["LANG", "LC_ALL", "TZ", "TERM"];
const BAD_FLAG = /^--(oss|local-provider|cloud|env|remote|remote-auth-token-env|profile)(=|$)|^-p/; // -pNAME too
const BAD_CONFIG_KEY = /(provider|base_url|api_key|bearer|proxy|credentials_store|login_method|auth|mcp_servers|shell_environment_policy)/i;

export function validateManifest(m) {
	const e = [];
	if (m?.schema !== "faro.codex.manifest/v1") e.push("schema must be faro.codex.manifest/v1");
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(m?.run_id ?? "")) e.push("run_id: letters, digits, . _ -");
	if (typeof m?.task?.prompt !== "string" || !m.task.prompt) e.push("task.prompt: required");
	if (m?.participant?.route !== undefined && m.participant.route !== ROUTE) e.push(`participant.route: only '${ROUTE}' exists (the official ChatGPT sign-in)`);
	for (const k of ["model", "effort"]) if (m?.participant?.[k] !== undefined && !/^[A-Za-z0-9._:-]{1,80}$/.test(m.participant[k])) e.push(`participant.${k}: plain id`);
	if (m?.harness?.args !== undefined && !(Array.isArray(m.harness.args) && m.harness.args.every((a) => typeof a === "string"))) e.push("harness.args: list of strings");
	e.push(...validateDataUse(m), ...validateLimits(m));
	if (m?.continues !== undefined) e.push("this adapter cannot continue a session; the earlier run is kept as it is");
	return e;
}

/** Arguments that would leave the official sign-in route (another provider, a remote server, a base URL, a credential store). */
export function forbiddenArgs(args) {
	const bad = [];
	args.forEach((a, i) => {
		if (BAD_FLAG.test(a)) bad.push(a);
		// -c key=v, --config key=v, --config=key=v, -ckey=v, -c=key=v
		const apart = a === "-c" || a === "--config";
		const cfg = apart ? args[i + 1] : /^--config=/.test(a) ? a.slice(9) : /^-c./.test(a) ? a.slice(2).replace(/^=/, "") : null;
		if (cfg && BAD_CONFIG_KEY.test(cfg.split("=")[0])) bad.push(`${apart ? "-c " : ""}${cfg.split("=")[0]}`);
	});
	return bad;
}

function resolveBinary(bin, env) {
	const cands = bin.includes("/") ? [resolve(bin)] : (env.PATH ?? "").split(":").filter(Boolean).map((d) => join(d, bin));
	for (const c of cands) {
		try {
			if (statSync(c).isFile()) {
				const b = readFileSync(c);
				const script = b.subarray(0, 2).toString() === "#!";
				return { path: c, sha256: sha256(b), bytes: b.length, is_script: script, account_dispatcher: script && /agent-account/.test(b.subarray(0, 400).toString("latin1")) };
			}
		} catch {}
	}
	return null;
}

export function preflight(manifest, { env = process.env } = {}) {
	const checks = [];
	const add = (id, ok, detail) => checks.push({ id, ok, detail });
	const b = manifest.billing ?? {};
	const cls = b.class ?? "subscription";
	checks.push(dataUseCheck(manifest, ROUTE_TRAINING));
	add("route", (manifest.participant?.route ?? ROUTE) === ROUTE, `route '${manifest.participant?.route ?? ROUTE}'`);
	add("billing.class", cls === "subscription" && (b.allowed_classes ?? ["subscription"]).includes("subscription"), cls === "subscription" ? "class 'subscription' (the ChatGPT sign-in allowance)" : `class '${cls}' is refused: this adapter has no paid or metered route`);
	const bad = forbiddenArgs(manifest.harness?.args ?? []);
	add("args.route_safe", bad.length === 0, bad.length ? `declared arguments leave the sign-in route: ${bad.join(", ")}` : "no declared argument changes provider, endpoint, credential store or profile");
	const bin = resolveBinary(manifest.harness?.bin ?? "codex", env);
	add("binary.found", !!bin, bin ? "codex binary found" : `no executable '${manifest.harness?.bin ?? "codex"}' on PATH`);
	// An account-selecting wrapper may set CODEX_HOME itself: the sign-in probed here and the rollout searched here would be the wrong ones.
	add("binary.home_known", !bin?.account_dispatcher || !!env.CODEX_HOME, bin?.account_dispatcher && !env.CODEX_HOME ? "the codex binary is an account-selecting wrapper and CODEX_HOME is not set: set harness.bin to the real binary and CODEX_HOME to the account's home, so the sign-in and the rollout this adapter looks at are the ones Codex uses" : "the Codex home is the one this adapter looks at");
	const si = probeSignin(env);
	add("signin.permitted", si.permitted, si.reason);
	return { ok: checks.every((c) => c.ok), checks, data_use: dataUseFacts(manifest, ROUTE_TRAINING), signin: si, bin };
}

const readOrNull = (p) => {
	try {
		return readFileSync(p);
	} catch {
		return null;
	}
};
const fileFact = (p) => {
	const b = readOrNull(p);
	return { present: existsSync(p), sha256: b && sha256(b) };
};

/** Table NAMES of mcp_servers and plugins in config.toml, by line, never a value. A file that is there and cannot be read is unknown (null). */
function inventory(config) {
	const text = existsSync(config) ? readOrNull(config)?.toString("utf8") : "";
	const names = (table) => (text === undefined ? null : [...new Set([...text.matchAll(new RegExp(`^\\s*\\[${table}\\.("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)`, "gm"))].map((m) => m[1].replace(/^["']|["']$/g, "")))].sort());
	return { mcp_servers: names("mcp_servers"), plugins: names("plugins") };
}

/** Folders 0700, files 0600; a link is left alone and never followed. */
function lockDown(dir) {
	chmodSync(dir, 0o700);
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (e.isDirectory()) lockDown(join(dir, e.name));
		else if (e.isFile()) chmodSync(join(dir, e.name), 0o600);
	}
}

/** The default work folder lives beside the bundle; this takes it in, links as links. */
function takeWork(out) {
	const from = `${out}.work`;
	const to = join(out, "work");
	if (!lstatSync(from, { throwIfNoEntry: false })) return;
	if (lstatSync(to, { throwIfNoEntry: false })) throw new Error("something already sits where the bundle's work folder goes");
	cpSync(from, to, {
		recursive: true,
		verbatimSymlinks: true,
		filter: (p) => {
			const s = lstatSync(p);
			return s.isDirectory() || s.isFile() || s.isSymbolicLink();
		},
	});
}

// never written through a link somebody planted under the name
const writeNew = (path, value) => {
	rmSync(path, { force: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
};
const signinExtras = (values) => values.map((value, i) => ({ name: `codex-signin-${i}`, value }));

/** Seal a run whose controller ended before it could. The sign-in scan comes first: finalise() cannot be told the values. */
export function finaliseCodex(dir, { by, anchorLog, env = process.env } = {}) {
	const out = resolve(dir);
	const extraValues = signinExtras(probeSignin(env).scanValues);
	const leaked = [out, `${out}.work`]
		.filter((d) => existsSync(d))
		.flatMap((d) => scanForSecrets(d, { env, extraValues }).findings)
		.filter((f) => f.kind.includes("codex-signin"));
	if (leaked.length) throw Object.assign(new Error(`not sealed: a sign-in value is in ${leaked.map((f) => f.file).join(", ")}`), { unsealed: true });
	const buildRecord = (d) => {
		if (JSON.parse(readFileSync(join(d, "launch.json"), "utf8")).cwd === `${d}.work`) takeWork(d);
		lockDown(d);
		return buildCodexRunRecord(d);
	};
	const r = finalise(out, { buildRecord, audit: auditCodex, harness: "codex", by, isRunning, anchorLog });
	lockDown(out);
	return r;
}
const ymd = (d) => `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
const ymdUtc = (d) => `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;

/** Only this run's rollout, by thread id, in the date folders around the run (local and UTC, one day either side). Never "the newest". */
function collectRollout(home, threadId, t0, t1, dest) {
	if (!THREAD_ID.test(threadId ?? "")) return { searched: [], found: [], unsupported: [] };
	const days = new Set();
	for (const t of [t0, t1]) for (const off of [-1, 0, 1]) {
		const d = new Date(t.getTime() + off * 86400000);
		days.add(ymd(d));
		days.add(ymdUtc(d));
	}
	const found = [];
	const unsupported = [];
	for (const day of [...days].sort()) {
		const dir = join(home, "sessions", day);
		if (!existsSync(dir)) continue;
		for (const f of readdirSync(dir)) {
			if (!f.startsWith("rollout-")) continue;
			if (f.endsWith(`-${threadId}.jsonl`)) {
				mkdirSync(dest, { recursive: true, mode: 0o700 });
				copyFileSync(join(dir, f), join(dest, f));
				chmodSync(join(dest, f), 0o600);
				found.push(f);
			} else if (f.endsWith(`-${threadId}.jsonl.zst`)) unsupported.push(f);
		}
	}
	return { searched: [...days].sort(), found, unsupported };
}

export async function runCodex(manifest, opts = {}) {
	// childStartedAt/childEndedAt: the child's start and close only (see README, Timing); null while no child has run
	const ctx = { childStartedAt: null, childEndedAt: null, out: null, childExit: null, statusWritten: false };
	try {
		return await runInner(manifest, opts, ctx);
	} catch (e) {
		if (ctx.out && !ctx.statusWritten) {
			try {
				writeStatusAtomic(ctx.out, { ...buildRunStatus({ runId: manifest.run_id, record: null, collection: "failed", evidenceSealed: false, childExit: ctx.childExit, startedAt: ctx.childStartedAt, endedAt: ctx.childEndedAt, state: ctx.childExit ? "partial" : "infra_failed" }), harness: "codex" });
			} catch {}
		}
		throw e;
	}
}

async function runInner(manifest, opts, ctx) {
	const errs = validateManifest(manifest);
	if (errs.length) throw new Error(`invalid manifest:\n  ${errs.join("\n  ")}`);
	const env0 = opts.env ?? process.env;
	const outRoot = resolve(opts.outRoot ?? evidenceRoot(env0));
	const out = join(outRoot, manifest.run_id);
	if (existsSync(out)) throw new Error(`evidence directory already exists (runs are write-once): ${out}`);
	mkdirSync(out, { recursive: true, mode: 0o700 });
	ctx.out = out;
	const native = join(out, "native");
	mkdirSync(native, { mode: 0o700 });
	const P = manifest.participant ?? {};
	const inst = { rusage: true, ...(manifest.instrumentation ?? {}) };
	const ctl = new ChainLog(join(out, "controller.chain.jsonl"));
	const t0 = performance.now();
	const rel = () => Math.round((performance.now() - t0) * 1000) / 1000;
	writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	let git = null;
	try {
		const r = spawnSync("git", ["-C", CODEX_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" });
		if (r.status === 0) git = r.stdout.trim();
	} catch {}
	const py = spawnSync("python3", ["-V"], { encoding: "utf8" });
	const cpu = os.cpus();
	ctl.append({
		kind: "run_start",
		run_id: manifest.run_id,
		controller: processMark(),
		manifest_sha256: sha256(canonical(manifest)),
		route: ROUTE,
		instrumentation: inst,
		runtime: {
			harness: { name: "faro-codex", version: HARNESS_VERSION, git_commit: git, tree: treeHash(CODEX_ROOT, { exclude: (r) => r === "test" || r === "out" }) },
			node: process.version,
			python: (py.stdout || py.stderr || "").trim() || null,
			os: { platform: os.platform(), release: os.release(), arch: os.arch() },
			hardware: { cpu_model: cpu[0]?.model ?? null, logical_cpus: cpu.length, mem_total_bytes: os.totalmem() },
		},
	});

	const result = { run_id: manifest.run_id, out, status: null };
	const issues = [];
	let tailPartial = false;
	let rolloutMissing = false;
	let childExit = null;
	let childExitKnown = true;
	let stdoutBytes = 0;
	let signinValues = [];
	let receiptChain = null;
	let ownWork = false; // the default work folder, to be copied into the bundle
	const finalize = async (status, extra = {}) => {
		ctl.append({ kind: "run_end", status, t_rel_ms: rel(), ...extra });
		ctl.close();
		if (ownWork) {
			try {
				takeWork(out);
			} catch (e) {
				issues.push(`work folder copy: ${String(e?.message ?? e).slice(0, 200)}`);
			}
		}
		const record = buildCodexRunRecord(out);
		writeNew(join(out, "run-record.json"), record);
		const a = auditCodex(out);
		writeNew(join(out, "audit.json"), a);
		const collection = issues.length || tailPartial || rolloutMissing ? "partial" : "complete";
		const state = classifyCodexState(record, collection);
		const outcome = outcomeOf(state, record.status);
		lockDown(out);
		// the sign-in may have been renewed during the run: old and new values are both looked for
		signinValues = [...new Set([...signinValues, ...probeSignin(env0).scanValues])];
		const chains = { "controller.chain.jsonl": ctl, ...(receiptChain && { "codex-events.receipts.chain.jsonl": receiptChain }) };
		const s = seal(out, { extraValues: signinExtras(signinValues), heads: headsOf(chains), terminal: { state, outcome, collection, child_exit: childExit, audit: a.verdict } });
		const terminal = { ...buildRunStatus({ runId: manifest.run_id, record, collection, evidenceSealed: s.sealed, childExit, childExitKnown, exitFact: { stdout_bytes: stdoutBytes }, startedAt: ctx.childStartedAt, endedAt: ctx.childEndedAt, state, outcome, audit: a.verdict, sealSha256: s.seal_sha256 }), harness: "codex" };
		rmSync(join(out, `.${STATUS_FILE}.tmp`), { force: true });
		writeStatusAtomic(out, terminal); // last, atomic, outside the seal
		ctx.statusWritten = true;
		lockDown(out);
		appendAnchor(opts.anchorLog ?? join(outRoot, "anchors.jsonl"), { run_id: manifest.run_id, seal_sha256: s.seal_sha256, controller_head: ctl.prev });
		Object.assign(result, { state: terminal.state, status: record.status, audit: a.verdict, sealed: s.sealed, seal_sha256: s.seal_sha256 ?? null, refused: record.status === "refused" ? record.preflight.checks.filter((c) => !c.ok) : null });
		return result;
	};

	// ------------------------------------------------------------------ preflight
	const pf = preflight(manifest, { env: env0 });
	signinValues = pf.signin.scanValues;
	ctl.append({ kind: "signin", shape: pf.signin.shape, permitted: pf.signin.permitted });
	ctl.append({ kind: "preflight", ok: pf.ok, checks: pf.checks, data_use: pf.data_use });
	if (!pf.ok) return finalize("refused", { reason: "preflight", failed: pf.checks.filter((c) => !c.ok).map((c) => c.id) });

	// ------------------------------------------------------------------ child environment: an allowlist; values never recorded
	const env = {};
	for (const k of [...ENV_PASS, ...PROXY_ENV]) if (env0[k]) env[k] = env0[k];
	ctl.append({ kind: "credential_delivery", mechanism: "the sign-in already present for this user is read by Codex itself, in place", file_copied: false, file_linked: false, env_names_passed: Object.keys(env).sort(), env_withheld_names: WITHHELD, withheld_present_in_controller: Object.fromEntries(WITHHELD.map((k) => [k, !!env0[k]])) });

	// ------------------------------------------------------------------ launch description
	const args = ["exec", "--json", ...(manifest.harness?.args ?? []), ...(P.model ? ["-m", P.model] : []), ...(P.effort ? ["-c", `model_reasoning_effort=${P.effort}`] : []), "--", manifest.task.prompt];
	const workdir = resolve(manifest.task.workdir ?? `${out}.work`);
	if (existsSync(workdir) && readdirSync(workdir).length) throw new Error(`task.workdir must be absent or empty: ${workdir}`);
	mkdirSync(workdir, { recursive: true });
	ownWork = manifest.task.workdir === undefined;
	if (manifest.task.workdir_template) cpSync(resolve(opts.manifestDir ?? ".", manifest.task.workdir_template), workdir, { recursive: true });
	const { dir: chome } = codexHome(env0);
	const launch = {
		argv: [pf.bin.path, ...args.map((a) => (a === manifest.task.prompt ? `<task.prompt sha256:${sha256(a)}>` : a))],
		args_declared: manifest.harness?.args ?? [],
		added_by_adapter: ["exec", "--json", "--", "-m <participant.model> if declared", "-c model_reasoning_effort=<participant.effort> if declared"],
		prompt_delivery: "the manifest text, unchanged, as the last argument after --",
		stdin: "/dev/null: Codex reads a non-terminal stdin and appends a <stdin> block only when it holds text, so the prompt is unchanged",
		version_probe: false,
		codex_binary: { sha256: pf.bin.sha256, bytes: pf.bin.bytes, is_script: pf.bin.is_script },
		rusage_wrapper: inst.rusage,
		env_names: Object.keys(env).sort(),
		env_values_safe: Object.fromEntries(SAFE_VALUES.filter((k) => env[k]).map((k) => [k, env[k]])),
		env_withheld_note: "the participant receives ONLY the variables named above; nothing else from the controller environment is inherited",
		codex_home_files: { config_toml: fileFact(join(chome, "config.toml")), agents_md: fileFact(join(chome, "AGENTS.md")), agents_override_md: fileFact(join(chome, "AGENTS.override.md")), note: "presence and sha256 only: Codex loads these on its own, the adapter neither edits nor copies them" },
		ephemeral_declared: (manifest.harness?.args ?? []).includes("--ephemeral"),
		cwd: workdir,
		workdir_before: listTree(workdir),
		limits_declared: manifest.limits ?? null,
		inventory: inventory(join(chome, "config.toml")),
	};
	writeFileSync(join(out, "launch.json"), `${JSON.stringify(launch, null, 2)}\n`);
	ctl.append({ kind: "launch", launch_sha256: sha256(readFileSync(join(out, "launch.json"))), argv_len: args.length, env_names: launch.env_names });
	writeFileSync(join(native, "RAW-EVIDENCE.txt"), "Raw native evidence from the Codex process, byte for byte: codex-events.jsonl (stdout of `codex exec --json`), codex-stderr.txt, rollout/ (Codex's own session record).\nThese files are raw: they carry the prompt, model text, commands and their output, and may hold secrets. They are private to this bundle; do not publish or commit them.\n", { mode: 0o600 });

	// ------------------------------------------------------------------ spawn: one invocation
	const stdoutFile = createWriteStream(join(native, "codex-events.jsonl"), { mode: 0o600 });
	const stderrFile = createWriteStream(join(native, "codex-stderr.txt"), { mode: 0o600 });
	receiptChain = new ChainLog(join(out, "codex-events.receipts.chain.jsonl"));
	const receipts = new Receipts(receiptChain, { file: "native/codex-events.jsonl", rel });
	const cmd = inst.rusage ? ["python3", RUSAGE, "3", "--", pf.bin.path, ...args] : [pf.bin.path, ...args];
	const tSpawn = rel();
	const dateStart = new Date();
	ctx.childStartedAt = dateStart.toISOString();
	const cpu0 = process.cpuUsage();
	const child = spawn(cmd[0], cmd.slice(1), { cwd: workdir, env: inst.rusage ? { ...env, PYTHONCOERCECLOCALE: "0" } : env, stdio: ["ignore", "pipe", "pipe", ...(inst.rusage ? ["pipe"] : [])] });
	ctl.append({ kind: "spawn", t_rel_ms: tSpawn, wrapper_pid: child.pid ?? null, child: child.pid ? processMark(child.pid) : null, error: child.pid ? null : "spawn failed" });
	let codexPid = inst.rusage ? null : child.pid;
	let rusage = null;
	let firstStdoutMs = null;
	let lastByte = null;
	let nlCount = 0;
	let interrupted = null;
	let killTimer = null;
	const sendSignal = (signal, reason) => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		interrupted = interrupted ?? { reason, signal, t_rel_ms: rel() };
		ctl.append({ kind: "signal_sent", signal, reason, t_rel_ms: rel(), target: signal === "SIGKILL" && codexPid ? "codex (direct)" : "codex (via wrapper)" });
		try {
			if (signal === "SIGKILL" && codexPid && codexPid !== child.pid) process.kill(codexPid, "SIGKILL"); // the wrapper cannot forward SIGKILL; it still reaps and reports
			else child.kill(signal);
		} catch {}
		killTimer ??= setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				ctl.append({ kind: "signal_sent", signal: "SIGKILL", reason: "no exit within grace period", t_rel_ms: rel(), target: codexPid ? "codex" : "wrapper" });
				try {
					process.kill(codexPid ?? child.pid, "SIGKILL");
				} catch {}
			}
		}, manifest.limits?.kill_grace_ms ?? 5000);
	};
	// A slow disk pauses the pipe instead of growing memory: nothing accumulates in this process.
	const put = (dst, src, d) => {
		if (dst.destroyed) return;
		if (!dst.write(d)) {
			src.pause();
			dst.once("drain", () => src.resume());
		}
	};
	for (const [dst, src, name] of [[stdoutFile, child.stdout, "stdout"], [stderrFile, child.stderr, "stderr"]]) {
		dst.on("error", (e) => {
			issues.push(`${name} file: ${String(e?.message ?? e).slice(0, 200)}`);
			ctl.append({ kind: "stream_error", stream: name, error: String(e?.message ?? e).slice(0, 200) });
			src.resume();
		});
	}
	child.stdout.on("data", (d) => {
		firstStdoutMs ??= rel();
		stdoutBytes += d.length;
		lastByte = d[d.length - 1];
		for (let i = d.indexOf(10); i >= 0; i = d.indexOf(10, i + 1)) nlCount++;
		receipts.push(d); // before the file write: the file can only lag behind what is receipted
		put(stdoutFile, child.stdout, d);
	});
	child.stderr.on("data", (d) => put(stderrFile, child.stderr, d));
	let ruBuf = "";
	child.stdio[3]?.on("data", (d) => {
		ruBuf += d.toString("utf8");
		for (const line of ruBuf.split("\n").slice(0, -1)) {
			try {
				const j = JSON.parse(line);
				if (j.pid && !codexPid) {
					codexPid = j.pid;
					ctl.append({ kind: "codex_pid", pid: j.pid, t_rel_ms: rel() });
				} else if (j.rusage) rusage = j;
			} catch {}
		}
		ruBuf = ruBuf.slice(ruBuf.lastIndexOf("\n") + 1);
	});
	child.stdio[3]?.on("error", () => {});
	// No default wall limit: only a limit the manifest states.
	const wallLimit = wallLimitMs(manifest);
	const wallTimer = wallLimit === null ? null : setTimeout(() => sendSignal("SIGTERM", `limits.wall_ms=${wallLimit} exceeded`), wallLimit);
	const offStop = onStop((signal) => sendSignal("SIGTERM", `the controller was asked to stop (${signal})`));
	child.once("exit", (code, signal) => ctl.append({ kind: "child_exit_event", t_rel_ms: rel(), code, signal, note: "process exited; the pipes are drained until close" }));
	const exit = await new Promise((res) => {
		let done = false;
		const fin = (code, signal, error) => {
			if (done) return;
			done = true;
			res({ code, signal, error: error ? String(error.message ?? error) : null });
		};
		child.once("error", (e) => fin(null, null, e));
		child.once("close", (code, signal) => fin(code, signal, null));
	});
	offStop();
	const tExit = rel();
	const dateEnd = new Date();
	ctx.childEndedAt = dateEnd.toISOString();
	if (codexPid && codexPid !== child.pid) {
		try {
			process.kill(codexPid, 0);
			process.kill(codexPid, "SIGKILL");
			ctl.append({ kind: "orphan_killed", pid: codexPid, t_rel_ms: rel(), note: "Codex outlived its wrapper and was killed by the controller" });
		} catch {}
	}
	clearTimeout(wallTimer);
	clearTimeout(killTimer);
	// close has fired, so every byte is in. An unfinished last line stays in the file and the collection is partial.
	const stdoutPartial = lastByte !== null && lastByte !== 10;
	tailPartial = stdoutPartial;
	await new Promise((r) => stdoutFile.end(r));
	await new Promise((r) => stderrFile.end(r));
	receipts.end();
	receiptChain.close();
	childExitKnown = !!exit.error || !!rusage || !inst.rusage;
	childExit = exit.error || !childExitKnown ? null : { code: rusage ? rusage.exit_code : exit.code, signal: rusage ? rusage.term_signal : exit.signal };
	ctx.childExit = childExit;
	ctl.append({
		kind: "exit",
		t_rel_ms: tExit,
		wall_ms_controller: Math.round((tExit - tSpawn) * 1000) / 1000,
		wrapper_exit_code: exit.code,
		wrapper_signal: exit.signal,
		spawn_error: exit.error,
		child: rusage ?? null,
		child_exit: childExit,
		child_exit_known: childExitKnown,
		rusage_note: rusage ? "wait4(2) accounting for Codex and all reaped descendants" : inst.rusage ? "wrapper produced no accounting record (it was killed or failed)" : "rusage wrapper disabled for this run",
		controller_cpu_ms: (() => {
			const c = process.cpuUsage(cpu0);
			return { user: Math.round(c.user / 10) / 100, system: Math.round(c.system / 10) / 100, note: "CPU spent by the controller process while Codex ran; not part of Codex's own accounting" };
		})(),
		stdout_bytes: stdoutBytes,
		stdout_first_byte_ms: firstStdoutMs === null ? null : Math.round((firstStdoutMs - tSpawn) * 1000) / 1000,
		native_events: nlCount, // lines on stdout (named so that harness/verify does not expect a Pi event file)
		stdout_trailing_partial_line: stdoutPartial,
		stream_issues: issues,
		interrupted,
	});

	// ------------------------------------------------------------------ rollout (Codex's own session record): this run's file by thread id
	const ex = parseExec(readFileSync(join(native, "codex-events.jsonl"), "utf8"));
	// this run's own thread, then the sub-agent threads its collab items name; each by id, never "the newest file"
	const wanted = [ex.thread_id, ...ex.collab.receivers].filter(Boolean);
	const got = wanted.map((id) => ({ id, ...collectRollout(chome, id, dateStart, dateEnd, join(native, "rollout")) }));
	const normalEnd = !interrupted && childExit?.code === 0 && childExit.signal === null && ex.turn_completed > 0 && !ex.turn_failed.length;
	const missing = got.filter((g) => !g.found.length).map((g) => g.id);
	// a missing rollout is a collection failure only when Codex ended normally; after a crash or failure it is part of what happened
	rolloutMissing = normalEnd && missing.length > 0 && !launch.ephemeral_declared;
	ctl.append({ kind: "rollout_collect", thread_id_seen: !!ex.thread_id, searched_days: got[0]?.searched ?? [], found: got.flatMap((g) => g.found), unsupported_compressed: got.flatMap((g) => g.unsupported), missing_thread_ids: missing, missing_counts_against_collection: rolloutMissing, note: "only files whose name ends in a thread id of this run are copied; history, session index and databases are never read" });
	try {
		// a work folder the participant swapped for a link is not followed
		const files = lstatSync(workdir).isDirectory() ? listTree(workdir).filter((f) => !f.path.startsWith(".git/")) : [];
		ctl.append({ kind: "workdir_after", files });
	} catch (e) {
		issues.push(`work folder listing: ${String(e?.message ?? e).slice(0, 200)}`);
	}
	const status = exit.error ? "failed_to_start" : interrupted ? "interrupted" : "exited";
	return finalize(status, { codex_exit_code: childExit?.code ?? null, codex_term_signal: childExit?.signal ?? null });
}
