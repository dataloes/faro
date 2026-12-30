// FARO-Pi runner: the controller side of one experimental run.
//   manifest (intended configuration)  ->  preflight policy  ->  isolated Pi launch  ->  evidence bundle  ->  seal
// The runner never copies, links, logs or records a credential value. Hosted credentials reach Pi only as per-run
// environment variables named by the route (route.env_allow); the record carries variable NAMES and a presence flag.
// auth.json is inspected only for its *shape* ({provider: type}) and is never placed where Pi or its tools can read it.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { ChainLog, canonical, sha256 } from "./chainlog.mjs";
import { startTap } from "./tap.mjs";
import { collectLocalModelFacts } from "./local.mjs";
import { buildRunRecord } from "./record.mjs";
import { audit } from "./audit.mjs";
import { appendAnchor, seal, verifySeal } from "./seal.mjs";
import { headsOf, Receipts } from "./custody.mjs";
import { evidenceRoot, onStop, processMark } from "./process.mjs";
import { reduceEvent } from "./reduce-events.mjs";
import { dataUseCheck, dataUseFacts, validateDataUse } from "./data-use.mjs";
import { credentialClass, SECRET_NAME } from "./redact.mjs";
import { validatePiModels } from "./pi-models.mjs";
import { buildRunStatus, classifyState, outcomeOf, validateLimits, wallLimitMs, writeStatusAtomic } from "./run-status.mjs";

export const HARNESS_VERSION = "0.1.0";
const HERE = dirname(fileURLToPath(import.meta.url));
export const HARNESS_ROOT = resolve(HERE, "..");
export const REPO_ROOT = HARNESS_ROOT; // harness/pi is self-contained: extensions/ lives beside lib/
export const MOCK_SERVE = join(HARNESS_ROOT, "..", "mock", "serve.py");
const ROUTES = JSON.parse(readFileSync(join(HARNESS_ROOT, "routes", "routes.json"), "utf8"));
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const ENV_ALWAYS = ["PATH", "LANG", "LC_ALL", "TZ", "TERM"];
const PROXY_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

export function loadRoutes() {
	return ROUTES;
}

function sha256File(p) {
	return sha256(readFileSync(p));
}
/** Deterministic hash of a directory tree: sha256 over sorted "relpath\0sha256\n" lines. */
export function treeHash(dir, { exclude = () => false } = {}) {
	const lines = [];
	const walk = (d) => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = join(d, e.name);
			const rel = relative(dir, p);
			if (exclude(rel)) continue;
			if (e.isSymbolicLink()) lines.push(`${rel}\0symlink:${readlinkSync(p)}\n`);
			else if (e.isDirectory()) walk(p);
			else if (e.isFile()) lines.push(`${rel}\0${sha256File(p)}\n`);
		}
	};
	if (!existsSync(dir)) return null;
	walk(dir);
	return { files: lines.length, sha256: sha256(lines.join("")) };
}
export function listTree(dir) {
	const out = [];
	const walk = (d) => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = join(d, e.name);
			if (e.isSymbolicLink()) out.push({ path: relative(dir, p), symlink: readlinkSync(p) });
			else if (e.isDirectory()) walk(p);
			else if (e.isFile()) out.push({ path: relative(dir, p), bytes: statSync(p).size, sha256: sha256File(p) });
		}
	};
	if (existsSync(dir)) walk(dir);
	return out;
}

/** Evidence is its owner's alone: folders 0700, files 0600. Links are left as they are. */
export function privatise(path) {
	const s = lstatSync(path, { throwIfNoEntry: false });
	if (!s || s.isSymbolicLink()) return;
	chmodSync(path, s.isDirectory() ? 0o700 : 0o600);
	if (s.isDirectory()) for (const name of readdirSync(path)) privatise(join(path, name));
}

/** Copy the participant's work folder into the bundle: links as links, nothing followed, pipes and sockets left out. */
export function keepWork(from, bundle) {
	if (!lstatSync(from, { throwIfNoEntry: false })?.isDirectory()) throw new Error("the work folder is no longer a folder");
	const to = join(bundle, "work");
	rmSync(to, { recursive: true, force: true }); // anything already there was not put there by the controller
	cpSync(from, to, {
		recursive: true,
		verbatimSymlinks: true,
		filter: (p) => {
			const s = lstatSync(p);
			return s.isFile() || s.isDirectory() || s.isSymbolicLink();
		},
	});
}

