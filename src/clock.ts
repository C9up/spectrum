/**
 * The timestamp of a log line, in both of its forms.
 *
 * An entry carries its time as an ISO string and a JSON line writes it as epoch
 * milliseconds, so every line used to format a date and then parse it back.
 * The last pair is kept: the line being written finds the number it came from.
 */

let lastMs = Number.NaN;
let lastIso = "";
/** The second `secondPrefix` was formatted for. */
let lastSecond = Number.NaN;
/** `2026-01-31T10:20:30.`: all of the ISO string but its milliseconds. */
let secondPrefix = "";

/** Now, as `Date.prototype.toISOString` writes it. */
export function nowIso(): string {
	const ms = Date.now();
	if (ms === lastMs) return lastIso;
	const second = Math.floor(ms / 1000);
	if (second !== lastSecond) {
		secondPrefix = new Date(ms).toISOString().slice(0, -4);
		lastSecond = second;
	}
	// A fake clock may answer a fraction, which a Date truncates.
	const rest = Math.trunc(ms - second * 1000);
	lastIso = `${secondPrefix}${rest < 10 ? "00" : rest < 100 ? "0" : ""}${rest}Z`;
	lastMs = ms;
	return lastIso;
}

/** Epoch milliseconds of an entry's timestamp; `NaN` when it is no date. */
export function epochOf(iso: string): number {
	return iso === lastIso ? Math.trunc(lastMs) : Date.parse(iso);
}
