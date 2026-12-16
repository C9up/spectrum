/**
 * Escape what a terminal or a log viewer would act on, so an
 * attacker-controlled value (a channel name, a message, an error string, a
 * correlation id from a request header) can neither inject extra log lines
 * nor drive the terminal. Shared by `ConsoleChannel` and `Logger`'s
 * channel-failure fallback so both paths get the same protection.
 *
 * Covered: every C0 control but TAB (CR/LF forge lines, BS overwrites what
 * was printed, ESC starts a sequence), DEL, every C1 control (U+009B and
 * U+009D are CSI and OSC on terminals that honour 8-bit controls, so
 * `\u009b2J` clears the screen), U+2028/U+2029, which viewers treat as
 * line breaks, and the Unicode bidi controls (U+061C, U+200E/U+200F,
 * U+202A-U+202E, U+2066-U+2069): a U+202E in a user name makes a bidi-aware
 * terminal or viewer show the rest of the line reversed, so the operator
 * reads something else than what was logged (Trojan Source, CVE-2021-42574).
 */
export function sanitizeLogValue(str: string): string {
	let out = "";
	let from = 0;
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (!isUnsafe(code)) continue;
		out += str.slice(from, i) + escapeCode(code);
		from = i + 1;
	}
	return from === 0 ? str : out + str.slice(from);
}

function isUnsafe(code: number): boolean {
	return (
		(code < 0x20 && code !== 0x09) ||
		(code >= 0x7f && code <= 0x9f) ||
		code === 0x2028 ||
		code === 0x2029 ||
		isBidiControl(code)
	);
}

function isBidiControl(code: number): boolean {
	return (
		code === 0x061c ||
		code === 0x200e ||
		code === 0x200f ||
		(code >= 0x202a && code <= 0x202e) ||
		(code >= 0x2066 && code <= 0x2069)
	);
}

function escapeCode(code: number): string {
	if (code === 0x0d) return "\\r";
	if (code === 0x0a) return "\\n";
	if (code === 0x1b) return "[ESC]";
	return `\\u${code.toString(16).padStart(4, "0")}`;
}
