// Instrumentation overhead and equivalence: run the same manifest under several instrumentation modes, interleaved,
// N times each, against a fresh simulated provider per run. Reports distribution of wall time, CPU and peak RSS per
// mode, paired differences against the uninstrumented baseline, and request identity against the baseline.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { compareRuns } from "./compare.mjs";
import { runManifest } from "./runner.mjs";

export const MODES = {
	"baseline-print": { observer: false, tap: false, pi_mode: "print", note: "plain `pi --print`: no extension, no tap, no JSON event stream" },
	"baseline-bare": { observer: false, tap: false, pi_mode: "json", rusage: false, note: "as baseline-json but WITHOUT the accounting wrapper: Pi is the controller's direct child (checks that the wrapper itself is invisible to the agent)" },
	"baseline-json": { observer: false, tap: false, pi_mode: "json", note: "Pi's native JSON event stream only (reference for paired differences)" },
	"observer": { observer: true, tap: false, pi_mode: "json", content: "hash", stream: "summary", note: "observer extension, hashes only" },
	"tap": { observer: false, tap: true, pi_mode: "json", content: "hash", note: "wire tap only, hashes only" },
	"full-hash": { observer: true, tap: true, pi_mode: "json", content: "hash", stream: "summary", note: "observer + tap, hashes only (default evidence level)" },
	"full-content": { observer: true, tap: true, pi_mode: "json", content: "full", stream: "full", note: "observer + tap, full payload capture and every raw stream event" },
};
const REF = "baseline-json";

function mulberry32(a) {
	return () => {
		a |= 0; a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))] : null; };
const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);
function bootCI(diffs, seed = 12345, B = 2000) {
	if (diffs.length < 3) return null;
	const rnd = mulberry32(seed);
	const meds = [];
	for (let b = 0; b < B; b++) meds.push(median(Array.from({ length: diffs.length }, () => diffs[Math.floor(rnd() * diffs.length)])));
	return [r2(q(meds, 0.025)), r2(q(meds, 0.975))];
}

