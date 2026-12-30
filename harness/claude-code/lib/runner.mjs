// FARO claude-code runner: the controller side of one experimental run of the OFFICIAL Claude Code binary.
//   manifest -> preflight (sign-in present, no API route) -> ONE unmodified `claude -p` invocation -> evidence bundle -> seal
// Passive: the prompt goes in on stdin unchanged; no system-prompt, tool or model change, no steering, no retry, no restart,
// no proxy, no interception. Observation is the stream-json output, the session transcript, notification-only hooks from a
// run-private settings file, optional telemetry, and kernel process accounting. The sign-in the run's user already has is used
// where it is: this file never copies, links, logs or records a credential value (names, presence and shape only).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, cpSync, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, copyFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { ChainLog, canonical, sha256 } from "../../pi/lib/chainlog.mjs";
import { dataUseCheck, dataUseFacts, validateDataUse } from "../../pi/lib/data-use.mjs";
import { headsOf, Receipts } from "../../pi/lib/custody.mjs";
import { evidenceRoot, onStop, processMark } from "../../pi/lib/process.mjs";
import { credentialClass } from "../../pi/lib/redact.mjs";
import { outcomeOf, STATUS_FILE, validateLimits, wallLimitMs, writeStatusAtomic } from "../../pi/lib/run-status.mjs";
import { appendAnchor, seal, verifySeal } from "../../pi/lib/seal.mjs";
import { auditClaude } from "./claude-audit.mjs";
import { EVENTS_CHAIN, HOOKS, STDERR, STREAM, buildClaudeRecord } from "./claude-record.mjs";
import { hookFacts, parseJsonl } from "./native.mjs";
import { buildClaudeStatus } from "./state.mjs";

export const HARNESS_VERSION = "0.2.0";
export const MANIFEST_SCHEMA = "faro.claude-code.manifest/v1";
// The one route this adapter has (the Claude subscription sign-in). Nobody verified Anthropic's data-use terms for it, so it never satisfies TRAINING_PROHIBITED.
export const ROUTE_TRAINING = "unverified";
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PI_LIB = resolve(HERE, "../../pi/lib");
const EFFORTS = ["default", "low", "medium", "high", "xhigh", "max"];
const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied", "Notification", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "Stop", "StopFailure", "SessionEnd"];
// Names the child may inherit. Everything else is withheld, so no API key or cloud-provider route can reach claude from the controller.
const FORWARD = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "TERM", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "CLAUDE_CONFIG_DIR", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
const SIGNIN_ENV = ["CLAUDE_CODE_OAUTH_TOKEN"];
const WITHHELD_RE = /^(ANTHROPIC_|CLAUDE|AWS_|GOOGLE_|GCLOUD|VERTEX|AZURE_|OPENAI_|OPENROUTER_|GEMINI_)/;
// Flags the harness owns, or that would steer the participant, change its model/prompt, resume another session, or write secrets to disk.
const REFUSED = {
	harness_owned: ["-p", "--print", "--output-format", "--input-format", "--verbose", "--session-id", "--settings", "--model", "--effort", "--include-partial-messages", "--include-hook-events", "--replay-user-messages"],
	not_one_fresh_invocation: ["-r", "--resume", "-c", "--continue", "--fork-session", "--from-pr", "--teleport", "--bg", "--background", "--cloud", "--remote-control", "--tmux", "-w", "--worktree", "--desktop"],
	changes_prompt_or_model: ["--system-prompt", "--system-prompt-file", "--append-system-prompt", "--append-system-prompt-file", "--fallback-model"],
	other_route_or_secrets: ["--bare", "--betas", "-d", "--debug", "--debug-file", "--no-session-persistence"],
};
// A short flag also takes its value attached (-pwork); a long one as --flag=value.
const refusedReason = (a) => Object.entries(REFUSED).find(([, l]) => l.some((f) => a === f || a.startsWith(f.startsWith("--") ? `${f}=` : f)))?.[0] ?? null;

/** Names (never values) of settings that would introduce an API, gateway or cloud-provider route. */
function routeKeys(s) {
	const names = Object.keys(s?.env ?? {}).filter((key) => /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|BEDROCK|VERTEX|FOUNDRY)|CLAUDE_CODE_USE_|AWS_BEARER)/.test(key)).map((key) => `env.${key}`);
	for (const key of ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"]) if (s && key in s) names.push(key);
	if (s?.forceLoginMethod === "console") names.push("forceLoginMethod=console");
	return names;
}

