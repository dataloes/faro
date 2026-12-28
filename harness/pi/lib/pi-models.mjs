// Optional manifest.pi_models: a models.json-shaped object the runner writes into the run's own agent directory, so a
// print-mode run on a fresh agent dir can carry a model Pi 1.10.0 does not know (or a seat definition that differs from
// Pi's built-in entry). Field names are Pi 1.10.0's models.md and models-configuration.md.
// Allow-list only: anything not named here is refused. No credential can ride in it: the only credential-shaped field is
// apiKey, and only as an environment-variable NAME reference ("$NAME" or "${NAME}") that the route itself delivers.
import { credentialClass, SECRET_PATTERNS } from "./redact.mjs";

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const PROVIDER_KEYS = ["baseUrl", "api", "apiKey", "compat", "models"];
const MODEL_KEYS = ["id", "name", "api", "baseUrl", "reasoning", "thinkingLevelMap", "input", "cost", "contextWindow", "maxTokens", "compat"];
const COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,100}$/;   // "/": vendor/model ids (Requesty, OpenRouter)
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const posInt = (v) => Number.isInteger(v) && v > 0;

function secretLooking(s) {
	if (SECRET_PATTERNS.some(({ re }) => new RegExp(re.source).test(s))) return true;
	const c = credentialClass(s).cls;
	if (c !== "other" && c !== "empty") return true;
	return /^[A-Za-z0-9_+/=-]{32,}$/.test(s); // one long opaque token
}
function strings(o, out = []) {
	if (typeof o === "string") out.push(o);
	else if (Array.isArray(o)) o.forEach((x) => strings(x, out));
	else if (isObj(o)) for (const [k, v] of Object.entries(o)) strings(v, (out.push(k), out));
	return out;
}

/** Errors for manifest.pi_models against the manifest's route; [] when absent or valid. */
export function validatePiModels(m, route) {
	const pm = m?.pi_models;
	if (pm === undefined) return [];
	const errs = [];
	const e = (s) => errs.push(`pi_models: ${s}`);
	if (!isObj(pm) || Object.keys(pm).join() !== "providers" || !isObj(pm.providers)) return ["pi_models: must be {providers: {...}} and nothing else"];
	if (!route || route.kind !== "hosted") return ["pi_models: only a hosted route takes it (mock and local routes get a runner-built models.json)"];
	const ids = Object.keys(pm.providers);
	if (ids.join() !== route.pi_provider) e(`providers must be exactly the route's Pi provider ${JSON.stringify(route.pi_provider)}, got ${JSON.stringify(ids)}`);
	const prov = pm.providers[route.pi_provider];
	if (!isObj(prov)) return [...errs, "pi_models: the provider entry must be an object"];
	for (const k of Object.keys(prov)) if (!PROVIDER_KEYS.includes(k)) e(`provider field ${JSON.stringify(k)} is not allowed (allowed: ${PROVIDER_KEYS.join(", ")})`);
	if (prov.baseUrl !== undefined && prov.baseUrl !== route.upstream) e("provider baseUrl must equal the route's upstream (the key must not be redirected)");
	if (prov.api !== undefined && prov.api !== route.api) e("provider api must equal the route's api");
	if (prov.apiKey !== undefined) {
		const name = /^\$\{?([A-Z][A-Z0-9_]*)\}?$/.exec(prov.apiKey)?.[1];
		if (!name || !(route.env_allow ?? []).includes(name)) e("apiKey may only be an environment-variable NAME reference ($NAME) of a variable the route delivers; never a value or a command");
	}
	if (prov.compat !== undefined && !(isObj(prov.compat) && Object.values(prov.compat).every((v) => typeof v === "boolean"))) e("provider compat must be an object of booleans");
	if (!Array.isArray(prov.models) || !prov.models.length) return [...errs, "pi_models: models must be a non-empty list"];
	for (const [i, mod] of prov.models.entries()) {
		const at = `models[${i}]`;
		if (!isObj(mod)) {
			e(`${at} must be an object`);
			continue;
		}
		for (const k of Object.keys(mod)) if (!MODEL_KEYS.includes(k)) e(`${at}.${k} is not allowed (allowed: ${MODEL_KEYS.join(", ")})`);
		if (typeof mod.id !== "string" || !ID_RE.test(mod.id)) e(`${at}.id: model id characters only`);
		if (mod.name !== undefined && (typeof mod.name !== "string" || mod.name.length > 120)) e(`${at}.name: short string`);
		if (mod.baseUrl !== undefined && mod.baseUrl !== route.upstream) e(`${at}.baseUrl must equal the route's upstream`);
		if (mod.api !== undefined && mod.api !== route.api) e(`${at}.api must equal the route's api`);
		if (mod.reasoning !== undefined && typeof mod.reasoning !== "boolean") e(`${at}.reasoning: boolean`);
		if (mod.thinkingLevelMap !== undefined && !(isObj(mod.thinkingLevelMap) && Object.entries(mod.thinkingLevelMap).every(([k, v]) => LEVELS.includes(k) && (v === null || (typeof v === "string" && ID_RE.test(v)))))) e(`${at}.thinkingLevelMap: keys ${LEVELS.join("|")}, values a level string or null`);
		if (mod.input !== undefined && !(Array.isArray(mod.input) && mod.input.every((x) => x === "text" || x === "image"))) e(`${at}.input: list of text|image`);
		if (mod.cost !== undefined && !(isObj(mod.cost) && Object.keys(mod.cost).join() === COST_KEYS.join() && COST_KEYS.every((k) => typeof mod.cost[k] === "number" && mod.cost[k] >= 0))) e(`${at}.cost: exactly ${COST_KEYS.join(", ")}, non-negative numbers`);
		for (const k of ["contextWindow", "maxTokens"]) if (mod[k] !== undefined && !posInt(mod[k])) e(`${at}.${k}: positive integer`);
		if (mod.compat !== undefined && !(isObj(mod.compat) && Object.values(mod.compat).every((v) => typeof v === "boolean"))) e(`${at}.compat: object of booleans`);
	}
	const bad = strings(pm).filter((s) => s !== m.participant?.model && secretLooking(s) && !/^\$\{?[A-Z][A-Z0-9_]*\}?$/.test(s));
	if (bad.length) e(`${bad.length} string(s) look like a secret; a credential never goes into a manifest`);
	if (typeof m?.participant?.model === "string" && !prov.models.some((x) => x?.id === m.participant.model)) e(`participant.model ${JSON.stringify(m.participant.model)} is not among the models written (refusing rather than letting Pi fall back to another model's fields)`);
	return errs;
}
