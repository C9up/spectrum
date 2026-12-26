import { E_SPECTRUM_UNKNOWN_LEVEL } from "./errors.js";
import type { LineFormatters, TimestampOption } from "./jsonLine.js";
import type { TransportTargetOptions } from "./targets.js";
/**
 * Spectrum types.
 * @implements FR54, FR57
 */

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

/** A configured level, including pino's `silent` (disables all output). */
export type LogLevelWithSilent = LogLevel | "silent";

/**
 * The numeric value of each level, on pino's scale.
 *
 * Only the ORDER matters to the comparisons here, but the numbers are what
 * `logger.levels` and `logger.levelNumber` hand back, and those are read
 * against the ecosystem's values: an `info` line is 30 everywhere upstream
 * reaches, so it is 30 here.
 */
export const LOG_LEVEL_ORDER: Record<LogLevel, number> = {
	trace: 10,
	debug: 20,
	info: 30,
	warn: 40,
	error: 50,
	fatal: 60,
};

/** Threshold for the `silent` level — nothing is ever above it. */
export const SILENT_THRESHOLD = Number.POSITIVE_INFINITY;

/** Numeric threshold for a configured level (`silent` → +Infinity). */
export function levelThreshold(level: LogLevelWithSilent): number {
	return level === "silent" ? SILENT_THRESHOLD : LOG_LEVEL_ORDER[level];
}

const CONFIGURED_LEVELS = new Set<string>([
	...Object.keys(LOG_LEVEL_ORDER),
	"silent",
]);

/** Whether a value is a level a config may name. */
export function isLogLevelWithSilent(
	value: unknown,
): value is LogLevelWithSilent {
	return typeof value === "string" && CONFIGURED_LEVELS.has(value);
}

/**
 * A configured level, checked.
 *
 * An unknown level is a config error, as it is upstream ("unknown level"):
 * reading `ERROR` or `warning` as `info` meant an operator quieting production
 * got more output, and no word about it.
 */
export function assertLogLevel(value: unknown): LogLevelWithSilent {
	if (isLogLevelWithSilent(value)) return value;
	throw new E_SPECTRUM_UNKNOWN_LEVEL([
		"unknown",
		JSON.stringify(value) ?? String(value),
		[...CONFIGURED_LEVELS].join(", "),
	]);
}

/**
 * Narrow an untyped level — `process.env.LOG_LEVEL`, a CLI flag — to one the
 * config can name. Absent (or empty) falls back to `fallback`; set to
 * something that is no level, it throws.
 *
 * Without it a config file has to assert the env string into the union, and an
 * assertion is the wrong tool for a value that comes from outside the program:
 * it claims to know what it cannot. This checks.
 */
export function logLevel(
	raw: unknown,
	fallback: LogLevelWithSilent = "info",
): LogLevelWithSilent {
	if (raw === undefined || raw === "") return fallback;
	return assertLogLevel(raw);
}

export interface LogEntry {
	level: LogLevel;
	message: string;
	module: string;
	correlationId?: string;
	timestamp: string;
	/**
	 * @deprecated Legacy structured payload. New log calls merge fields at the
	 * entry root (pino output parity); this field remains for manually
	 * constructed entries and FakeLogger back-compat.
	 */
	data?: Record<string, unknown>;
	/**
	 * Merging-object + child bindings live at the root of the entry to mirror
	 * pino's flat output shape.
	 */
	[key: string]: unknown;
}

export type { TransportTargetOptions } from "./targets.js";

export interface LogChannel {
	name: string;
	write(entry: LogEntry): void;
	/**
	 * Release whatever the channel holds open, and finish writing.
	 *
	 * Allowed to be asynchronous, and that is the point: a file channel ends a
	 * stream, and ending one is a request, not a completion. Returning before
	 * the `finish` event meant a shutdown could reach `process.exit` with the
	 * last lines still in the kernel's hands — the lines about why the process
	 * was shutting down, most of the time.
	 */
	close?(): void | Promise<void>;
}

/** Transforms a value before it is written (pino `serializers` parity). */
export type LogSerializer = (value: unknown) => unknown;

/** Redaction config (pino `redact` parity). */
export interface RedactOptions {
	paths: string[];
	/**
	 * What a matched value becomes. A function is called with the value and
	 * the path it was found at (wildcards resolved). Default `[Redacted]`.
	 */
	censor?: string | ((value: unknown, path: string[]) => unknown);
	/** Remove matched keys instead of censoring them. */
	remove?: boolean;
}

/** Called with each log call's arguments; calls `method` to write (pino `hooks.logMethod`). */
export type LogMethodHook = (
	this: unknown,
	args: unknown[],
	method: (...args: unknown[]) => void,
	level: number,
) => void;