export function validateManifest(m) {
	const errs = [];
	if (m?.schema !== MANIFEST_SCHEMA) errs.push(`schema must be ${MANIFEST_SCHEMA}`);
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(m?.run_id ?? "")) errs.push("run_id: letters, digits, . _ -");
	if (typeof m?.participant?.model !== "string" || !m.participant.model) errs.push("participant.model: required exact model id");
	if (!EFFORTS.includes(m?.participant?.effort)) errs.push(`participant.effort: one of ${EFFORTS.join("|")} ('default' passes no --effort)`);
	if (typeof m?.task?.prompt !== "string" || !m.task.prompt) errs.push("task.prompt: required");
	const cls = m?.billing?.allowed_classes;
	if (!Array.isArray(cls) || !cls.length || cls.some((c) => c !== "subscription")) errs.push('billing.allowed_classes: ["subscription"] only; this adapter never uses an API or metered route');
	const c = m?.claude ?? {};
	if (c.args !== undefined) {
		if (!Array.isArray(c.args) || c.args.some((a) => typeof a !== "string" || a.includes("\0"))) errs.push("claude.args: array of strings");
		else for (const a of c.args) { const why = refusedReason(a); if (why) errs.push(`claude.args: ${a} is refused (${why})`); }
	}
	if (c.settings !== undefined && (typeof c.settings !== "object" || c.settings === null || Array.isArray(c.settings))) errs.push("claude.settings: object");
	else {
		if (c.settings && "hooks" in c.settings) errs.push("claude.settings: hooks are owned by the harness (notification-only); declare none");
		const route = routeKeys(c.settings);
		if (route.length) errs.push(`claude.settings: ${route.join(", ")} would set a non-subscription route`);
	}
	const k = m?.continues;
	if (k !== undefined && !(typeof k?.run_id === "string" && typeof k.bundle === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(k.session_id ?? "") && /^[0-9a-f]{64}$/.test(k.seal_sha256 ?? ""))) errs.push("continues: {run_id, bundle, session_id (uuid), seal_sha256}");
	if (c.binary !== undefined && typeof c.binary !== "string") errs.push("claude.binary: path string");
	for (const key of ["hooks", "partial_messages", "raw_api_bodies"]) if (c.capture?.[key] !== undefined && typeof c.capture[key] !== "boolean") errs.push(`claude.capture.${key}: boolean`);
	errs.push(...validateLimits(m), ...validateDataUse(m));
	return errs;
}

function sha256File(p) {
	const h = createHash("sha256");
	const fd = openSync(p, "r");
	const buf = Buffer.alloc(1 << 20);
	let n;
	let bytes = 0;
	try {
		while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
			h.update(buf.subarray(0, n));
			bytes += n;
		}
	} finally {
		closeSync(fd);
	}
	return { sha256: h.digest("hex"), bytes };
}
function walkFiles(dir, skip = () => false) {
	const out = [];
	const walk = (d) => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = join(d, e.name);
			const rel = relative(dir, p);
			if (skip(rel)) continue;
			if (e.isSymbolicLink()) out.push({ path: rel, symlink: readlinkSync(p) });
			else if (e.isDirectory()) walk(p);
			else if (e.isFile()) out.push({ path: rel, bytes: statSync(p).size, sha256: sha256File(p).sha256 });
		}
	};
	if (existsSync(dir)) walk(dir);
	return out;
}
/** Folders 0700, files 0600. Links are left alone, so nothing outside is touched. */
export function privatize(dir) {
	chmodSync(dir, 0o700);
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (e.isDirectory()) privatize(join(dir, e.name));
		else if (e.isFile()) chmodSync(join(dir, e.name), 0o600);
	}
}
/** The controller's own files after the run: a link the participant planted under the name is removed, never written through. */
function put(path, value) {
	rmSync(path, { force: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}
/** Links are copied as links and no file is followed; pipes and sockets are left behind and named. */
function copyWork(from, to) {
	const left = [];
	rmSync(to, { recursive: true, force: true });
	cpSync(from, to, {
		recursive: true,
		verbatimSymlinks: true,
		filter: (src) => {
			const s = lstatSync(src);
			const ok = s.isFile() || s.isDirectory() || s.isSymbolicLink();
			if (!ok) left.push(relative(from, src));
			return ok;
		},
	});
	return left;
}
const treeHash = (dir, skip) => sha256(walkFiles(dir, skip).map((f) => `${f.path}\0${f.sha256 ?? f.symlink}\n`).join(""));

function findBinary(claudeBin, env) {
	const cand = claudeBin ?? "claude";
	const dirs = cand.includes("/") ? [""] : (env.PATH ?? "").split(delimiter).filter(Boolean);
	for (const d of dirs) {
		const p = d ? join(d, cand) : cand;
		try {
			accessSync(p, constants.X_OK);
			if (statSync(p).isFile()) return resolve(p);
		} catch {}
	}
	return null;
}

/** Sign-in facts: presence and shape only. A value is read into memory for the shape test and is never kept, logged or recorded. */
export function signInFacts(env) {
	const tok = env.CLAUDE_CODE_OAUTH_TOKEN;
	const out = { env_token_present: !!tok, env_token_class: tok ? credentialClass(tok).cls : null, stored_login: { present: false, shape_ok: false }, path: null };
	const cfg = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : null);
	const file = cfg ? join(cfg, ".credentials.json") : null;
	try {
		if (file && lstatSync(file).isFile()) {
			out.stored_login.present = true;
			const o = JSON.parse(readFileSync(file, "utf8"))?.claudeAiOauth;
			if (o && typeof o === "object") {
				out.stored_login = { present: true, shape_ok: typeof o.accessToken === "string" && o.accessToken.length > 0, has_refresh_token: typeof o.refreshToken === "string", scopes: Array.isArray(o.scopes) && o.scopes.every((x) => typeof x === "string" && x.length <= 80) ? [...o.scopes].sort() : null };
				if (typeof o.subscriptionType === "string") out.subscription_type = /^[a-z_]{2,24}$/.test(o.subscriptionType) ? o.subscriptionType : "unrecognized";
			}
		}
	} catch {
		out.stored_login.unreadable = true;
	}
	const apiShaped = /api-key|^sk-prefixed-key$/.test(out.env_token_class ?? "");
	out.path = tok && !apiShaped ? "env_oauth_token" : out.stored_login.shape_ok ? "stored_login_file" : null;
	out.config_dir_is_default = !env.CLAUDE_CONFIG_DIR;
	return out;
}

const configDir = (env) => env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : null);

