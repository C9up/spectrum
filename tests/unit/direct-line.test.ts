import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsoleChannel } from "../../src/channels/ConsoleChannel.js";
import { clearLogListeners, onLog } from "../../src/events.js";
import { Logger } from "../../src/Logger.js";
import { channelsFromTargets } from "../../src/targets.js";
import type { LogConfig, LogEntry } from "../../src/types.js";

const VALUES: readonly unknown[] = [
	"plain",
	'quote " \\ \n \u2028 \ud800',
	"x".repeat(80),
	0,
	-1.5,
	Number.NaN,
	true,
	null,
	undefined,
	10n,
	() => 1,
	Symbol("s"),
	new Date(0),
	new Error("inner"),
	[1, undefined, "a"],
	{ a: { b: 1 }, toJSON: undefined },
	{ toJSON: (key: string) => `key:${key}` },
	new Map([[1, 2]]),
	Object("boxed"),
];
const KEYS = [
	"a",
	"b",
	"name",
	"err",
	"msg",
	"time",
	"level",
	"module",
	"data",
	"pid",
	"0",
	"__proto__",
	"constructor",
	'we"ird',
];
const CONFIGS: readonly Partial<LogConfig>[] = [
	{},
	{ name: "app" },
	{ base: null },
	{ base: { service: "x" } },
	{ messageKey: "a" },
	{ msgPrefix: "[p] " },
	{ serializers: { a: (value) => `<${String(value)}>` } },
	{ errorKey: "b" },
	{ redact: ["b"] },
	{ redact: ["a.b", "*.a", "data.*", "a.c"] },
	{ redact: { paths: ["*"], censor: "***" } },
	{ redact: { paths: ["a", "name", "b.a"], remove: true } },
	{ redact: { paths: ["a.b", "b"], censor: (value) => typeof value } },
	{ mixin: () => ({ b: "mixed" }) },
];
const BOOM = new Error("boom");
const MESSAGES = ["hello", "", "100%% %s %o", 'a "b"\n'];

function random(seed: number): (max: number) => number {
	let state = seed;
	return (max) => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return (state >>> 8) % max;
	};
}

function capture(config: Partial<LogConfig> = {}) {
	const lines: string[] = [];
	const logger = new Logger({
		level: "info",
		...config,
		destination: { write: (line: string) => lines.push(line) },
	});
	return { lines, logger };
}

/** What `call` writes, or what it throws, with the time left out. */
function outcome(lines: string[], call: () => void): string {
	try {
		call();
	} catch (error) {
		return `threw ${String(error)}`;
	}
	return lines.join("").replace(/"time":\d+/, '"time":0');
}

describe("spectrum > the direct way to a line", () => {
	afterEach(() => {
		clearLogListeners();
		vi.restoreAllMocks();
	});

	it("writes the bytes the full way writes, whatever the call", () => {
		const next = random(7);
		const fields = () => {
			const out: Record<string, unknown> = {};
			for (let i = next(4); i > 0; i--) {
				Object.defineProperty(out, KEYS[next(KEYS.length)] ?? "a", {
					value: VALUES[next(VALUES.length)],
					enumerable: true,
					configurable: true,
					writable: true,
				});
			}
			return out;
		};
		let written = 0;
		for (let round = 0; round < 4000; round++) {
			const config = {
				...CONFIGS[next(CONFIGS.length)],
				...CONFIGS[next(CONFIGS.length)],
			};
			const bindings = next(2) === 0 ? { b: "bound", n: 1 } : fields();
			const merged = fields();
			const message = MESSAGES[next(MESSAGES.length)] ?? "";
			const shape = next(6);
			const child = next(3) > 0;
			const run = () => {
				const { lines, logger } = capture(config);
				return outcome(lines, () => {
					const target = child ? logger.child(bindings) : logger;
					if (shape === 0) target.info(message);
					else if (shape === 1) target.info(message, merged);
					else if (shape === 2) target.warn(merged, message);
					else if (shape === 3) target.error(BOOM, message);
					else if (shape === 4) target.info(message, "text");
					else target.info(merged);
				});
			};
			const direct = run();
			// A listener is owed the entry, so the same call goes the full way.
			const stop = onLog(() => {});
			const full = run();
			stop();
			expect(direct).toBe(full);
			if (direct.startsWith("{")) written++;
		}
		expect(written).toBeGreaterThan(3500);
	});

	it("reads what changed on the logger since the last line", () => {
		const { lines, logger } = capture({ name: "app" });
		logger.info("one");
		logger.setCorrelationId("abc");
		logger.info("two");
		expect(lines[0]).not.toContain("correlationId");
		expect(lines[1]).toContain('"correlationId":"abc"');
	});

	it("writes a bound object, and bindings the caller holds, as they stand", () => {
		const lines: string[] = [];
		const config: LogConfig = {
			level: "info",
			destination: { write: (line: string) => lines.push(line) },
		};
		const held: Record<string, unknown> = { step: 1 };
		const own = new Logger(config, "app", undefined, held);
		const state = { step: 1 };
		const child = new Logger(config).child({ state });
		own.info("a");
		child.info("a");
		held.step = 2;
		state.step = 2;
		own.info("b");
		child.info("b");
		expect(lines[2]).toContain('"step":2');
		expect(lines[3]).toContain('"state":{"step":2}');
	});

	it("hands the entry to a channel whose write was replaced", () => {
		const seen: LogEntry[] = [];
		class Own extends ConsoleChannel {
			override write(entry: LogEntry): void {
				seen.push(entry);
			}
		}
		new Logger({ level: "info", channels: [new Own("json")] }).info("sub");
		const spied = new ConsoleChannel("json");
		vi.spyOn(spied, "write").mockImplementation((entry) => {
			seen.push(entry);
		});
		new Logger({ level: "info", channels: [spied] }).info("spy");
		expect(seen.map((entry) => entry.message)).toEqual(["sub", "spy"]);
	});

	it("keeps each target's own level", () => {
		const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const logger = new Logger({
			level: "info",
			channels: channelsFromTargets([
				{ target: "pino/file", options: { destination: 1 } },
				{ target: "pino/file", options: { destination: 2 }, level: "error" },
			]),
		});
		logger.info("low");
		logger.error("high");
		expect(out).toHaveBeenCalledTimes(2);
		expect(err).toHaveBeenCalledTimes(1);
		expect(String(err.mock.calls[0]?.[0])).toContain('"msg":"high"');
	});

	it("reports a destination that throws and still writes to the next", () => {
		const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const out = vi.spyOn(process.stdout, "write").mockImplementationOnce(() => {
			throw new Error("gone\nforged");
		});
		out.mockReturnValue(true);
		const channel = () => new ConsoleChannel("json", { stream: "stdout" });
		new Logger({ level: "info", channels: [channel(), channel()] }).info("m");
		expect(out).toHaveBeenCalledTimes(2);
		expect(err).toHaveBeenCalledTimes(1);
		expect(String(err.mock.calls[0]?.[0]).trimEnd()).not.toContain("\n");
	});
});
