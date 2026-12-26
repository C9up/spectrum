import { describe, expect, it, vi } from "vitest";
import { epochOf, nowIso } from "../../src/clock.js";
import { type LogConfig, Logger } from "../../src/index.js";

/**
 * A line is written from a template when the options allow it, and field by
 * field otherwise. A `formatters.log` that returns its input changes nothing
 * but forces the second path, so both must write the same bytes.
 */

function random(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return (state >>> 8) % below;
	};
}

const circular: Record<string, unknown> = { n: 1 };
circular.self = circular;

const VALUES: unknown[] = [
	1,
	-0,
	Number.NaN,
	Number.POSITIVE_INFINITY,
	1e21,
	"plain",
	'q"\\\n\u0001',
	"é\ud800",
	"\u2028",
	"x".repeat(70),
	true,
	null,
	undefined,
	() => 1,
	Symbol("s"),
	10n,
	circular,
	{ a: { b: [1, undefined, 2n] } },
	new Date(5),
	new Date(Number.NaN),
	{ toJSON: () => "from toJSON" },
	{ toJSON: () => undefined },
];

const KEYS = [
	"a",
	"err",
	"level",
	"time",
	"msg",
	"message",
	"module",
	"correlationId",
	"timestamp",
	"data",
	"pid",
	"hostname",
	"__proto__",
	"1",
	"0x",
	"42",
	'k"q',
	"toString",
	"",
];

const CONFIGS: Partial<LogConfig>[] = [
	{},
	{ name: "app" },
	{ base: null },
	{ base: { svc: "x", nested: { z: 1 } } },
	{ base: { level: 9, msg: "forged", module: "q" } },
	{ messageKey: "message" },
	{ messageKey: "data" },
	{ messageKey: "module" },
	{ timestamp: false },
];

describe("spectrum > a templated line", () => {
	it("is byte for byte the line written field by field", () => {
		const next = random(20261226);
		const pick = <T>(items: readonly T[]): T | undefined =>
			items[next(items.length)];
		const fields = () => {
			const out: Record<string, unknown> = {};
			for (let i = next(6); i > 0; i--) {
				// Defined, not assigned: `__proto__` has to be an own key.
				Object.defineProperty(out, pick(KEYS) ?? "a", {
					value: pick(VALUES),
					enumerable: true,
					configurable: true,
					writable: true,
				});
			}
			return out;
		};
		const withoutTime = (line: string) =>
			line.replace(/"time":\d+/, '"time":0');

		for (let round = 0; round < 600; round++) {
			const config = { ...pick(CONFIGS), ...pick(CONFIGS) };
			const templated: string[] = [];
			const general: string[] = [];
			const fast = new Logger({
				level: "info",
				...config,
				destination: { write: (line: string) => templated.push(line) },
			});
			const slow = new Logger({
				level: "info",
				...config,
				formatters: { log: (given) => given },
				destination: { write: (line: string) => general.push(line) },
			});
			const bindings = fields();
			const merged = fields();
			fast.child(bindings).info(merged, "hello");
			slow.child(bindings).info(merged, "hello");
			expect(templated).toHaveLength(1);
			expect(templated.map(withoutTime)).toEqual(general.map(withoutTime));
		}
	});

	it("formats and reads back the instant Date does", () => {
		vi.useFakeTimers();
		try {
			for (const ms of [0, 7, 42, 999, 1000, 1_700_000_000_123, -1, -1001]) {
				vi.setSystemTime(ms);
				expect(nowIso()).toBe(new Date(ms).toISOString());
				expect(epochOf(nowIso())).toBe(ms);
			}
			expect(epochOf("2026-01-31T10:20:30.000Z")).toBe(1_769_854_830_000);
			expect(epochOf("not a date")).toBeNaN();
		} finally {
			vi.useRealTimers();
		}
	});
});
