// Credential hygiene shared by the wire tap, the runner and the sealer.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";

/** Header names whose VALUES are telemetry and safe to keep. Any other header is recorded by name only. */
export const HEADER_VALUE_ALLOW = [
	/^retry-after(-ms)?$/, /^x-should-retry$/, /^content-type$/, /^content-length$/, /^transfer-encoding$/, /^connection$/, /^accept$/,
	/^x-ratelimit-/, /^anthropic-ratelimit-/, /^anthropic-version$/, /^anthropic-beta$/, /^openai-processing-ms$/, /^openai-version$/,
	/^openai-beta$/, /^x-codex-/, /^x-request-id$/, /^request-id$/, /^cf-ray$/, /^server$/, /^date$/, /^user-agent$/, /^x-app$/,
	/^originator$/, /^service-tier$/, /^x-envoy-upstream-service-time$/, /^x-zero-data-retention$/, /^x-metering-/, /^x-stainless-/,
];
export const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "api-key", "proxy-authorization", "x-goog-api-key"]);

/** Coarse, non-reversible label for a credential. Only a public vendor prefix class and the length survive. */
export function credentialClass(raw) {
	const v = typeof raw === "string" ? raw : "";
	let scheme = "raw";
	let tok = v;
	const m = /^(Bearer|Basic|Token)\s+(.*)$/i.exec(v);
	if (m) {
		scheme = m[1].toLowerCase();
		tok = m[2];
	}
	let cls = "other";
	if (tok.length === 0) cls = "empty";
	else if (/^sk-ant-oat/.test(tok)) cls = "anthropic-oauth-access-token";
	else if (/^sk-ant-api/.test(tok)) cls = "anthropic-api-key";
	else if (/^sk-ant-/.test(tok)) cls = "anthropic-other";
	else if (/^sk-or-/.test(tok)) cls = "openrouter-api-key";
	else if (/^sk-(proj|svcacct|admin)-/.test(tok)) cls = "openai-api-key";
	else if (/^xai-/.test(tok)) cls = "xai-api-key";
	else if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(tok)) cls = "jwt";
	else if (/^sk-/.test(tok)) cls = "sk-prefixed-key";
	else if (/^mock-/.test(tok)) cls = "mock-placeholder";
	return { scheme, cls, len: tok.length };
}

/** rawHeaders ([k, v, k, v...]) -> {names, values (allowlisted), credentials (class only)}. */
export function describeRawHeaders(raw) {
	const names = [];
	const values = {};
	const credentials = {};
	for (let i = 0; i + 1 < raw.length; i += 2) {
		const name = String(raw[i]).toLowerCase();
		names.push(name);
		if (CREDENTIAL_HEADERS.has(name)) credentials[name] = credentialClass(raw[i + 1]);
		else if (HEADER_VALUE_ALLOW.some((re) => re.test(name))) values[name] = String(raw[i + 1]).slice(0, 400);
	}
	return { names: [...new Set(names)].sort(), values, credentials };
}

/** Patterns for things that must never be in an evidence bundle. Deliberately broad; a hit refuses the seal. */
export const SECRET_PATTERNS = [
	{ name: "anthropic-key", re: /sk-ant-[A-Za-z0-9_-]{16,}/g },
	{ name: "openai-key", re: /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}/g },
	{ name: "generic-sk-key", re: /\bsk-[A-Za-z0-9]{32,}\b/g },
	{ name: "xai-key", re: /\bxai-[A-Za-z0-9]{24,}\b/g },
	{ name: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}/g },
	{ name: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
	{ name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
	{ name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
	{ name: "openrouter-key", re: /\bsk-or-(?:v1-)?[A-Za-z0-9_-]{16,}/g },
	{ name: "google-key", re: /\bAIza[A-Za-z0-9_-]{35}/g },
	{ name: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
	{ name: "gitlab-token", re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
	{ name: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
	{ name: "groq-key", re: /\bgsk_[A-Za-z0-9]{20,}/g },
	{ name: "huggingface-token", re: /\bhf_[A-Za-z0-9]{30,}\b/g },
];

/** Names of environment variables whose values are treated as secrets. */
export const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|CRED|PASS|COOKIE)/i;

/**
 * Values of this process's own secret-looking environment variables. Used ONLY for an in-memory substring test
 * against evidence files, so a credential that leaked verbatim is caught even if it matches no known pattern.
 * The values are never written, logged or hashed.
 */
function ambientSecretValues(env) {
	const out = [];
	for (const [k, v] of Object.entries(env)) {
		if (!v || v.length < 12) continue;
		// the path of an existing file (an askpass helper, XAUTHORITY) is not a secret value and would refuse honest runs
		if (SECRET_NAME.test(k) && !(v.startsWith("/") && existsSync(v))) out.push({ name: k, value: v });
	}
	return out;
}

function* walk(dir) {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) yield* walk(p);
		else if (e.isFile() || e.isSymbolicLink()) yield p;
	}
}

/** A value as written, in base64 (without padding, so either form matches) and in hex, as latin1 to match the file text. */
function spellings(value) {
	const b = Buffer.from(value);
	return [b.toString("latin1"), b.toString("base64").replace(/=+$/, ""), b.toString("hex")];
}

/** Scan every file under dir. Returns findings as {file, kind, count} — never the matched text. */
export function scanForSecrets(dir, { env = process.env, extraValues = [] } = {}) {
	// an empty or tiny value would match every file
	const ambient = [...ambientSecretValues(env), ...extraValues.filter((v) => v.value?.length >= 8)].map((v) => ({ name: v.name, spelled: spellings(v.value) }));
	const findings = [];
	let files = 0;
	let bytes = 0;
	for (const path of walk(dir)) {
		const file = relative(dir, path);
		// a link's target is listed in the seal, so it is scanned as text and never followed
		const stat = lstatSync(path);
		const link = stat.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : null;
		const size = link ? link.length : stat.size;
		if (size > 256 * 1024 * 1024) {
			findings.push({ file, kind: "unscanned-too-large", count: 1 });
			continue;
		}
		const text = (link ?? readFileSync(path)).toString("latin1");
		files++;
		bytes += size;
		for (const { name, re } of SECRET_PATTERNS) {
			re.lastIndex = 0;
			const m = text.match(re);
			if (m) findings.push({ file, kind: `pattern:${name}`, count: m.length });
		}
		for (const { name, spelled } of ambient) {
			if (spelled.some((v) => text.includes(v))) findings.push({ file, kind: `ambient-env-value:${name}`, count: 1 });
		}
	}
	return { files, bytes, patterns: SECRET_PATTERNS.map((p) => p.name), ambient_env_names_checked: ambient.length, findings };
}
