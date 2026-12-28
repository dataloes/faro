// Run a list of cases (manifest = base + overrides, each against its own freshly started simulated provider).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MOCK_SERVE, runManifest } from "./runner.mjs";

function merge(a, b) {
	if (b === null || typeof b !== "object" || Array.isArray(b)) return b;
	const out = { ...(a && typeof a === "object" && !Array.isArray(a) ? a : {}) };
	for (const [k, v] of Object.entries(b)) out[k] = v === null ? undefined : merge(out[k], v);
	return out;
}

export async function runSuite(suiteFile, { outRoot, piHome, only = null, authFile = null }) {
	const suite = JSON.parse(readFileSync(suiteFile, "utf8"));
	const dir = dirname(resolve(suiteFile));
	mkdirSync(outRoot, { recursive: true });
	const rows = [];
	for (const c of suite.cases) {
		if (only && !only.some((o) => c.id.includes(o))) continue;
		const manifest = merge(merge(suite.base, c.manifest ?? {}), { run_id: c.id });
		const t0 = Date.now();
		let r;
		try {
			r = await runManifest(manifest, { outRoot, piHome, manifestDir: dir, mockScenario: c.mock_scenario ? resolve(dir, c.mock_scenario) : undefined, authFile: c.auth_file ? resolve(dir, c.auth_file) : authFile });
		} catch (e) {
			r = { run_id: c.id, status: "harness_error", error: e.message };
		}
		const rec = r.out && existsSync(join(r.out, "run-record.json")) ? JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8")) : null;
		const row = {
			id: c.id,
			purpose: c.purpose ?? null,
			expect_status: c.expect?.status ?? null,
			status: r.status,
			status_as_expected: c.expect?.status ? [].concat(c.expect.status).includes(r.status) : null,
			// A refusal is only evidence of the intended control if it was refused for the intended reason.
			refused_checks: rec?.exit?.refusal?.failed_checks ?? null,
			refused_checks_as_expected: c.expect?.failed_checks ? JSON.stringify([...(rec?.exit?.refusal?.failed_checks ?? [])].sort()) === JSON.stringify([...c.expect.failed_checks].sort()) : null,
			audit: r.audit ?? null,
			sealed: r.sealed ?? null,
			findings: r.findings ?? [],
			http_attempts: rec?.provider_calls?.http_attempts ?? null,
			agent_retries: rec?.retries?.agent_level?.length ?? null,
			tools_run: rec?.tool_activity?.length ?? null,
			tokens: rec ? Object.fromEntries(["input_uncached", "cache_read", "output_including_reasoning", "reasoning"].map((k) => [k, rec.tokens[k].p === "observed" ? `${rec.tokens[k].v}${rec.tokens[k].complete === false ? " (partial)" : ""}` : rec.tokens[k].p])) : null,
			wall_ms: rec?.timing?.wall_ms?.v ?? null,
			harness_ms: Date.now() - t0,
			error: r.error ?? null,
		};
		rows.push(row);
		process.stderr.write(`${row.status_as_expected === false || row.refused_checks_as_expected === false ? "UNEXPECTED" : "ok        "} ${c.id.padEnd(42)} status=${String(row.status).padEnd(24)} audit=${String(row.audit).padEnd(12)} http=${row.http_attempts} retries=${row.agent_retries} tools=${row.tools_run} ${row.refused_checks ? `refused_by=${row.refused_checks.join(",")} ` : ""}${row.findings.join(" ")}\n`);
	}
	const summary = { schema: "faro.pi.suite-summary/v1", suite: suite.name, cases: rows.length, all_sealed: rows.every((r) => r.sealed), all_consistent: rows.every((r) => r.audit === "consistent"), all_as_expected: rows.every((r) => r.status_as_expected !== false && r.refused_checks_as_expected !== false), rows };
	writeFileSync(join(outRoot, "suite-summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
	return summary;
}

// ---------------------------------------------------------------------------------------------------------------
// Walk one scenario with ONE long-lived simulated provider per wire style: several runs share the provider (so a
// scripted sequence and a call quota play out across runs), and every run still gets its own sealed bundle.
import { spawn } from "node:child_process";
import net from "node:net";
import { verifyChain } from "./chainlog.mjs";

const DEFAULT_PROMPTS = ["Say hello.", "Read the README and report the answer.", "Summarize what you found.", "Explain your reasoning briefly.", "List the files here.", "One more: what is the answer?", "And again, please.", "Final question: are you still there?"];
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

export async function runWalk({ scenario, heldOut = false, outRoot, piHome, styles = ["openai", "anthropic"], prompts = DEFAULT_PROMPTS, model = null, effort = "off", reasoningModels = null, serve = MOCK_SERVE, workdirTemplate = null, baseDelayMs = 150, content = "full" }) {
	mkdirSync(outRoot, { recursive: true });
	const rows = [];
	const providers = [];
	for (const style of styles) {
		const port = await freePort();
		const log = join(outRoot, `provider-${style}.chain.jsonl`);
		const proc = spawn("python3", [serve, "--scenario", resolve(scenario), "--port", String(port), "--log", log, ...(heldOut ? ["--held-out"] : [])], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH } });
		let err = "";
		proc.stderr.on("data", (d) => (err += d));
		const ready = await new Promise((res) => { let b = ""; proc.stdout.on("data", (d) => { b += d; if (b.includes("listening")) res(true); }); proc.once("exit", () => res(false)); setTimeout(() => res(false), 8000); });
		if (!ready) throw new Error(`mock provider did not start: ${err.trim()}`);
		// Which model to ask for: the caller's choice, else the first one the provider itself lists.
		let useModel = model;
		let listed = null;
		try {
			listed = (await (await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(3000) })).json()).data?.map((m) => m.id) ?? null;
		} catch {}
		if (!useModel) useModel = listed?.[0] ?? "mock-1";
		// Models the scenario gives an effort list are reasoning models; the controller started the mock with this file.
		let useReasoning = reasoningModels;
		if (!useReasoning) {
			try {
				useReasoning = Object.keys(JSON.parse(readFileSync(resolve(scenario), "utf8")).efforts ?? {});
			} catch {
				useReasoning = [];
			}
		}
		for (let i = 0; i < prompts.length; i++) {
			const manifest = {
				schema: "faro.pi.manifest/v1", run_id: `walk-${style}-${String(i + 1).padStart(2, "0")}`,
				participant: { route: `mock-${style}`, model: useModel, effort },
				endpoint: { base_url: `http://127.0.0.1:${port}${style === "openai" ? "/v1" : ""}`, reasoning_models: useReasoning },
				task: { prompt: prompts[i], ...(workdirTemplate ? { workdir_template: resolve(workdirTemplate) } : {}) },
				instrumentation: { observer: true, tap: true, content },
				billing: { allowed_classes: ["simulated"], spend_authorized: false },
				retry: { enabled: true, maxRetries: 3, baseDelayMs },
			};
			let r;
			try {
				r = await runManifest(manifest, { outRoot, piHome, providerLog: log });
			} catch (e) {
				r = { run_id: manifest.run_id, status: "harness_error", error: e.message };
			}
			const rec = r.out && existsSync(join(r.out, "run-record.json")) ? JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8")) : null;
			const row = { run_id: manifest.run_id, wire: style, prompt: prompts[i], status: r.status, audit: r.audit ?? null, sealed: r.sealed ?? null, findings: r.findings ?? [], http: (rec?.provider_calls?.calls ?? []).map((c) => `${c.status}/${c.outcome}${c.malformed_frames ? "+malformed" : ""}`), agent_retries: rec?.retries?.agent_level?.length ?? null, tools: (rec?.tool_activity ?? []).map((t) => t.tool), tokens: rec ? Object.fromEntries(["input_uncached", "cache_read", "output_including_reasoning", "reasoning"].map((k) => [k, rec.tokens[k].p === "observed" ? rec.tokens[k].v : rec.tokens[k].p])) : null, error: r.error ?? null };
			rows.push(row);
			process.stderr.write(`${row.run_id.padEnd(20)} status=${String(row.status).padEnd(24)} audit=${String(row.audit).padEnd(11)} http=[${row.http.join(", ")}] retries=${row.agent_retries} tools=[${row.tools}] ${row.findings.join(" ")}\n`);
		}
		proc.kill("SIGINT"); // lets the mock write its server_stop event
		await Promise.race([new Promise((r) => proc.once("exit", r)), new Promise((r) => setTimeout(r, 3000))]);
		if (proc.exitCode === null) proc.kill("SIGKILL");
		const v = verifyChain(log);
		providers.push({ wire: style, model: useModel, models_listed_by_provider: listed, provider_log: log, chain_ok: v.ok, events: v.n, requests: readFileSync(log, "utf8").split("\n").filter((l) => l.includes('"kind":"request"')).length });
	}
	const summary = { schema: "faro.pi.walk-summary/v1", scenario: resolve(scenario), held_out: heldOut, simulated_provider: true, providers, runs: rows.length, all_sealed: rows.every((r) => r.sealed), all_consistent: rows.every((r) => r.audit === "consistent"), rows };
	writeFileSync(join(outRoot, "walk-summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
	return summary;
}
