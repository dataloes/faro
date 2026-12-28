// Sign-in probe: is there an official ChatGPT sign-in for this run's user, and is it of a kind the adapter may use?
// Reads $CODEX_HOME/auth.json (or $HOME/.codex/auth.json) for its SHAPE only. It returns booleans and a short enum;
// the file is never copied, linked, hashed, logged or recorded. `scanValues` (token strings) goes to the caller in
// memory only, so the seal's secret scan can look for them; it is never written.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function codexHome(env) {
	return env.CODEX_HOME ? { dir: env.CODEX_HOME, source: "CODEX_HOME" } : { dir: join(env.HOME ?? "", ".codex"), source: "HOME/.codex" };
}

export function probeSignin(env) {
	const { dir, source } = codexHome(env);
	const file = join(dir, "auth.json");
	const shape = { home_source: source, present: false, auth_mode: null, has_tokens: false, has_refresh_token: false, api_key_in_file: false };
	const none = (reason) => ({ shape, permitted: false, reason, scanValues: [] });
	if (!existsSync(file)) return none(`no auth.json in the Codex home (${source}); this adapter uses only the official ChatGPT sign-in file and never substitutes an API key (a keyring-stored sign-in is not supported)`);
	shape.present = true;
	let j;
	try {
		j = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return none("auth.json is present but not readable as JSON");
	}
	const mode = typeof j?.auth_mode === "string" && /^[A-Za-z_]{1,32}$/.test(j.auth_mode) ? j.auth_mode : "unrecognised";
	shape.auth_mode = mode;
	shape.has_tokens = !!j?.tokens && typeof j.tokens === "object" && typeof j.tokens.access_token === "string" && j.tokens.access_token.length > 0;
	shape.has_refresh_token = typeof j?.tokens?.refresh_token === "string" && j.tokens.refresh_token.length > 0;
	shape.api_key_in_file = typeof j?.OPENAI_API_KEY === "string" && j.OPENAI_API_KEY.length > 0;
	const scanValues = shape.has_tokens ? ["access_token", "refresh_token", "id_token"].map((k) => j.tokens[k]).filter((v) => typeof v === "string" && v.length >= 12) : [];
	if (mode !== "chatgpt") return { shape, permitted: false, reason: `sign-in kind is '${mode}', not 'chatgpt': an API-key or other route is never used`, scanValues };
	if (shape.api_key_in_file) return { shape, permitted: false, reason: "auth.json also holds an API key: refusing, the run must not be able to fall onto a paid route", scanValues };
	if (!shape.has_tokens) return { shape, permitted: false, reason: "auth.json has no ChatGPT tokens", scanValues };
	return { shape, permitted: true, reason: "official ChatGPT sign-in present", scanValues };
}
