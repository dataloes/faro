// Notification-only hook command: append what Claude Code sends on stdin to a log file and exit 0. It prints nothing
// (SessionStart / UserPromptSubmit stdout would become model context), makes no decision and never reads the environment.
// usage (set by the harness in the run-private settings file): node hook-log.mjs <log path>
import { appendFileSync } from "node:fs";

const log = process.argv[2];
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
	try {
		let payload;
		try {
			payload = JSON.parse(raw);
		} catch {
			payload = { unparsed_bytes: Buffer.byteLength(raw) };
		}
		appendFileSync(log, `${JSON.stringify({ t_unix_ms: Date.now(), pid: process.pid, payload })}\n`);
	} catch {}
	process.exit(0);
});
process.stdin.on("error", () => process.exit(0));