/** A file the participant cannot have pointed elsewhere: whatever holds the name is removed first. */
function writeNew(path, value) {
	rmSync(path, { recursive: true, force: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}

/** Why the earlier run cannot be continued, or null. */
function continuesProblem(manifest, manifestDir) {
	const c = manifest.continues;
	const bundle = resolve(manifestDir ?? ".", c.bundle);
	try {
		const v = verifySeal(bundle);
		if (v.seal_sha256 !== c.seal_sha256) return "the earlier bundle's seal hash is not the one the manifest names";
		if (!v.ok) return `the earlier bundle does not verify: ${v.problems[0]}`;
		if (manifest.instrumentation?.native_content === "drop") return "private-data mode keeps no session, so nothing can be continued";
		if (!readdirSync(join(bundle, "session")).some((f) => f.endsWith(".jsonl"))) return "the earlier bundle keeps no session";
		return null;
	} catch (e) {
		return `the earlier bundle cannot be read: ${e.code ?? e.message}`;
	}
}

/** Pi continues only a session recorded for the folder it runs in, so the COPY is pointed at this run's folder. */
function copySession(from, to, cwd) {
	cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
	for (const e of readdirSync(to, { withFileTypes: true })) {
		if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
		const path = join(to, e.name);
		const { atime, mtime } = statSync(path);
		const text = readFileSync(path, "utf8");
		const end = text.indexOf("\n");
		let header;
		try {
			header = JSON.parse(text.slice(0, end));
		} catch {
			continue;
		}
		if (header?.type !== "session") continue;
		chmodSync(path, 0o600);
		writeFileSync(path, JSON.stringify({ ...header, cwd }) + text.slice(end));
		utimesSync(path, atime, mtime); // Pi picks the most recently written session
	}
}

function freePort() {
	return new Promise((res, rej) => {
		const s = net.createServer();
		s.once("error", rej);
		s.listen(0, "127.0.0.1", () => {
			const p = s.address().port;
			s.close(() => res(p));
		});
	});
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Environment facts. All "observed" by the controller on the machine that ran the participant. */
export function runtimeFacts(piHome) {
	const cli = join(piHome, "packages/coding-agent/dist/bundle/cli.js");
	const pkg = (p) => {
		try {
			return JSON.parse(readFileSync(join(piHome, p, "package.json"), "utf8")).version;
		} catch {
			return null;
		}
	};
	const cpu = os.cpus();
	const py = spawnSync("python3", ["-V"], { encoding: "utf8" });
	let git = null;
	try {
		const r = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" });
		if (r.status === 0) git = r.stdout.trim();
	} catch {}
	const tarball = process.env.FARO_PI_SOURCE_TARBALL;
	return {
		harness: {
			version: HARNESS_VERSION,
			git_commit: git,
			tree: treeHash(HARNESS_ROOT, { exclude: (r) => /^(test|out)\//.test(r) }),
			observer_sha256: sha256File(join(REPO_ROOT, "extensions/faro-observer/index.ts")),
		},
		pi: {
			home: piHome,
			cli,
			coding_agent_version: pkg("packages/coding-agent"),
			ai_version: pkg("packages/ai"),
			agent_core_version: pkg("packages/agent"),
			bundle: treeHash(join(piHome, "packages/coding-agent/dist/bundle")),
			// The built-in model catalog is fetched from upstream at BUILD time (models.dev etc.), so two builds of
			// the same source can differ. Its hash is therefore part of the participant's identity.
			model_catalog_data: treeHash(join(piHome, "packages/ai/dist/providers/data")),
			source_tarball_sha256: tarball && existsSync(tarball) ? sha256File(tarball) : null,
			lockfile_sha256: existsSync(join(piHome, "package-lock.json")) ? sha256File(join(piHome, "package-lock.json")) : null,
		},
		node: process.version,
		python: (py.stdout || py.stderr || "").trim() || null,
		os: { platform: os.platform(), release: os.release(), arch: os.arch() },
		hardware: { cpu_model: cpu[0]?.model ?? null, logical_cpus: cpu.length, mem_total_bytes: os.totalmem(), cpu_limit_note: "container CPU quota is not visible via os.cpus(); see cgroup fields", cgroup_cpu_max: readOpt("/sys/fs/cgroup/cpu.max"), cgroup_memory_max: readOpt("/sys/fs/cgroup/memory.max") },
	};
}
function readOpt(p) {
	try {
		return readFileSync(p, "utf8").trim();
	} catch {
		return null;
	}
}

/** Shape of an auth.json: provider -> credential type. Values are never retained. */
export function authShape(path) {
	if (!path || !existsSync(path)) return { present: false, providers: {} };
	try {
		const j = JSON.parse(readFileSync(path, "utf8"));
		const providers = {};
		for (const [k, v] of Object.entries(j)) {
			const type = typeof v?.type === "string" ? v.type : "unknown";
			providers[k] = { type, has_env_block: !!v?.env };
			// Granted OAuth scope NAMES are public vocabulary, not credentials (Pi stores them next to the token).
			if (type === "oauth") providers[k].scopes = Array.isArray(v?.scopes) && v.scopes.every((x) => typeof x === "string" && x.length <= 80) ? [...v.scopes].sort() : null;
}
		return { present: true, providers };
	} catch {
		return { present: true, providers: {}, error: "unparseable" };
	}
}

export function validateManifest(m) {
	const errs = [];
	if (m?.schema !== "faro.pi.manifest/v1") errs.push("schema must be faro.pi.manifest/v1");
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(m?.run_id ?? "")) errs.push("run_id: letters, digits, . _ -");
	const p = m?.participant ?? {};
	if (!ROUTES.routes[p.route]) errs.push(`participant.route: unknown route ${JSON.stringify(p.route)} (known: ${Object.keys(ROUTES.routes).join(", ")})`);
	if (typeof p.model !== "string" || !p.model) errs.push("participant.model: required exact model id (no fuzzy patterns)");
	if (!EFFORTS.includes(p.effort)) errs.push(`participant.effort: one of ${EFFORTS.join("|")}`);
	if (p.effort_policy && !["record", "strict"].includes(p.effort_policy)) errs.push("participant.effort_policy: record|strict");
	if (typeof m?.task?.prompt !== "string" || !m.task.prompt) errs.push("task.prompt: required");
	const allowed = m?.billing?.allowed_classes;
	if (!Array.isArray(allowed) || !allowed.length) errs.push("billing.allowed_classes: required non-empty list");
	else for (const c of allowed) if (!ROUTES.billing_classes[c]) errs.push(`billing.allowed_classes: unknown class ${c}`);
	errs.push(...validateDataUse(m));
	errs.push(...validatePiModels(m, ROUTES.routes[p.route]));
	errs.push(...validateLimits(m));
	const c = m?.continues;
	if (c !== undefined && !(typeof c?.run_id === "string" && typeof c.bundle === "string" && /^[0-9a-f]{64}$/.test(c.seal_sha256 ?? ""))) errs.push("continues: {run_id, bundle, seal_sha256 (64 hex)}");
	return errs;
}

/** Decide whether the run may start. Pure function of manifest + route + credential shape + environment NAMES. */
export function preflight(manifest, { authFile, env = process.env, baseUrl = manifest.endpoint?.base_url, manifestDir } = {}) {
	const route = ROUTES.routes[manifest.participant?.route];
	if (!route) throw new Error(`unknown route ${JSON.stringify(manifest.participant?.route)} (known: ${Object.keys(ROUTES.routes).join(", ")})`);
	const billing = manifest.billing ?? {};
	const cls = billing.class ?? route.billing_class;
	const checks = [];
	const add = (id, ok, detail) => checks.push({ id, ok, detail });

	const refusedByPolicy = route.policy === "blocked" || route.policy === "not-integrated";
	add("route.policy", !refusedByPolicy, route.policy === "blocked" ? `route is blocked by harness policy: ${route.policy_reason}` : route.policy === "not-integrated" ? `route is a provider-native agent loop that this harness does not launch: ${route.policy_reason}` : `route policy: ${route.policy}`);
	if (route.policy === "needs-attestation") {
		const has = (billing.operator_attestations ?? []).includes(route.attestation);
		add("route.attestation", has, has ? `operator attested '${route.attestation}'` : `route requires operator attestation '${route.attestation}' in billing.operator_attestations: ${route.policy_reason}`);
	}
	const classKnownForRoute = cls === route.billing_class || (route.billing_class_alternatives ?? []).includes(cls);
	add("billing.class_matches_route", classKnownForRoute, `declared class '${cls}'; route supports '${[route.billing_class, ...(route.billing_class_alternatives ?? [])].join("', '")}'`);
	add("billing.class_allowed", (billing.allowed_classes ?? []).includes(cls), `class '${cls}' ${(billing.allowed_classes ?? []).includes(cls) ? "is" : "is NOT"} in billing.allowed_classes [${(billing.allowed_classes ?? []).join(", ")}]`);
	if (cls === "metered_api" || cls === "included_api_credits" || cls === "free_allowance") {
		add("billing.spend_authorized", billing.spend_authorized === true, billing.spend_authorized === true ? "manifest authorizes metered spend" : `class '${cls}' can incur charges (directly or once the allowance is exhausted) and billing.spend_authorized is not true`);
	}
	if (route.overage_guard && cls === "subscription") {
		// A plan-funded run can continue on purchased credits / extra usage once the allowance is gone, and no wire
		// field says which pool paid. Either a named operator attests that this cannot happen, or spend is authorized.
		const attested = (billing.operator_attestations ?? []).includes(route.overage_guard);
		const ok = attested || billing.spend_authorized === true;
		add("billing.overage_guard", ok, attested ? `operator attested '${route.overage_guard}'` : billing.spend_authorized === true ? "no overage attestation, but billing.spend_authorized is true: paid continuation is authorized and must be reconciled from the account's usage export" : `subscription route with an overage path (${route.overage_risk ?? "provider may continue on paid credits"}) needs operator attestation '${route.overage_guard}' or billing.spend_authorized: true`);
	}
	if (route.kind === "hosted") {
		const shape = authShape(authFile);
		const have = shape.providers[route.pi_provider]?.type ?? null;
		if (route.credential === "oauth") {
			// Fail closed: Pi reads a sign-in only from its agent directory, and the harness no longer links or copies any
			// auth file there. A route with an OAuth sign-in needs a verified per-run delivery (route.env_allow) first.
			add("credential.delivery", (route.env_allow ?? []).length > 0, (route.env_allow ?? []).length ? `delivered as per-run environment variables [${route.env_allow.join(", ")}]` : `route '${manifest.participant.route}' has no permitted credential delivery: the harness does not place an auth file in an agent directory, and no environment variable is configured for this sign-in`);
			add("credential.type", have === "oauth", have === "oauth" ? `stored credential for '${route.pi_provider}' is type oauth` : `route needs a stored OAuth sign-in for '${route.pi_provider}' (pi auth login ${route.pi_provider}); found ${have ? `type '${have}'` : "none"}. Refusing rather than letting Pi fall back to an API key.`);
			if (have === "oauth" && (route.required_scopes ?? []).length) {
				// "The token authenticates" is not "the plan pays": the provider's grant must name the plan-usage scope.
				const scopes = shape.providers[route.pi_provider]?.scopes ?? null;
				const missing = scopes ? route.required_scopes.filter((x) => !scopes.includes(x)) : route.required_scopes;
				add("credential.scopes", !!scopes && missing.length === 0, !scopes ? `granted scopes are not stored with the '${route.pi_provider}' sign-in, so plan usage cannot be established (required: ${route.required_scopes.join(", ")})` : missing.length ? `granted scopes do not include ${missing.join(", ")}: the token authenticates but plan usage is not granted` : `granted scopes include ${route.required_scopes.join(", ")}`);
			}
		} else {
			const envHave = (route.env_allow ?? []).filter((k) => !!env[k]);
			// A stored key in auth.json is never delivered, so only the route's environment variables count.
			const ok = envHave.length > 0;
			add("credential.type", ok, ok ? `API key present in the controller environment as ${envHave.join(",")} (delivered per run; value not retained)` : `route needs an API key in ${(route.env_allow ?? []).join(" or ") || "an environment variable"} for '${route.pi_provider}'; ${have ? `a stored '${have}' entry in the auth file is never delivered` : "none found"}`);
			// Pi 1.10.0 chooses its Claude-Code-mimicking branch from the TEXT of the key (any key containing
			// "sk-ant-oat": packages/ai/src/api/anthropic-messages.ts:1169-1170,1207), not from the credential type. A
			// subscription token placed in an API-key slot would therefore take the blocked route under an API-key label.
			const classes = envHave.map((k) => ({ where: k, cls: credentialClass(env[k]).cls }));
			const oauthShaped = classes.filter((c) => c.cls === "anthropic-oauth-access-token");
			if (ok) add("credential.class", oauthShaped.length === 0, oauthShaped.length ? `the credential in ${oauthShaped.map((c) => c.where).join(", ")} is shaped like a Claude subscription OAuth token, not an API key: Pi would present as Claude Code and the declared billing class would be wrong` : `credential class check passed for ${classes.map((c) => c.where).join(", ")}`);
		}
		add("credential.no_cross_type_fallback", true, `child environment will contain only [${(route.env_allow ?? []).join(", ") || "no provider key variables"}]; every other provider credential variable is withheld, so Pi cannot fall back to a different credential`);
	}
	checks.push(dataUseCheck(manifest, route.data_use?.training, { kind: route.kind, baseUrl }));
	if (manifest.continues) {
		const why = continuesProblem(manifest, manifestDir);
		add("continues.bundle", !why, why ?? `continues run ${manifest.continues.run_id} from its sealed bundle`);
	}
	return { route_id: manifest.participant.route, billing_class_declared: cls, data_use: dataUseFacts(manifest, route.data_use?.training), ok: checks.every((c) => c.ok), checks };
}

function buildModelsJson(manifest, route, baseUrl) {
	const p = manifest.participant;
	const ep = manifest.endpoint ?? {};
	const reasoning = (ep.reasoning_models ?? []).includes(p.model);
	const model = { id: p.model, ...(reasoning ? { reasoning: true } : {}), ...(ep.thinking_level_map ? { thinkingLevelMap: ep.thinking_level_map } : {}), ...(ep.context_window ? { contextWindow: ep.context_window } : {}), ...(ep.max_tokens ? { maxTokens: ep.max_tokens } : {}) };
	if (ep.compat) model.compat = ep.compat;
	// The placeholder key is a fixed public string so that Pi treats the provider as usable. It is not a secret.
	return { providers: { [route.pi_provider]: { baseUrl, api: route.api, apiKey: "mock-not-a-secret", models: [model] } } };
}

/**
 * One run. Whatever happens after the result directory exists, it ends with harness-run-status.json (see run-status.mjs):
 * the normal path writes it after sealing, a controller error writes a failed-collection one before rethrowing.
 */
export async function runManifest(manifest, opts = {}) {
	// childStartedAt/childEndedAt: the child's start and close only (see README, Timing); null while no child has run
	const ctx = { childStartedAt: null, childEndedAt: null, out: null, childExit: null, cleanup: [], statusWritten: false, stopped: false, stop: null };
	// opt-in (the `run` command): a suite that ran on after Ctrl-C would be worse than one that dies
	const offStop = opts.handleStop
		? onStop(() => {
				ctx.stopped = true;
				ctx.stop?.();
			})
		: null;
	try {
		return await runManifestInner(manifest, opts, ctx);
	} catch (e) {
		for (const fn of ctx.cleanup) {
			try {
				fn();
			} catch {}
		}
		if (ctx.out && !ctx.statusWritten) {
			try {
				writeStatusAtomic(ctx.out, buildRunStatus({ runId: manifest.run_id, record: null, collection: "failed", evidenceSealed: false, childExit: ctx.childExit, startedAt: ctx.childStartedAt, endedAt: ctx.childEndedAt, state: ctx.childExit ? "partial" : "infra_failed", outcome: "unknown", audit: null }));
				privatise(ctx.out);
			} catch {}
		}
		throw e;
	} finally {
		offStop?.();
	}
}

async function runManifestInner(manifest, opts, ctx) {
	const errs = validateManifest(manifest);
	if (errs.length) throw new Error(`invalid manifest:\n  ${errs.join("\n  ")}`);
	const piHome = resolve(opts.piHome ?? process.env.FARO_PI_HOME ?? join(REPO_ROOT, "pi"));
	const env0 = opts.env ?? process.env;
	const outRoot = resolve(opts.outRoot ?? evidenceRoot(env0));
	const out = join(outRoot, manifest.run_id);
	if (existsSync(out)) throw new Error(`evidence directory already exists (runs are write-once): ${out}`);
	mkdirSync(out, { recursive: true, mode: 0o700 });
	ctx.out = out;
	const route = ROUTES.routes[manifest.participant.route];
	const inst = { observer: true, tap: route.tap === "supported", content: "hash", stream: "summary", pi_mode: "json", rusage: true, native_content: "keep", ...(manifest.instrumentation ?? {}) };
	const dropNative = inst.native_content === "drop"; // private data: keep no prompt/tool text from Pi's own stream or session file
	const P = manifest.participant;
	const ctl = new ChainLog(join(out, "controller.chain.jsonl"));
	const t0 = performance.now();
	const rel = () => Math.round((performance.now() - t0) * 1000) / 1000;
	// In private-data mode the stored manifest carries the prompt as hash + size; manifest_sha256 below is of the original.
	const hashText = (t) => ({ redacted: true, sha256: sha256(t), bytes: Buffer.byteLength(t) });
	const storedManifest = dropNative ? { ...manifest, task: { ...manifest.task, prompt: hashText(manifest.task.prompt), ...(manifest.task.append_system_prompt ? { append_system_prompt: hashText(manifest.task.append_system_prompt) } : {}) } } : manifest;
	writeFileSync(join(out, "manifest.json"), `${JSON.stringify(storedManifest, null, 2)}\n`);
	const facts = runtimeFacts(piHome);
	ctl.append({ kind: "run_start", run_id: manifest.run_id, manifest_sha256: sha256(canonical(manifest)), stored_manifest_sha256: sha256File(join(out, "manifest.json")), ...(manifest.continues ? { continues: manifest.continues } : {}), controller: processMark(), route: P.route, route_definition: route, instrumentation: inst, runtime: facts });
	const chains = { "controller.chain.jsonl": ctl }; // what the seal holds the files on disk against

	const result = { run_id: manifest.run_id, out, status: null };
	// Collection facts for the terminal status: stream write problems and cut-off last lines make the collection partial.
	const issues = [];
	let tailPartial = false;
	let childExit = null; // {code, signal} of Pi itself; null when no process ran or its exit could not be established
	let childExitKnown = true;
	let stdoutBytes = 0;
	const finalize = async (status, extra = {}) => {
		ctl.append({ kind: "run_end", status, t_rel_ms: rel(), ...extra });
		ctl.close();
		// a participant may have left bytes these cannot read: the bundle is still sealed, and says what failed
		const derive = (file, fn) => {
			try {
				const value = fn(out);
				writeNew(join(out, file), value);
				return value;
			} catch (e) {
				issues.push(`${file}: ${String(e?.message ?? e).slice(0, 200)}`);
				return null;
			}
		};
		const record = derive("run-record.json", buildRunRecord);
		const a = derive("audit.json", audit);
		const collection = !record || issues.length || tailPartial ? "partial" : "complete";
		const state = record ? classifyState(record, collection) : "partial";
		const outcome = outcomeOf(state, record?.status);
		const verdict = a?.verdict ?? null;
		const extraValues = route.kind === "hosted" ? (route.env_allow ?? []).map((k) => ({ name: k, value: env0[k] })) : [];
		const s = seal(out, { heads: headsOf(chains), extraValues, terminal: { state, outcome, collection, child_exit: childExit, audit: verdict } });
		const terminal = buildRunStatus({ runId: manifest.run_id, record, state, collection, evidenceSealed: s.sealed, childExit, childExitKnown, exitFact: { stdout_bytes: stdoutBytes }, startedAt: ctx.childStartedAt, endedAt: ctx.childEndedAt, outcome, audit: verdict, sealSha256: s.seal_sha256 });
		writeStatusAtomic(out, terminal); // last, and outside the seal: it reports on the sealed bundle
		ctx.statusWritten = true;
		appendAnchor(resolve(opts.anchorLog ?? join(outRoot, "anchors.jsonl")), { run_id: manifest.run_id, seal_sha256: s.seal_sha256, controller_head: ctl.prev });
		privatise(out);
		result.state = terminal.state;
		result.status = record?.status ?? null;
		result.audit = verdict;
		result.findings = (a?.findings ?? []).filter((f) => f.severity !== "info").map((f) => `${f.severity}:${f.id}`);
		result.sealed = s.sealed;
		result.seal_sha256 = s.seal_sha256;
		result.custody_problems = s.custody_problems;
		return result;
	};

	// ------------------------------------------------------------------ preflight
	const authFile = opts.authFile ?? process.env.FARO_PI_AUTH_FILE ?? null;
	// the mock's port is chosen first: the data-use check judges the address Pi will really be given
	const mockPort = opts.mockScenario ? await freePort() : null;
	const pf = preflight(manifest, { authFile, env: env0, manifestDir: opts.manifestDir, baseUrl: mockPort ? `http://127.0.0.1:${mockPort}` : manifest.endpoint?.base_url });
	ctl.append({ kind: "preflight", ...pf, auth_shape: route.kind === "hosted" ? authShape(authFile) : { inapplicable: "route has no real credential" } });
	if (!pf.ok) return finalize("refused", { reason: "preflight", failed: pf.checks.filter((c) => !c.ok).map((c) => c.id) });
	if (route.kind === "hosted" && inst.tap) {
		ctl.append({ kind: "note", note: "tap requested on a hosted route: disabled", detail: route.tap_note ?? "base-URL re-pointing changes Pi's request shaping for this provider" });
		inst.tap = false;
	}

	// ------------------------------------------------------------------ simulated provider (optional, controller-started)
	let mock = null;
	let baseOrigin = manifest.endpoint?.base_url ? new URL(manifest.endpoint.base_url).origin : null;
	if (opts.mockScenario) {
		if (route.kind !== "mock") throw new Error("--mock-scenario needs a mock-* route");
		const port = mockPort;
		const mockLog = join(out, "provider", "mock.chain.jsonl");
		mkdirSync(dirname(mockLog), { recursive: true });
		const serve = opts.mockServe ?? MOCK_SERVE;
		const args = [serve, "--scenario", resolve(opts.mockScenario), "--port", String(port), "--log", mockLog, ...(opts.heldOut ? ["--held-out"] : [])];
		const proc = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH } });
		let banner = "";
		let errText = "";
		proc.stderr.on("data", (d) => (errText += d));
		const ready = await new Promise((res) => {
			proc.stdout.on("data", (d) => {
				banner += d;
				if (banner.includes("listening")) res(true);
			});
			proc.once("exit", () => res(false));
			setTimeout(() => res(false), 8000);
		});
		if (!ready) {
			ctl.append({ kind: "mock_start_failed", stderr: errText.slice(0, 500) });
			return finalize("failed_to_start", { reason: "mock provider did not start", detail: errText.slice(0, 300) });
		}
		mock = { proc, port, log: mockLog };
		baseOrigin = `http://127.0.0.1:${port}`;
		ctl.append({ kind: "mock_start", simulated_provider: true, serve_sha256: sha256File(serve), scenario_path: resolve(opts.mockScenario), scenario_sha256: sha256File(resolve(opts.mockScenario)), held_out: !!opts.heldOut, port });
	}
	if (!mock && opts.providerLog && existsSync(opts.providerLog)) {
		// A long-lived simulated provider shared by several runs: remember where this run's slice of its log starts.
		const first_seq = readFileSync(opts.providerLog, "utf8").split("\n").filter(Boolean).length;
		ctl.append({ kind: "provider_log_window", path: resolve(opts.providerLog), first_seq, note: "provider events with seq >= first_seq belong to this run" });
	}
	if (route.kind !== "hosted" && !baseOrigin) throw new Error("mock/local routes need endpoint.base_url or --mock-scenario");
	if (route.kind !== "hosted") {
		const host = new URL(baseOrigin).hostname;
		ctl.append({ kind: "endpoint", origin: baseOrigin, is_loopback: host === "127.0.0.1" || host === "localhost" || host === "[::1]", started_by_controller: !!mock });
	}

	// ------------------------------------------------------------------ local model facts (before the run: conditions as launched)
	if (route.kind === "local") {
		const lf = await collectLocalModelFacts({ baseOrigin, declared: manifest.local_model ?? {} });
		ctl.append({ kind: "local_model_facts", ...lf });
	}

	// ------------------------------------------------------------------ wire tap
	let tap = null;
	let tapChain = null;
	if (inst.tap) {
		tapChain = chains["tap.chain.jsonl"] = new ChainLog(join(out, "tap.chain.jsonl"));
		// strict: the wire must carry exactly the requested effort; for "off" that means no effort field and no thinking budget
		// Some dialects carry effort as a thinking-token budget instead of a named level (Anthropic messages without
		// adaptive thinking). A named level cannot be compared with a budget, so strict mode on such a wire needs the
		// expected budget in the manifest (participant.effort_budget_tokens); without it the request is refused.
		let pins = P.pin_on_wire === false ? {} : { model: P.model, ...(P.effort_policy === "strict" ? { effort: P.effort === "off" ? null : (manifest.endpoint?.thinking_level_map?.[P.effort] ?? P.effort), ...(Number.isInteger(P.effort_budget_tokens) ? { effort_budget_tokens: P.effort_budget_tokens } : {}) } : {}) };
		if (!Object.keys(pins).length) pins = null;
		tap = await startTap({ upstream: baseOrigin, chain: tapChain, blobsDir: join(out, "blobs"), content: inst.content, pins });
		ctl.append({ kind: "tap_start", listen: tap.url, upstream: baseOrigin, pins });
	}

	// ------------------------------------------------------------------ isolated Pi configuration
	// Hosted routes keep the agent dir OUTSIDE the evidence bundle (Pi may leave caches there). No credential is ever written to it.
	const agentDir = route.kind === "hosted" ? join(os.tmpdir(), `faro-pi-agent-${manifest.run_id}-${process.pid}`) : join(out, "pi-agent");
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	if (route.kind === "hosted") ctx.cleanup.push(() => rmSync(agentDir, { recursive: true, force: true }));
	const retry = { enabled: true, maxRetries: 3, baseDelayMs: 2000, ...(manifest.retry ?? {}) };
	const settings = {
		quietStartup: true,
		enableAnalytics: false,
		defaultProjectTrust: "never",
		retry: { enabled: retry.enabled, maxRetries: retry.maxRetries, baseDelayMs: retry.baseDelayMs, ...(retry.maxAgentDelayMs ? { maxAgentDelayMs: retry.maxAgentDelayMs } : {}), provider: { maxRetries: retry.provider_max_retries ?? 0 } },
		...(manifest.pi_settings ?? {}),
	};
	writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
	let modelsJson = null;
	let modelsJsonSha = null;
	if (route.kind !== "hosted") {
		const piBase = `${tap ? tap.url : baseOrigin}${route.endpoint_path}`;
		modelsJson = buildModelsJson(manifest, route, piBase);
		writeFileSync(join(agentDir, "models.json"), `${JSON.stringify(modelsJson, null, 2)}\n`);
	} else if (manifest.pi_models) {
		// Validated above (no credential value, only the route's own variable NAME). Mode 600, in the run's own agent dir.
		modelsJson = manifest.pi_models;
		writeFileSync(join(agentDir, "models.json"), `${JSON.stringify(modelsJson, null, 2)}\n`, { mode: 0o600 });
		modelsJsonSha = sha256File(join(agentDir, "models.json"));
	}
	const home = join(out, "home");
	mkdirSync(home, { recursive: true });
	// outside the bundle unless the caller names one, so the participant does not work among its own evidence
	const workdir = resolve(manifest.task.workdir ?? join(outRoot, `${manifest.run_id}.work`));
	const reuses = manifest.continues && manifest.task.workdir;
	if (!reuses && existsSync(workdir) && readdirSync(workdir).length) throw new Error(`task.workdir must be absent or empty: ${workdir}`);
	mkdirSync(workdir, { recursive: true });
	if (manifest.task.workdir_template) cpSync(resolve(opts.manifestDir ?? ".", manifest.task.workdir_template), workdir, { recursive: true });
	const workBefore = listTree(workdir);
	const sessionDir = join(out, "session");
	if (manifest.continues) copySession(join(resolve(opts.manifestDir ?? ".", manifest.continues.bundle), "session"), sessionDir, realpathSync(workdir));

	const observerPath = join(REPO_ROOT, "extensions/faro-observer/index.ts");
	const skills = (manifest.task.skills ?? []).map((s) => resolve(opts.manifestDir ?? ".", s));
	const tools = manifest.task.tools ?? ["read", "bash", "edit", "write"];
	const args = [
		facts.pi.cli,
		"--agent-dir", agentDir,
		...(dropNative ? ["--no-session"] : ["--session-dir", sessionDir]),
		...(manifest.continues ? ["--continue"] : []),
		...(inst.pi_mode === "json" ? ["--mode", "json"] : ["--print"]),
		...(route.kind === "hosted" ? [] : ["--offline"]),
		"-ne",
		...(inst.observer ? ["-e", observerPath] : []),
		"-ns", ...skills.flatMap((s) => ["--skill", s]),
		"-np", "--no-mcp", "--no-themes", "-na",
		...(manifest.task.context_files ? [] : ["-nc"]),
		...(manifest.task.append_system_prompt ? ["--append-system-prompt", manifest.task.append_system_prompt] : []),
		"--model", `${route.pi_provider}/${P.model}`,
		"--thinking", P.effort,
		...(tools.length ? ["--tools", tools.join(",")] : ["--no-tools"]),
		"--", manifest.task.prompt,
	];
	const env = { HOME: home };
	for (const k of ENV_ALWAYS) if (process.env[k]) env[k] = process.env[k];
	if (route.kind === "hosted") {
		for (const k of [...PROXY_ENV, ...(route.env_allow ?? [])]) if (env0[k]) env[k] = env0[k];
		// Names and presence only. The value is never copied, linked, logged or recorded by the harness.
		ctl.append({ kind: "credential_delivery", mechanism: "per-run environment variables, scoped to this one child", env_names: [...(route.env_allow ?? [])], present: Object.fromEntries((route.env_allow ?? []).map((k) => [k, !!env0[k]])), file_delivery: false });
	} else {
		env.PI_OFFLINE = "1";
		env.NO_PROXY = "127.0.0.1,localhost";
		env.no_proxy = "127.0.0.1,localhost";
	}
	if (inst.observer) {
		// FARO_* variables exist only when the observer is loaded, and the observer deletes them from Pi's environment
		// before any tool can run, so the agent-visible environment is identical with and without instrumentation.
		env.FARO_RUN_ID = manifest.run_id;
		env.FARO_OBS_FD = "3";
		env.FARO_OBS_CONTENT = inst.content;
		env.FARO_OBS_STREAM = inst.stream;
	}
	const launch = {
		argv: ["node", ...args.map((a) => (a === manifest.task.prompt ? `<task.prompt sha256:${sha256(a)}>` : dropNative && a === manifest.task.append_system_prompt ? `<task.append_system_prompt sha256:${sha256(a)}>` : a))],
		rusage_wrapper: inst.rusage,
		env_names: Object.keys(env).sort(),
		env_values_safe: Object.fromEntries(Object.entries(env).filter(([k]) => !SECRET_NAME.test(k) && !PROXY_ENV.includes(k) && !(route.env_allow ?? []).includes(k))),
		env_withheld_note: "the participant receives ONLY the variables named above; nothing else from the controller environment is inherited",
		inherited_file_descriptors: inst.observer ? "0 (closed), 1, 2, 3 (observer pipe; not inherited by tool subprocesses)" : "0 (closed), 1, 2",
		cwd: workdir,
		agent_dir: agentDir,
		agent_dir_in_evidence: route.kind !== "hosted",
		credential_file_in_agent_dir: false,
		settings_json: settings,
		models_json: modelsJson,
		models_json_sha256: modelsJsonSha,
		skills: skills.map((s) => ({ path: s, tree: existsSync(s) && lstatSync(s).isDirectory() ? treeHash(s) : null, sha256: existsSync(s) && lstatSync(s).isFile() ? sha256File(s) : null })),
		tools_requested: tools,
		workdir_before: workBefore,
		observer: inst.observer ? { path: observerPath, sha256: sha256File(observerPath) } : null,
	};
	writeFileSync(join(out, "launch.json"), `${JSON.stringify(launch, null, 2)}\n`);
	if (inst.observer) {
		mkdirSync(join(out, "observer"), { recursive: true });
		cpSync(observerPath, join(out, "observer", "index.ts"));
	}
	ctl.append({ kind: "launch", launch_sha256: sha256File(join(out, "launch.json")), argv_len: args.length, env_names: launch.env_names });

	// ------------------------------------------------------------------ spawn
	const obsChain = inst.observer ? new ChainLog(join(out, "observer.chain.jsonl")) : null;
	if (obsChain) chains["observer.chain.jsonl"] = obsChain;
	// one receipt for every line written to the event stream, so a later rewrite of the file shows
	const receiptChain = inst.pi_mode === "json" ? new ChainLog(join(out, "pi-events.receipts.chain.jsonl")) : null;
	if (receiptChain) chains["pi-events.receipts.chain.jsonl"] = receiptChain;
	const receipts = receiptChain && new Receipts(receiptChain, { file: "pi-events.jsonl", rel });
	const stdoutFile = createWriteStream(join(out, inst.pi_mode === "json" ? "pi-events.jsonl" : "pi-stdout.txt"));
	const stderrFile = createWriteStream(join(out, "pi-stderr.txt"));
	// File descriptors handed to the participant: stdin (closed), stdout, stderr, and fd 3 ONLY when the observer is
	// loaded. The accounting wrapper reports on the next free descriptor and closes it before starting Pi, so an
	// uninstrumented run has no extra descriptor at all.
	const reportFd = inst.observer ? 4 : 3;
	const cmd = inst.rusage ? ["python3", join(HERE, "rusage_exec.py"), String(reportFd), "--", process.execPath, ...args] : [process.execPath, ...args];
	const tSpawn = rel();
	const cpu0 = process.cpuUsage();
	ctx.childStartedAt = new Date().toISOString();
	const stdio = ["ignore", "pipe", "pipe"];
	if (inst.observer) stdio[3] = "pipe";
	if (inst.rusage) stdio[reportFd] = "pipe";
	// PYTHONCOERCECLOCALE=0 is for the wrapper only (it removes it again); without it Python would add LC_CTYPE.
	const child = spawn(cmd[0], cmd.slice(1), { cwd: workdir, env: inst.rusage ? { ...env, PYTHONCOERCECLOCALE: "0" } : env, stdio });
	ctl.append({ kind: "spawn", t_rel_ms: tSpawn, wrapper_pid: child.pid ?? null, child: child.pid ? processMark(child.pid) : null, error: child.pid ? null : "spawn failed" });

	let piPid = inst.rusage ? null : child.pid;
	let rusage = null;
	let firstStdoutMs = null;
	let eventCount = 0;
	const interruptSpec = manifest.interrupt ?? null;
	let interrupted = null;
	let killTimer = null;
	const sendSignal = (signal, reason) => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		interrupted = interrupted ?? { reason, signal, t_rel_ms: rel() };
		ctl.append({ kind: "signal_sent", signal, reason, t_rel_ms: rel(), target: signal === "SIGKILL" && piPid ? "pi (direct)" : "pi (via wrapper)" });
		try {
			// SIGKILL cannot be forwarded by the accounting wrapper: deliver it to Pi itself so the wrapper still reaps and reports.
			if (signal === "SIGKILL" && piPid && piPid !== child.pid) process.kill(piPid, "SIGKILL");
			else child.kill(signal);
		} catch {}
		if (!killTimer) {
			killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					ctl.append({ kind: "signal_sent", signal: "SIGKILL", reason: "no exit within grace period", t_rel_ms: rel(), target: piPid ? "pi" : "wrapper" });
					try {
						process.kill(piPid ?? child.pid, "SIGKILL");
					} catch {}
				}
			}, manifest.limits?.kill_grace_ms ?? 5000);
		}
	};

	ctx.stop = () => sendSignal("SIGTERM", "the controller was told to stop");
	if (ctx.stopped) ctx.stop();

	// Streaming: output goes to the files as it arrives; a slow disk pauses the pipe instead of growing memory.
	// Only the current incomplete line is held (whole in private-data mode, which must reduce it; else its first 64 characters).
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
	const outDecoder = new StringDecoder("utf8");
	let lineHead = "";
	let lineOpen = false;
	let eventTriggerSeen = 0;
	const keep = (data) => {
		receipts?.push(Buffer.from(data));
		put(stdoutFile, child.stdout, data);
	};
	const onLine = (line) => {
		eventCount++;
		if (dropNative) {
			try {
				keep(`${JSON.stringify(reduceEvent(JSON.parse(line)))}\n`);
			} catch {
				keep(`${JSON.stringify({ type: "unparseable", bytes: line.length })}\n`);
			}
		}
		if (interruptSpec?.on_event && !interrupted) {
			const m = /^\{"type":"([a-z_]+)"/.exec(line);
			if (m && m[1] === interruptSpec.on_event && ++eventTriggerSeen >= (interruptSpec.occurrence ?? 1)) {
				setTimeout(() => sendSignal(interruptSpec.signal ?? "SIGTERM", `manifest.interrupt.on_event=${interruptSpec.on_event}`), interruptSpec.delay_ms ?? 0);
			}
		}
	};
	child.stdout.on("data", (d) => {
		if (firstStdoutMs === null) firstStdoutMs = rel();
		stdoutBytes += d.length;
		if (!dropNative) keep(d); // stored byte-for-byte
		if (inst.pi_mode !== "json") return;
		// JSONL split on LF, per Pi docs; parsed only to count events and drive event-triggered interrupts
		const text = outDecoder.write(d);
		let start = 0;
		let i;
		while ((i = text.indexOf("\n", start)) >= 0) {
			onLine(lineHead + text.slice(start, i));
			lineHead = "";
			lineOpen = false;
			start = i + 1;
		}
		if (start < text.length) {
			lineOpen = true;
			lineHead = dropNative ? lineHead + text.slice(start) : (lineHead + text.slice(start)).slice(0, 64);
		}
	});
	child.stderr.on("data", (d) => put(stderrFile, child.stderr, d));
	// observer pipe (fd 3): every line is chained by the CONTROLLER on receipt
	let obsBuf = "";
	const obsDecoder = new StringDecoder("utf8");
	let obsLines = 0;
	let obsBad = 0;
	child.stdio[inst.observer ? 3 : 99]?.on("data", (d) => {
		if (!obsChain) return;
		obsBuf += obsDecoder.write(d);
		let i;
		while ((i = obsBuf.indexOf("\n")) >= 0) {
			const line = obsBuf.slice(0, i);
			obsBuf = obsBuf.slice(i + 1);
			if (!line) continue;
			try {
				const ev = JSON.parse(line);
				obsChain.append({ src: "observer", recv_rel_ms: rel(), ev });
				obsLines++;
			} catch {
				obsBad++;
				obsChain.append({ src: "observer", recv_rel_ms: rel(), unparseable_sha256: sha256(line), bytes: line.length });
			}
		}
	});
	child.stdio[inst.observer ? 3 : 99]?.on("error", () => {});
	let ruBuf = "";
	(inst.rusage ? child.stdio[reportFd] : null)?.on("data", (d) => {
		ruBuf += d.toString("utf8");
		for (const line of ruBuf.split("\n").slice(0, -1)) {
			try {
				const j = JSON.parse(line);
				if (j.pid && !piPid) {
					piPid = j.pid;
					ctl.append({ kind: "pi_pid", pid: j.pid, t_rel_ms: rel() });
				} else if (j.rusage) rusage = j;
			} catch {}
		}
		ruBuf = ruBuf.slice(ruBuf.lastIndexOf("\n") + 1);
	});
	(inst.rusage ? child.stdio[reportFd] : null)?.on("error", () => {});

	let afterTimer = null;
	if (interruptSpec?.after_ms !== undefined) afterTimer = setTimeout(() => sendSignal(interruptSpec.signal ?? "SIGTERM", `manifest.interrupt.after_ms=${interruptSpec.after_ms}`), interruptSpec.after_ms);
	// No default wall limit: research runs are unlimited unless the caller states a limit in the manifest.
	const wallLimit = wallLimitMs(manifest);
	const wallTimer = wallLimit === null ? null : setTimeout(() => sendSignal("SIGTERM", `limits.wall_ms=${wallLimit} exceeded`), wallLimit);
	child.once("exit", (code, signal) => ctl.append({ kind: "child_exit_event", t_rel_ms: rel(), code, signal, note: "process exited; stdout, stderr and observer pipes are drained until close" }));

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
	ctx.childEndedAt = new Date().toISOString();
	if (rusage?.started_unix) [ctx.childStartedAt, ctx.childEndedAt] = [0, rusage.wall_ms].map((ms) => new Date(rusage.started_unix * 1000 + ms).toISOString()); // the wrapper's own start and end are not the child's
	const tExit = rel();
	// Never leave the participant running after the controller considers the run over.
	if (piPid && piPid !== child.pid) {
		try {
			process.kill(piPid, 0);
			process.kill(piPid, "SIGKILL");
			ctl.append({ kind: "orphan_killed", pid: piPid, t_rel_ms: rel(), note: "Pi outlived its wrapper and was killed by the controller" });
		} catch {}
	}
	clearTimeout(wallTimer);
	clearTimeout(afterTimer);
	clearTimeout(killTimer);
	// close has fired, so every byte is in: what is still open is a line the child never finished. Keep it, say so.
	const stdoutPartial = lineOpen || outDecoder.end().length > 0;
	if (stdoutPartial && dropNative && !stdoutFile.destroyed) keep(`${JSON.stringify({ type: "partial_line", bytes: Buffer.byteLength(lineHead) })}\n`);
	receipts?.end();
	receiptChain?.close();
	if (obsChain && obsBuf.length) obsChain.append({ src: "observer", recv_rel_ms: rel(), partial_trailing_sha256: sha256(obsBuf), bytes: Buffer.byteLength(obsBuf) });
	tailPartial = stdoutPartial || obsBuf.length > 0 || obsDecoder.end().length > 0;
	await new Promise((r) => stdoutFile.end(r));
	await new Promise((r) => stderrFile.end(r));
	ctl.append({
		kind: "exit",
		t_rel_ms: tExit,
		wall_ms_controller: Math.round((tExit - tSpawn) * 1000) / 1000,
		wrapper_exit_code: exit.code,
		wrapper_signal: exit.signal,
		spawn_error: exit.error,
		pi: rusage ?? null,
		rusage_note: rusage ? "wait4(2) accounting for Pi and all reaped descendants" : inst.rusage ? "wrapper produced no accounting record (it was killed or failed)" : "rusage wrapper disabled for this run",
		controller_cpu_ms: (() => {
			const c = process.cpuUsage(cpu0);
			return { user: Math.round(c.user / 10) / 100, system: Math.round(c.system / 10) / 100, note: "CPU spent by the controller process (event capture, chaining, wire tap) while Pi ran; not part of Pi's own accounting" };
		})(),
		stdout_bytes: stdoutBytes,
		stdout_first_byte_ms: firstStdoutMs === null ? null : Math.round((firstStdoutMs - tSpawn) * 1000) / 1000,
		stdout_events: inst.pi_mode === "json" ? eventCount : null,
		stdout_trailing_partial_line: stdoutPartial,
		stream_issues: issues,
		observer_records: obsChain ? obsLines : null,
		observer_unparseable: obsChain ? obsBad : null,
		observer_trailing_partial_line: obsBuf.length > 0,
		interrupted,
	});
	obsChain?.close();

	// ------------------------------------------------------------------ teardown and evidence collection
	if (tap) {
		await tap.close();
		tapChain.close();
	}
	if (mock) {
		mock.proc.kill("SIGINT");
		await Promise.race([new Promise((r) => mock.proc.once("exit", r)), sleep(3000)]);
		if (mock.proc.exitCode === null) mock.proc.kill("SIGKILL");
		ctl.append({ kind: "mock_stop", log: relative(out, mock.log), log_sha256: existsSync(mock.log) ? sha256File(mock.log) : null });
	} else if (opts.providerLog && existsSync(opts.providerLog)) {
		mkdirSync(join(out, "provider"), { recursive: true });
		cpSync(opts.providerLog, join(out, "provider", "mock.chain.jsonl"));
		ctl.append({ kind: "provider_log_copied", from: resolve(opts.providerLog), sha256: sha256File(opts.providerLog) });
	}
	if (route.kind === "local") {
		const lf = await collectLocalModelFacts({ baseOrigin, declared: manifest.local_model ?? {}, phase: "after" });
		ctl.append({ kind: "local_model_facts_after", ...lf });
	}
	// No auth.json ever enters a bundle. On placeholder routes Pi creates an empty one; note its shape and remove it.
	if (route.kind !== "hosted" && existsSync(join(agentDir, "auth.json"))) {
		const raw = readFileSync(join(agentDir, "auth.json"), "utf8");
		ctl.append({ kind: "agent_dir_auth_removed", bytes: raw.length, was_empty_object: raw.trim() === "{}", shape: authShape(join(agentDir, "auth.json")).providers });
		rmSync(join(agentDir, "auth.json"));
	}
	// The hosted agent dir lives outside the bundle; it never held a credential, but do not leave it behind.
	if (route.kind === "hosted") {
		try {
			rmSync(agentDir, { recursive: true, force: true });
			ctl.append({ kind: "hosted_agent_dir_removed" });
		} catch (e) {
			ctl.append({ kind: "hosted_agent_dir_not_removed", error: String(e?.message ?? e).slice(0, 200) });
		}
	}
	// The default folder is the participant's to replace: a link put in its place is not followed.
	const workGone = !manifest.task.workdir && !lstatSync(workdir, { throwIfNoEntry: false })?.isDirectory();
	ctl.append({ kind: "workdir_after", files: workGone ? [] : listTree(workdir).filter((f) => !f.path.startsWith(".git/")) });
	if (!manifest.task.workdir) {
		try {
			keepWork(workdir, out);
		} catch (e) {
			issues.push(`work folder: ${String(e?.message ?? e).slice(0, 200)}`);
			ctl.append({ kind: "workdir_not_kept", error: String(e?.message ?? e).slice(0, 200) });
		}
	}
	const status = exit.error ? "failed_to_start" : interrupted ? "interrupted" : "exited";
	// Without an accounting record the wrapper's own exit code says nothing reliable about Pi: leave it null.
	childExitKnown = !!exit.error || !!rusage || !inst.rusage; // a spawn error means no process ran: known, not unknown
	childExit = exit.error || !childExitKnown ? null : { code: rusage ? rusage.exit_code : exit.code, signal: rusage ? rusage.term_signal : exit.signal };
	ctx.childExit = childExit;
	return finalize(status, { pi_exit_code: rusage ? rusage.exit_code : inst.rusage ? null : exit.code, pi_term_signal: rusage ? rusage.term_signal : inst.rusage ? null : exit.signal });
}
