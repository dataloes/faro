// Where evidence lives, which process a record points at, and how a controller hears that it must stop.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function evidenceRoot(env = process.env) {
	if (env.FARO_HOME) return join(env.FARO_HOME, "evidence");
	return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share"), "faro", "evidence");
}

/** State (field 3) and start time (field 22) of /proc/<pid>/stat, or null where they cannot be read. */
function procStat(pid) {
	try {
		const s = readFileSync(`/proc/${pid}/stat`, "utf8");
		const f = s.slice(s.lastIndexOf(")") + 2).split(" "); // the name before ")" may hold spaces
		return { state: f[0], started: Number(f[19]) };
	} catch {
		return null;
	}
}

export function processMark(pid = process.pid) {
	return { pid, started: procStat(pid)?.started ?? null };
}

/** A process number is reused after a while or a restart: the start time tells the marked process from a stranger. */
export function isRunning(mark) {
	if (!Number.isInteger(mark?.pid) || mark.pid <= 0) return false; // 0 and negatives would signal process groups
	try {
		process.kill(mark.pid, 0);
	} catch (e) {
		if (e.code !== "EPERM") return false;
	}
	const now = procStat(mark.pid);
	if (now?.state === "Z") return false;
	return mark.started == null || now == null || now.started === mark.started;
}

const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];

export function onStop(fn) {
	for (const s of STOP_SIGNALS) process.on(s, fn);
	return () => {
		for (const s of STOP_SIGNALS) process.off(s, fn);
	};
}
