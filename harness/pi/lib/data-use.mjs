// Experiment-level data-use classification, shared by the three harnesses (Pi, Claude Code, Codex).
//   manifest.data_use.classification: TRAINING_PERMITTED | TRAINING_PROHIBITED (absent = TRAINING_PROHIBITED).
//   route attribute data_use.training: none_verified | may_train | unverified.
// PROHIBITED runs only on a route with a VERIFIED no-training term (none_verified: mock and local routes that never leave the
// machine). Payment alone is never proof of no training. PERMITTED allows any route. Anything else is refused, never guessed.
export const CLASSIFICATIONS = ["TRAINING_PERMITTED", "TRAINING_PROHIBITED"];
export const ROUTE_TRAINING = ["none_verified", "may_train", "unverified"];

export const classificationOf = (manifest) => manifest?.data_use?.classification ?? "TRAINING_PROHIBITED";

/** Manifest errors for validateManifest. */
export function validateDataUse(m) {
	const c = m?.data_use?.classification;
	return c === undefined || CLASSIFICATIONS.includes(c) ? [] : [`data_use.classification: one of ${CLASSIFICATIONS.join("|")} (absent means TRAINING_PROHIBITED), got ${JSON.stringify(c)}`];
}

/** What the run record carries: the declared classification and the route's training attribute. */
export const dataUseFacts = (manifest, routeTraining) => ({ classification: classificationOf(manifest), route_training: routeTraining });

// Only the address itself counts: a name that merely starts or ends like a local one is somebody else's machine.
const hostOf = (url) => {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
};
export function isLoopback(url) {
	const h = hostOf(url);
	return h === "localhost" || h === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** The preflight check `data_use.training`: refuses before anything starts. */
export function dataUseCheck(manifest, routeTraining, { kind, baseUrl } = {}) {
	const c = classificationOf(manifest);
	const known = CLASSIFICATIONS.includes(c) && ROUTE_TRAINING.includes(routeTraining);
	const ok = known && (c === "TRAINING_PERMITTED" || routeTraining === "none_verified");
	const detail = !known ? `data use not understood: classification ${JSON.stringify(c)}, route training ${JSON.stringify(routeTraining)}` : ok ? `classification ${c}, route training '${routeTraining}'` : `classification ${c} (the default when data_use.classification is absent) needs a route with verified no-training terms; this route is '${routeTraining}'. Refusing: payment alone is not proof of no training. Set data_use.classification to TRAINING_PERMITTED only if the Owner permits it for this experiment.`;
	if (ok && (kind === "local" || kind === "mock")) {
		if (isLoopback(baseUrl)) return { id: "data_use.training", ok, detail: `${detail}; what a program behind this address does with the data is not observed` };
		const host = hostOf(baseUrl);
		if (c !== "TRAINING_PERMITTED") return { id: "data_use.training", ok: false, detail: `classification ${c} on a ${kind} route needs a loopback address; ${host ? `'${host}' is not one` : "no host can be read from the address"}` };
	}
	return { id: "data_use.training", ok, detail };
}