/** A settings file that is there but cannot be read could hold a route: that is not the same as no file. */
function userSettingsRoute(env) {
	const cfg = configDir(env);
	if (!cfg) return { names: [] };
	try {
		const s = JSON.parse(readFileSync(join(cfg, "settings.json"), "utf8"));
		if (!s || typeof s !== "object" || Array.isArray(s)) return { unreadable: true };
		return { names: routeKeys(s) };
	} catch (e) {
		return e.code === "ENOENT" ? { names: [] } : { unreadable: true };
	}
}

/** The sign-in values, for the seal's secret scan only: held in memory, never written. */
function signInValues(env) {
	const found = [["env_oauth_token", env.CLAUDE_CODE_OAUTH_TOKEN]];
	try {
		const o = JSON.parse(readFileSync(join(configDir(env), ".credentials.json"), "utf8")).claudeAiOauth;
		found.push(["stored_access_token", o.accessToken], ["stored_refresh_token", o.refreshToken]);
	} catch {}
	return found.filter(([, v]) => typeof v === "string").map(([name, value]) => ({ name, value }));
}

const within = (dir, p) => p === dir || p.startsWith(dir + sep);

/** The run being continued: its seal is the one named, the session is its own, and its bundle will not be written to. */
function earlierRun(manifest) {
	const c = manifest.continues;
	const bundle = resolve(c.bundle);
	try {
		const v = verifySeal(bundle);
		if (!v.ok || v.seal_sha256 !== c.seal_sha256) return { problem: "the earlier bundle's seal is not the one named, or it no longer holds" };
		const launch = JSON.parse(readFileSync(join(bundle, "launch.json"), "utf8"));
		if (launch.session_id !== c.session_id) return { problem: "session_id is not the earlier run's session" };
		if (JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")).run_id !== c.run_id) return { problem: "run_id is not the earlier bundle's run" };
		const workdir = resolve(manifest.task.workdir ?? launch.cwd);
		if (!existsSync(workdir)) return { problem: "the earlier work folder is gone" };
		if (within(realpathSync(bundle), realpathSync(workdir))) return { problem: "the work folder lies inside the earlier bundle, which must stay unchanged" };
		return { workdir };
	} catch {
		return { problem: "the earlier bundle cannot be read" };
	}
}

export function preflight(manifest, { env = process.env, claudeBin } = {}) {
	const checks = [];
	const add = (id, ok, detail) => checks.push({ id, ok, detail });
	checks.push(dataUseCheck(manifest, ROUTE_TRAINING));
	const bin = findBinary(claudeBin ?? manifest.claude?.binary, env);
	add("claude.binary", !!bin, bin ? "executable found" : "no executable claude found (pass --claude-bin or put claude on PATH)");
	const signin = signInFacts(env);
	add("signin.present", signin.path !== null, signin.path ? `permitted sign-in path: ${signin.path}` : "no_permitted_sign_in: neither an OAuth subscription token in CLAUDE_CODE_OAUTH_TOKEN nor a stored claude.ai login (.credentials.json with claudeAiOauth) is present for this user. Refusing: no API key or other paid route is substituted.");
	const user = userSettingsRoute(env);
	add("settings.no_route_override", user.names?.length === 0, user.unreadable ? "user settings.json is there but cannot be read or is not a JSON object, so a route override cannot be ruled out" : user.names.length ? `user settings set a non-subscription route: ${user.names.join(", ")}` : "user settings define no API, gateway or cloud-provider route");
	const earlier = manifest.continues ? earlierRun(manifest) : null;
	if (earlier) add("continues.earlier_run", !earlier.problem, earlier.problem ?? "the earlier bundle's seal and session are the ones named");
	const forwarded = FORWARD.filter((n) => env[n]).concat(SIGNIN_ENV.filter((n) => env[n] && signin.path === "env_oauth_token"));
	const withheld = Object.keys(env).filter((n) => !forwarded.includes(n) && WITHHELD_RE.test(n)).sort();
	return { ok: checks.every((c) => c.ok), earlier_workdir: earlier?.workdir ?? null, checks, data_use: dataUseFacts(manifest, ROUTE_TRAINING), signin, binary_path: bin, env_forwarded_names: forwarded.sort(), env_withheld_names: withheld, env_other_withheld_count: Object.keys(env).filter((n) => !forwarded.includes(n) && !WITHHELD_RE.test(n)).length };
}

function findTranscript({ env, sid, workdir, hooksLog }) {
	const cfg = env.CLAUDE_CONFIG_DIR || join(env.HOME, ".claude");
	const proj = join(realpathSync(cfg), "projects");
	const fromHook = existsSync(hooksLog) ? hookFacts(parseJsonl(readFileSync(hooksLog, "utf8")).lines).transcriptPath : null;
	// Claude shortens project folder names over 200 characters, so the computed path can miss: the session id is unique, search for it last.
	const search = () => readdirSync(proj).map((d) => join(proj, d, `${sid}.jsonl`)).find((p) => existsSync(p));
	for (const [source, get] of [["hook", () => fromHook], ["computed", () => join(proj, realpathSync(workdir).replace(/[^A-Za-z0-9]/g, "-"), `${sid}.jsonl`)], ["searched", search]]) {
		try {
			const p = get();
			if (!p || lstatSync(p).isSymbolicLink() || !lstatSync(p).isFile()) continue;
			const real = realpathSync(p);
			if (real.startsWith(proj + sep) && real.endsWith(`${sep}${sid}.jsonl`)) return { source, path: real, under_projects: relative(proj, real) };
		} catch {}
	}
	return null;
}

/** One run. Whatever happens after the result directory exists, it ends with harness-run-status.json (written last, atomically). */
export async function runManifest(manifest, opts = {}) {
	// childStartedAt/childEndedAt: the child's start and close only (see README, Timing); null while no child has run
	const ctx = { childStartedAt: null, childEndedAt: null, out: null, childExit: null, statusWritten: false };
	try {
		return await inner(manifest, opts, ctx);
	} catch (e) {
		ctx.offStop?.();
		if (ctx.out && !ctx.statusWritten) {
			try {
				rmSync(join(ctx.out, `.${STATUS_FILE}.tmp`), { force: true });
				writeStatusAtomic(ctx.out, { ...buildClaudeStatus({ runId: manifest.run_id, record: null, collection: "failed", evidenceSealed: false, childExit: ctx.childExit, childExitKnown: true, startedAt: ctx.childStartedAt, endedAt: ctx.childEndedAt }), state: ctx.childExit ? "partial" : "infra_failed", outcome: "unknown", audit: null });
			} catch {}
		}
		throw e;
	}
}

async function inner(manifest, opts, ctx) {
	const errs = validateManifest(manifest);
	if (errs.length) throw new Error(`invalid manifest:\n  ${errs.join("\n  ")}`);
	const env = opts.env ?? process.env;
	const outRoot = resolve(opts.outRoot ?? evidenceRoot(env));
	const out = join(outRoot, manifest.run_id);
	if (existsSync(out)) throw new Error(`evidence directory already exists (runs are write-once): ${out}`);
	mkdirSync(outRoot, { recursive: true, mode: 0o700 });
	mkdirSync(out, { mode: 0o700 });
	ctx.out = out;
	const C = manifest.claude ?? {};
	const capture = { hooks: true, partial_messages: false, raw_api_bodies: false, ...(C.capture ?? {}) };
	const rusage = manifest.instrumentation?.rusage !== false;
	const ctl = new ChainLog(join(out, "controller.chain.jsonl"));
	const t0 = performance.now();
	const rel = () => Math.round((performance.now() - t0) * 1000) / 1000;
	writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	ctl.append({
		kind: "run_start", run_id: manifest.run_id, manifest_sha256: sha256(canonical(manifest)), controller: processMark(), ...(manifest.continues && { continues: manifest.continues }),
		harness: { name: "claude-code", version: HARNESS_VERSION, tree_sha256: treeHash(ROOT, (r) => r.startsWith("test") || r.startsWith("out")), pi_lib_tree_sha256: treeHash(PI_LIB) },
		runtime: { node: process.version, os: { platform: os.platform(), release: os.release(), arch: os.arch() }, cpu_model: os.cpus()[0]?.model ?? null, logical_cpus: os.cpus().length, mem_total_bytes: os.totalmem() },
		policy: "official claude binary, one non-interactive invocation, prompt unchanged on stdin, passive observation, subscription sign-in only, no proxy or interception, no default wall limit",
	});
	const result = { run_id: manifest.run_id, out, status: null };
	const issues = [];
	let tailPartial = false;
	let childExit = null;
	let childExitKnown = true;
	let stdoutBytes = 0;
	let transcriptFound = false;
	let recv = null;
	let secrets = [];
	const finalize = (status, extra = {}) => {
		ctl.append({ kind: "run_end", status, t_rel_ms: rel(), ...extra });
		ctl.close();
		const raw = ["claude-stream.jsonl", "claude-stderr.txt", "claude-hooks.jsonl", "claude-transcript/", "otel-raw/"].filter((f) => existsSync(join(out, f)));
		if (raw.length) put(join(out, "RAW-EVIDENCE.json"), { schema: "faro.claude-code.raw-evidence/v1", redacted: false, sanitised: false, files: raw, may_contain: ["the full prompt", "model output", "tool inputs and results (file contents, command output)", "values a tool printed from its environment", "absolute paths of the run's user"], note: "Raw native evidence, kept exactly as Claude Code and the hooks produced it. Nothing was redacted inside the run. Do not publish; make any sanitised copy outside this directory. The seal's secret scan is a tripwire, not a redaction." });
		const record = buildClaudeRecord(out);
		put(join(out, "run-record.json"), record);
		const a = auditClaude(out);
		put(join(out, "audit.json"), a);
		const transcriptMissing = status === "exited" || status === "interrupted" ? !transcriptFound && record.outcome.model_ran : !transcriptFound && record.outcome.model_ran && status !== "refused";
		if (transcriptMissing) issues.push("transcript not collected");
		const collection = issues.length || tailPartial ? "partial" : "complete";
		const built = buildClaudeStatus({ runId: manifest.run_id, record, collection, evidenceSealed: false, childExit, childExitKnown, exitFact: { stdout_bytes: stdoutBytes }, startedAt: ctx.childStartedAt, endedAt: ctx.childEndedAt, extraUnknown: transcriptMissing ? ["transcript"] : [] });
		const outcome = outcomeOf(built.state, record.status);
		privatize(out);
		const s = seal(out, { extraValues: secrets, heads: headsOf({ "controller.chain.jsonl": ctl, ...(recv && { [EVENTS_CHAIN]: recv }) }), terminal: { state: built.state, outcome, collection, child_exit: childExit, audit: a.verdict } });
		const terminal = { ...built, evidence_sealed: s.sealed, outcome, audit: a.verdict, seal_sha256: s.seal_sha256 };
		rmSync(join(out, `.${STATUS_FILE}.tmp`), { force: true });
		writeStatusAtomic(out, terminal);
		ctx.statusWritten = true;
		privatize(out);
		appendAnchor(opts.anchorLog ?? join(outRoot, "anchors.jsonl"), { run_id: manifest.run_id, seal_sha256: s.seal_sha256, controller_head: ctl.prev });
		Object.assign(result, { state: terminal.state, status: record.status, outcome, audit: a.verdict, findings: a.findings.filter((f) => f.severity !== "info").map((f) => `${f.severity}:${f.id}`), sealed: s.sealed, seal_sha256: s.seal_sha256 });
		return result;
	};

	// ---------------------------------------------------------------- preflight
	const pf = preflight(manifest, { env, claudeBin: opts.claudeBin });
	ctl.append({ kind: "preflight", ok: pf.ok, checks: pf.checks, data_use: pf.data_use, signin: pf.signin, env_forwarded_names: pf.env_forwarded_names, env_withheld_names: pf.env_withheld_names, env_other_withheld_count: pf.env_other_withheld_count });
	if (!pf.ok) {
		const r = finalize("refused", { reason: "preflight", failed: pf.checks.filter((c) => !c.ok).map((c) => c.id) });
		r.refusal = pf.checks.filter((c) => !c.ok).map(({ id, detail }) => ({ id, detail }));
		return r;
	}

	// ---------------------------------------------------------------- working directory, hooks, settings
	// outside the bundle unless the caller names a folder: the participant's tools do not start next to the evidence
	const continued = manifest.continues;
	const workdir = pf.earlier_workdir ?? resolve(manifest.task.workdir ?? `${out}.work`);
	if (!continued && existsSync(workdir) && readdirSync(workdir).length) throw new Error(`task.workdir must be absent or empty: ${workdir}`);
	mkdirSync(workdir, { recursive: true });
	const claudeMd = (dir) => {
		const file = join(dir, "CLAUDE.md");
		if (!existsSync(file)) return { present: false, sha256: null };
		try {
			return { present: true, sha256: sha256File(file).sha256 };
		} catch {
			return { present: true, sha256: null };
		}
	};
	const loadedDocs = { user: configDir(env) ? claudeMd(configDir(env)) : null, work: claudeMd(workdir) };
	if (!continued && manifest.task.workdir_template) cpSync(resolve(opts.manifestDir ?? ".", manifest.task.workdir_template), workdir, { recursive: true });
	const workBefore = walkFiles(workdir);
	const hooksLog = join(out, HOOKS);
	const settingsPath = join(out, "claude-run-settings.json");
	const hooksOn = capture.hooks && C.settings?.disableAllHooks !== true;
	const hookScript = join(HERE, "hook-log.mjs");
	if (hooksOn && [process.execPath, hookScript, hooksLog].some((p) => /["\\$`\n]/.test(p))) throw new Error("hook paths contain a shell-special character");
	const settings = { ...(C.settings ?? {}) };
	if (hooksOn) {
		const command = `"${process.execPath}" "${hookScript}" "${hooksLog}"`;
		settings.hooks = Object.fromEntries(HOOK_EVENTS.map((e) => [e, [{ hooks: [{ type: "command", command, async: true }] }]]));
		writeFileSync(hooksLog, "");
	}
	const useSettings = hooksOn || C.settings !== undefined;
	if (useSettings) writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

	// ---------------------------------------------------------------- launch
	const sid = continued?.session_id ?? randomUUID();
	const bin = pf.binary_path;
	const binHash = sha256File(realpathSync(bin));
	const args = ["-p", "--output-format", "stream-json", "--verbose", continued ? "--resume" : "--session-id", sid, "--model", manifest.participant.model, ...(manifest.participant.effort === "default" ? [] : ["--effort", manifest.participant.effort]), ...(capture.partial_messages ? ["--include-partial-messages"] : []), ...(useSettings ? ["--settings", settingsPath] : []), ...(C.args ?? [])];
	const childEnv = {};
	for (const n of pf.env_forwarded_names) childEnv[n] = env[n];
	if (capture.raw_api_bodies) {
		childEnv.CLAUDE_CODE_ENABLE_TELEMETRY = "1";
		childEnv.OTEL_LOG_RAW_API_BODIES = `file:${join(out, "otel-raw")}`;
	}
	const prompt = manifest.task.prompt;
	const launch = {
		schema: "faro.claude-code.launch/v1",
		argv: [bin, ...args],
		session_id: sid,
		...(continued && { continues: continued }),
		claude_md: loadedDocs,
		binary: { path: bin, realpath: realpathSync(bin), ...binHash },
		stdin: { mode: "prompt text as given, nothing added, no newline appended", bytes: Buffer.byteLength(prompt), prompt_sha256: sha256(prompt), prompt_trimmed_sha256: sha256(prompt.trimEnd()) },
		rusage_wrapper: rusage,
		env_names: Object.keys(childEnv).sort(),
		env_withheld_names: pf.env_withheld_names,
		env_note: "the participant receives ONLY the variables named above; nothing else from the controller environment, and no FARO_* variable",
		credentials: { file_delivery: false, copied: false, linked: false, sign_in_path: pf.signin.path, note: "the sign-in already present for the run's user is used where it is" },
		cwd: workdir,
		hooks: { enabled: hooksOn, events: hooksOn ? HOOK_EVENTS : [], async: true, notification_only: true, settings_file: useSettings ? "claude-run-settings.json" : null, settings_sha256: useSettings ? sha256File(settingsPath).sha256 : null, log: hooksOn ? HOOKS : null },
		capture,
		declared_args: C.args ?? [],
		declared_settings: C.settings ?? null,
		workdir_before: workBefore,
	};
	writeFileSync(join(out, "launch.json"), `${JSON.stringify(launch, null, 2)}\n`);
	ctl.append({ kind: "credential_delivery", mechanism: "sign-in used in place; only the named variable, if any, is forwarded to this one child", env_names: SIGNIN_ENV.filter((n) => n in childEnv), present: Object.fromEntries(SIGNIN_ENV.map((n) => [n, !!env[n]])), stored_login_in_place: pf.signin.stored_login.present, file_delivery: false });
	ctl.append({ kind: "launch", launch_sha256: sha256File(join(out, "launch.json")).sha256, argv_len: args.length + 1, env_names: launch.env_names });

	// ---------------------------------------------------------------- spawn
	secrets = signInValues(env);
	recv = new ChainLog(join(out, EVENTS_CHAIN));
	const receipts = new Receipts(recv, {
		file: STREAM,
		src: "claude-stream",
		rel,
		annotate: (head) => {
			const m = /^\{"type":"([a-z_]+)"(?:,"subtype":"([a-z_]+)")?/.exec(head.toString("utf8"));
			return { type: m?.[1] ?? null, subtype: m?.[2] ?? null };
		},
	});
	const stdoutFile = createWriteStream(join(out, STREAM));
	const stderrFile = createWriteStream(join(out, STDERR));
	const cmd = rusage ? ["python3", join(PI_LIB, "rusage_exec.py"), "3", "--", bin, ...args] : [bin, ...args];
	const tSpawn = rel();
	const cpu0 = process.cpuUsage();
	ctx.childStartedAt = new Date().toISOString();
	const child = spawn(cmd[0], cmd.slice(1), { cwd: workdir, env: rusage ? { ...childEnv, PYTHONCOERCECLOCALE: "0" } : childEnv, stdio: rusage ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"] });
	ctl.append({ kind: "spawn", t_rel_ms: tSpawn, wrapper_pid: child.pid ?? null, ...(child.pid && { child: processMark(child.pid) }), error: child.pid ? null : "spawn failed" });
	child.stdin.on("error", () => {}); // the child may exit without reading its prompt
	child.stdin.end(prompt);

	let claudePid = rusage ? null : child.pid;
	let ru = null;
	let firstStdoutMs = null;
	let interrupted = null;
	let killTimer = null;
	const sendSignal = (signal, reason) => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		interrupted = interrupted ?? { reason, signal, t_rel_ms: rel() };
		ctl.append({ kind: "signal_sent", signal, reason, t_rel_ms: rel() });
		try {
			if (signal === "SIGKILL" && claudePid && claudePid !== child.pid) process.kill(claudePid, "SIGKILL");
			else child.kill(signal);
		} catch {}
		killTimer ??= setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				ctl.append({ kind: "signal_sent", signal: "SIGKILL", reason: "no exit within grace period", t_rel_ms: rel() });
				try {
					process.kill(claudePid ?? child.pid, "SIGKILL");
				} catch {}
			}
		}, manifest.limits?.kill_grace_ms ?? 5000);
	};
	// streaming: bytes go to the file as they arrive; a slow disk pauses the pipe. Only the current line's hash state and first bytes are held.
	const pipeTo = (dst, src, d) => {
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
		if (firstStdoutMs === null) firstStdoutMs = rel();
		stdoutBytes += d.length;
		pipeTo(stdoutFile, child.stdout, d);
		receipts.push(d);
	});
	child.stderr.on("data", (d) => pipeTo(stderrFile, child.stderr, d));
	let ruBuf = "";
	child.stdio[3]?.on("data", (d) => {
		ruBuf += d.toString("utf8");
		for (const line of ruBuf.split("\n").slice(0, -1)) {
			try {
				const j = JSON.parse(line);
				if (j.pid && !claudePid) {
					claudePid = j.pid;
					ctl.append({ kind: "claude_pid", pid: j.pid, t_rel_ms: rel() });
				} else if (j.rusage) ru = j;
			} catch {}
		}
		ruBuf = ruBuf.slice(ruBuf.lastIndexOf("\n") + 1);
	});
	child.stdio[3]?.on("error", () => {});
	// No default wall limit: only a limit the manifest sets.
	const wallLimit = wallLimitMs(manifest);
	const wallTimer = wallLimit === null ? null : setTimeout(() => sendSignal("SIGTERM", `limits.wall_ms=${wallLimit} exceeded`), wallLimit);
	ctx.offStop = onStop(() => sendSignal("SIGTERM", "the controller was asked to stop"));
	child.once("exit", (code, signal) => ctl.append({ kind: "child_exit_event", t_rel_ms: rel(), code, signal, note: "process exited; pipes are drained until close" }));
	const exit = await new Promise((res) => {
		let done = false;
		const fin = (code, signal, error) => {
			if (!done) {
				done = true;
				res({ code, signal, error: error ? String(error.message ?? error) : null });
			}
		};
		child.once("error", (e) => fin(null, null, e));
		child.once("close", (code, signal) => fin(code, signal, null));
	});
	const tExit = rel();
	ctx.childEndedAt = new Date().toISOString();
	if (ru?.started_unix) [ctx.childStartedAt, ctx.childEndedAt] = [0, ru.wall_ms].map((ms) => new Date(ru.started_unix * 1000 + ms).toISOString()); // the wrapper's own start and end are not the child's
	if (claudePid && claudePid !== child.pid) {
		try {
			process.kill(claudePid, 0);
			process.kill(claudePid, "SIGKILL");
			ctl.append({ kind: "orphan_killed", pid: claudePid, t_rel_ms: rel(), note: "claude outlived its accounting wrapper and was killed by the controller" });
		} catch {}
	}
	clearTimeout(wallTimer);
	clearTimeout(killTimer);
	// close has fired, so every byte is in: what is still open is a line the child never finished. It stays in the file; the run is partial.
	const received = receipts.end();
	tailPartial = received.partial;
	await new Promise((r) => stdoutFile.end(r));
	await new Promise((r) => stderrFile.end(r));
	recv.close();
	ctl.append({
		kind: "exit", t_rel_ms: tExit, wall_ms_controller: Math.round((tExit - tSpawn) * 1000) / 1000, wrapper_exit_code: exit.code, wrapper_signal: exit.signal, spawn_error: exit.error,
		participant: ru ?? null,
		rusage_note: ru ? "wait4(2) accounting for claude and all reaped descendants" : rusage ? "wrapper produced no accounting record (it was killed or failed)" : "rusage wrapper disabled for this run",
		controller_cpu_ms: (() => { const c = process.cpuUsage(cpu0); return { user: Math.round(c.user / 10) / 100, system: Math.round(c.system / 10) / 100, note: "CPU spent by the controller while claude ran (receipt chaining); not part of claude's accounting" }; })(),
		stdout_bytes: stdoutBytes, stdout_first_byte_ms: firstStdoutMs === null ? null : Math.round((firstStdoutMs - tSpawn) * 1000) / 1000,
		claude_stream_events: received.lines, stdout_trailing_partial_line: tailPartial, stream_issues: issues, interrupted,
	});

	// ---------------------------------------------------------------- collect the native transcript (a copy of one file; never the config dir)
	try {
		const t = findTranscript({ env, sid, workdir, hooksLog });
		if (t) {
			mkdirSync(join(out, "claude-transcript"));
			copyFileSync(t.path, join(out, "claude-transcript", `${sid}.jsonl`));
			transcriptFound = true;
			ctl.append({ kind: "transcript_collected", ...(continued && { scope: "whole session, earlier runs included" }), source: t.source, under_projects: t.under_projects, ...sha256File(join(out, "claude-transcript", `${sid}.jsonl`)) });
		} else ctl.append({ kind: "transcript_not_found", note: "no regular transcript file for this session id under the config directory's projects folder" });
	} catch (e) {
		ctl.append({ kind: "transcript_not_found", error: String(e?.message ?? e).slice(0, 200) });
	}
	ctl.append({ kind: "workdir_after", files: walkFiles(workdir, (r) => r.startsWith(".git/") || r === ".git") });
	if (!manifest.task.workdir) {
		try {
			const left = copyWork(workdir, join(out, "work"));
			if (left.length) ctl.append({ kind: "workdir_not_copied", paths: left, note: "not a file, folder or link" });
		} catch (e) {
			issues.push("work folder not copied");
			ctl.append({ kind: "workdir_copy_failed", error: String(e?.message ?? e).slice(0, 200) });
		}
	}
	const status = exit.error ? "failed_to_start" : interrupted ? "interrupted" : "exited";
	childExitKnown = !!exit.error || !!ru || !rusage;
	childExit = exit.error || !childExitKnown ? null : { code: ru ? ru.exit_code : exit.code, signal: ru ? ru.term_signal : exit.signal };
	ctx.childExit = childExit;
	secrets = [...secrets, ...signInValues(env)]; // claude may have refreshed the sign-in while it ran
	const done = finalize(status, { claude_exit_code: ru ? ru.exit_code : rusage ? null : exit.code, claude_term_signal: ru ? ru.term_signal : rusage ? null : exit.signal });
	ctx.offStop();
	return done;
}