export async function runBench(manifestFile, { outRoot, piHome, mockScenario, reps = 10, modes = Object.keys(MODES), label = "bench" }) {
	const base = JSON.parse(readFileSync(manifestFile, "utf8"));
	const dir = dirname(resolve(manifestFile));
	mkdirSync(outRoot, { recursive: true });
	const workdir = join(outRoot, "_work"); // identical absolute path in every run, so prompts can be byte-identical
	const samples = Object.fromEntries(modes.map((m) => [m, []]));
	for (let i = 0; i < reps; i++) {
		const order = modes.map((_, k) => modes[(k + i) % modes.length]); // rotate to spread warm-up and drift evenly
		for (const mode of order) {
			rmSync(workdir, { recursive: true, force: true });
			const { note, ...inst } = MODES[mode];
			const manifest = { ...base, run_id: `${label}-${mode}-${String(i + 1).padStart(2, "0")}`, instrumentation: { ...inst, rusage: inst.rusage ?? true }, task: { ...base.task, workdir } };
			const r = await runManifest(manifest, { outRoot, piHome, manifestDir: dir, mockScenario: resolve(mockScenario) });
			const rec = JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8"));
			samples[mode].push({ rep: i + 1, dir: r.out, status: r.status, audit: r.audit, wall_ms: rec.timing.wall_ms.v, process_wall_ms: rec.timing.process_wall_ms.v, cpu_ms: rec.resources.user_cpu_ms.v === null ? null : rec.resources.user_cpu_ms.v + rec.resources.system_cpu_ms.v, max_rss_kb: rec.resources.max_rss_kb.v, controller_cpu_ms: rec.resources.harness_overhead_cpu_ms?.v ?? null, first_stdout_ms: rec.timing.first_stdout_byte_ms.v });
		}
		process.stderr.write(`rep ${i + 1}/${reps} done\n`);
	}
	rmSync(workdir, { recursive: true, force: true });
	// wall_ms: spawn-to-exit as the controller sees it (includes the accounting wrapper where used; available in every mode).
	// process_wall_ms, cpu_ms, max_rss_kb: Pi's own, from wait4 (unavailable without the wrapper).
	const metrics = ["wall_ms", "process_wall_ms", "cpu_ms", "max_rss_kb", "controller_cpu_ms"];
	const table = {};
	for (const mode of modes) {
		table[mode] = { note: MODES[mode].note, n: samples[mode].length, statuses: [...new Set(samples[mode].map((s) => s.status))], audits: [...new Set(samples[mode].map((s) => s.audit))] };
		for (const k of metrics) {
			const xs = samples[mode].map((s) => s[k]).filter((x) => typeof x === "number");
			if (!xs.length) {
				table[mode][k] = { unavailable: "not measured in this mode (no accounting wrapper)" };
				continue;
			}
			table[mode][k] = { median: r2(median(xs)), p10: r2(q(xs, 0.1)), p90: r2(q(xs, 0.9)), min: r2(Math.min(...xs)), max: r2(Math.max(...xs)) };
			if (mode !== REF && samples[REF]) {
				const diffs = samples[mode].map((s, i) => (typeof s[k] === "number" && typeof samples[REF][i]?.[k] === "number" ? s[k] - samples[REF][i][k] : null)).filter((x) => x !== null && Number.isFinite(x));
				const refMed = median(samples[REF].map((s) => s[k]));
				table[mode][k].paired_median_diff_vs_baseline_json = r2(median(diffs));
				table[mode][k].paired_diff_ci95 = bootCI(diffs);
				table[mode][k].relative_to_baseline_json_pct = refMed ? r2((100 * median(diffs)) / refMed) : null;
			}
		}
	}
	const equivalence = {};
	for (const mode of modes) {
		if (mode === REF || !samples[REF]?.[0]) continue;
		const c = compareRuns(samples[REF][0].dir, samples[mode][0].dir);
		equivalence[mode] = { provider_calls: c.provider_calls, every_request_body_byte_identical: c.every_request_body_byte_identical, every_request_header_identical: c.every_request_header_identical, every_provider_response_identical: c.every_provider_response_identical, tool_sequence_identical: c.tool_sequence_identical, workdir_after_identical: c.workdir_after_identical, final_assistant_text_identical: c.final_assistant_text_identical, equivalent: c.equivalent, first_differences: c.calls.filter((x) => !x.request_identical || x.headers_identical === false).slice(0, 2) };
	}
	// Every run of every mode, not only the first repetition: how many distinct request sequences did the provider see?
	const sequences = new Map();
	let runsCounted = 0;
	for (const mode of modes) for (const smp of samples[mode]) {
		const lp = join(smp.dir, "provider", "mock.chain.jsonl");
		if (!existsSync(lp)) continue;
		const seq = readFileSync(lp, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === "request").map((e) => e.body_sha256).join(",");
		sequences.set(seq, (sequences.get(seq) ?? 0) + 1);
		runsCounted++;
	}
	const allRuns = { runs: runsCounted, distinct_request_body_sequences_seen_by_provider: sequences.size, note: "1 means every run in every mode sent byte-identical request bodies in the same order" };
	// run-to-run determinism of the baseline itself (is "identical" even achievable without instrumentation?)
	const selfCheck = samples[REF]?.length > 1 ? compareRuns(samples[REF][0].dir, samples[REF][1].dir) : null;
	const result = { schema: "faro.pi.bench/v1", label, manifest: resolve(manifestFile), mock_scenario: resolve(mockScenario), reps, reference_mode: REF, order: "modes rotated per repetition", ci_method: "bootstrap (2000 resamples, fixed seed) of the median of paired differences", all_runs: allRuns, baseline_self_identical: selfCheck ? { every_request_body_byte_identical: selfCheck.every_request_body_byte_identical, first_differences: selfCheck.calls.filter((x) => !x.request_identical).slice(0, 1) } : null, table, equivalence_vs_baseline_json: equivalence };
	writeFileSync(join(outRoot, `${label}-result.json`), `${JSON.stringify(result, null, 2)}\n`);
	return result;
}