/** Fields to add to every line, computed per call (pino `mixin`). */
export type LogMixin = (
	mergeObject: Record<string, unknown>,
	level: number,
	logger: unknown,
) => Record<string, unknown>;

/** Options of `logger.child(bindings, options)`. */
export interface ChildOptions {
	level?: LogLevelWithSilent;
	/** Replaces the parent's redaction for this child. */
	redact?: string[] | RedactOptions;
	/** Added to (and overriding) the parent's serializers. */
	serializers?: Record<string, LogSerializer>;
	/** Appended to the parent's prefix, written before every message. */
	msgPrefix?: string;
}

/** Anything with a `write(line)` method, used as a JSON destination. */
export interface LineWritable {
	write(line: string): unknown;
}

/**
 * Configuration for a single logger. Mirrors the surface of `@adonisjs/logger`
 * / pino, with spectrum divergences called out inline.
 */
export interface LogConfig {
	/**
	 * Turn the logger off while keeping its API callable (no-op). Default: true.
	 *
	 * Named deviation: upstream reads this as `!!config.enabled`, so a config
	 * that never writes it has a logger that silently logs nothing. That only
	 * works because upstream's own generated config always writes `enabled:
	 * true` — a default that turns the feature off is a trap for every config
	 * written by hand.
	 */
	enabled?: boolean;
	/** Optional logger name (assigned by the manager when omitted). */
	name?: string;
	level?: LogLevelWithSilent;
	/** Output channels — spectrum divergence from pino transports/destination. */
	channels?: LogChannel[];
	/**
	 * Transport targets, as an AdonisJS `config/logger.ts` declares them. They
	 * are converted to {@link LogChannel}s at construction, so a migrated config
	 * drives real output instead of being quietly ignored. Explicit `channels`
	 * win when both are given.
	 */
	transport?:
		| { targets?: readonly TransportTargetOptions[] }
		| TransportTargetOptions;
	/**
	 * Where JSON lines go when no `channels` are given: a file path, a file
	 * descriptor, or anything with a `write(line)` method. Wins over
	 * `transport`, as upstream.
	 */
	destination?: string | number | LineWritable;
	/** Per-module level overrides — spectrum divergence. */
	modules?: Record<string, LogLevelWithSilent>;
	/** Keys / dot-paths to redact on the merging object before writing. */
	redact?: string[] | RedactOptions;
	/** Per-key value serializers (`err`/`error` handled by default). */
	serializers?: Record<string, LogSerializer>;
	/**
	 * How deep a value JSON cannot write (a cycle, a BigInt) is walked before
	 * `"[Object]"` stands in for the rest. Default 5, as pino.
	 */
	depthLimit?: number;
	/** How many entries of one such object or array are written. Default 100, as pino. */
	edgeLimit?: number;
	/** The key a JSON line carries the message under. Default `msg`. */
	messageKey?: string;
	/** How a JSON line writes `time`. Default `'epoch'` (milliseconds). */
	timestamp?: TimestampOption;
	/** Fields on every JSON line. Default `{ pid, hostname }`; `null` for none. */
	base?: Record<string, unknown> | null;
	/** Reshape the level part and the merged fields of a JSON line. */
	formatters?: LineFormatters;
	/** The key an Error passed to a log call is written under. Default `err`. */
	errorKey?: string;
	/** Written before every message. */
	msgPrefix?: string;
	/** Fields added to every line, computed per call. A merging object wins over them. */
	mixin?: LogMixin;
	/** How the mixin's fields and the merging object combine. Default: merging object wins. */
	mixinMergeStrategy?: (
		mergeObject: Record<string, unknown>,
		mixinObject: Record<string, unknown>,
	) => Record<string, unknown>;
	hooks?: { logMethod?: LogMethodHook };
	/** Called with every child logger created. */
	onChild?: (child: unknown) => void;
}

/**
 * Multi-logger config (Adonis `defineConfig` shape): a `default` logger name
 * pointing into a map of named loggers.
 */
export interface LoggerManagerConfig {
	default: string;
	loggers: Record<string, LogConfig>;
}

const RESERVED_ENTRY_KEYS = new Set<string>([
	"level",
	"message",
	"module",
	"correlationId",
	"timestamp",
	"data",
]);

export function isReservedEntryKey(key: string): boolean {
	return RESERVED_ENTRY_KEYS.has(key);
}

/** Root-level merged fields (everything that is not a structural LogEntry key). */
export function logEntryExtras(entry: LogEntry): Record<string, unknown> {
	// Null prototype: a merged key named `__proto__` is a field to write, and
	// assigned on an ordinary object it set the prototype and vanished.
	const extras: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(entry)) {
		if (!RESERVED_ENTRY_KEYS.has(key)) extras[key] = entry[key];
	}
	return extras;
}
