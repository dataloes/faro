// Seal an evidence bundle: secret scan first, then a manifest of every file (sha256), every link and every chain head.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { canonical, sha256, verifyChain } from "./chainlog.mjs";
import { checkReceipts, RECEIPT_CHAINS } from "./custody.mjs";
import { scanForSecrets } from "./redact.mjs";
import { STATUS_FILE } from "./run-status.mjs";

/** Links are listed with their target and never followed. */
function entries(dir) {
	const files = [];
	const links = [];
	const odd = [];
	const walk = (d) => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = join(d, e.name);
			const path = relative(dir, p);
			if (["SEAL.json", STATUS_FILE].includes(path)) continue;
			if (e.isDirectory()) walk(p);
			else if (e.isSymbolicLink()) links.push({ path, target: readlinkSync(p) });
			else if (e.isFile()) files.push({ path, bytes: statSync(p).size, sha256: sha256(readFileSync(p)) });
			else odd.push(path);
		}
	};
	walk(dir);
	return { files, links, odd };
}

/** heads: what the controller holds in memory (headsOf); the chains on disk must still be those. */
export function seal(dir, { extraValues = [], heads = {}, terminal = null } = {}) {
	const scan = scanForSecrets(dir, { extraValues });
	const { files: list, links, odd } = entries(dir);
	const chains = {};
	for (const f of list) if (f.path.endsWith(".chain.jsonl")) {
		const v = verifyChain(join(dir, f.path));
		chains[f.path] = { ok: v.ok, events: v.n, head: v.head, error: v.error || null };
	}
	const problems = odd.map((p) => `not a file, folder or link: ${p}`);
	for (const [path, mem] of Object.entries(heads)) {
		const c = chains[path];
		if (!c?.ok || c.head !== mem.head || c.events !== mem.events) problems.push(`chain on disk differs from the one the controller wrote: ${path}`);
		else if (path in RECEIPT_CHAINS) problems.push(...checkReceipts(dir, path).problems);
	}
	const body = {
		schema: "faro.pi.seal/v1",
		sealed: scan.findings.length === 0 && problems.length === 0,
		secret_scan: { files: scan.files, bytes: scan.bytes, patterns: scan.patterns, ambient_env_values_checked: scan.ambient_env_names_checked, findings: scan.findings },
		custody: { checked: Object.keys(heads), problems },
		...(terminal ? { terminal } : {}),
		chains,
		files: list,
		links,
	};
	const seal_sha256 = sha256(canonical(body));
	// removed first, then created exclusively: a link planted under this name is never written through
	const out = join(dir, "SEAL.json");
	rmSync(out, { force: true });
	writeFileSync(out, `${JSON.stringify({ ...body, seal_sha256 }, null, 2)}\n`, { flag: "wx" });
	return { sealed: body.sealed, seal_sha256, findings: scan.findings, custody_problems: problems };
}

/** One line per seal, kept outside the bundle. */
export function appendAnchor(file, { run_id, seal_sha256, controller_head }) {
	mkdirSync(dirname(file), { recursive: true });
	const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
	appendFileSync(file, `${JSON.stringify({ schema: "faro-anchor/1", run_id, seal_sha256, controller_head, at })}\n`);
}

/** Recompute everything a seal asserts. Returns a list of problems (empty = intact). */
export function verifySeal(dir) {
	const p = join(dir, "SEAL.json");
	if (!existsSync(p) || !lstatSync(p).isFile()) return { ok: false, problems: ["SEAL.json missing: bundle was never sealed (partial evidence)"] };
	const s = JSON.parse(readFileSync(p, "utf8"));
	const problems = [];
	const { seal_sha256, ...body } = s;
	if (sha256(canonical(body)) !== seal_sha256) problems.push("SEAL.json content does not match its own seal_sha256");
	if (!s.sealed) problems.push("bundle is marked unsealed (secret found or custody problem)");
	for (const c of s.custody?.problems ?? []) problems.push(`custody at sealing: ${c}`);
	const cur = entries(dir);
	const now = new Map(cur.files.map((f) => [f.path, f]));
	for (const f of s.files) {
		const c = now.get(f.path);
		if (!c) problems.push(`missing file: ${f.path}`);
		else if (c.sha256 !== f.sha256) problems.push(`modified file: ${f.path}`);
		now.delete(f.path);
	}
	for (const extra of now.keys()) problems.push(`file added after sealing: ${extra}`);
	// bundles sealed before links were listed say nothing about them
	if (s.links) {
		const links = new Map(cur.links.map((l) => [l.path, l.target]));
		for (const l of s.links) {
			if (!links.has(l.path)) problems.push(`missing link: ${l.path}`);
			else if (links.get(l.path) !== l.target) problems.push(`link retargeted: ${l.path}`);
			links.delete(l.path);
		}
		for (const extra of links.keys()) problems.push(`link added after sealing: ${extra}`);
		for (const o of cur.odd) problems.push(`not a file, folder or link: ${o}`);
	}
	for (const [path, c] of Object.entries(s.chains)) {
		const v = verifyChain(join(dir, path));
		if (!v.ok) problems.push(`chain broken: ${path}: ${v.error}`);
		else if (v.head !== c.head) problems.push(`chain head changed: ${path}`);
	}
	return { ok: problems.length === 0, problems, seal_sha256 };
}
