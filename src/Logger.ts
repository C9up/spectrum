/**
 * Spectrum Logger — structured logging with levels and correlation ID.
 *
 * A thin, framework-agnostic wrapper that mirrors the surface of
 * `@adonisjs/logger` (itself a pino wrapper): object-first / message-first
 * calls, printf interpolation, `enabled`, `redact`, `serializers`, and the
 * `level` / `isLevelEnabled` / `child` / `bindings` API.
 *
 * Spectrum divergences from pino (preserved): output goes through
 * `LogChannel[]` instead of pino transports, per-module level overrides live
 * in `config.modules`, and the Rust log bridge feeds the same channels.
 *
 * @implements FR54, FR55, FR56, FR58
 */

import { nowIso } from "./clock.js";
import {
	directLine,
	type LineStart,
	lineStart,
	takesLines,
	WRITE_LINE,
} from "./directLine.js";
import {
	E_SPECTRUM_INVALID_STRINGIFY_LIMIT,
	E_SPECTRUM_UNSUPPORTED_OPTION,
} from "./errors.js";
import { emitLog, hasLogListeners } from "./events.js";
import { formatMessage } from "./format.js";
import {
	attachLineOptions,
	type JsonLineOptions,
	resolveLineOptions,
} from "./jsonLine.js";
import { type RedactAction, redactPaths, redactPathsOf } from "./redact.js";
import { sanitizeLogValue } from "./sanitize.js";
import { serializeError } from "./stdSerializers.js";
import {
	DEFAULT_STRINGIFY_LIMITS,
	isStringifyLimit,
	type StringifyLimits,
	stringifyValue,
} from "./stringify.js";
import { channelsFromConfig } from "./targets.js";
import type {
	ChildOptions,
	LogChannel,
	LogConfig,
	LogEntry,
	LogLevel,
	LogLevelWithSilent,
	LogSerializer,
} from "./types.js";
import {
	assertLogLevel,
	isLogLevelWithSilent,
	LOG_LEVEL_ORDER,
	levelThreshold,
} from "./types.js";

export type { LogLevel };

function isLogLevel(value: string): value is LogLevel {
	return value in LOG_LEVEL_ORDER;
}

/** A plain object usable as a merging object (excludes arrays and Errors). */
function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Error)
	);
}

/** The config's stringify limits, checked. */
function stringifyLimits(config: LogConfig): StringifyLimits {
	const { depthLimit, edgeLimit } = config;
	for (const [name, value] of [
		["depthLimit", depthLimit],
		["edgeLimit", edgeLimit],
	] as const) {
		if (value !== undefined && !isStringifyLimit(value)) {
			throw new E_SPECTRUM_INVALID_STRINGIFY_LIMIT([name, String(value)]);
		}
	}
	return {
		depthLimit: depthLimit ?? DEFAULT_STRINGIFY_LIMITS.depthLimit,
		edgeLimit: edgeLimit ?? DEFAULT_STRINGIFY_LIMITS.edgeLimit,
	};
}

/** The config's line options, checked; `undefined` when all are default. */
function lineOptions(config: LogConfig): JsonLineOptions | undefined {
	const limits = stringifyLimits(config);
	const { messageKey, timestamp, base, formatters, depthLimit, edgeLimit } =
		config;
	if (
		[messageKey, timestamp, base, formatters, depthLimit, edgeLimit].every(
			(value) => value === undefined,
		)
	) {
		return undefined;
	}
	return resolveLineOptions({
		messageKey,
		timestamp,
		base,
		formatters,
		limits,
	});
}

/**
 * Upstream options spectrum cannot honour. Ignoring them would run the logger
 * as something other than what the config says, so they are refused.
 */
const UNSUPPORTED_OPTIONS = [
	"customLevels",
	"useOnlyCustomLevels",
	"levelComparison",
	"nestedKey",
	"crlf",
] as const;

function rejectUnsupportedOptions(config: LogConfig): void {
	for (const option of UNSUPPORTED_OPTIONS) {
		const value: unknown = Reflect.get(config, option);
		if (value !== undefined) {
			throw new E_SPECTRUM_UNSUPPORTED_OPTION([option]);
		}
	}
	const streamWrite: unknown =
		config.hooks === undefined
			? undefined
			: Reflect.get(config.hooks, "streamWrite");
	if (streamWrite !== undefined) {
		throw new E_SPECTRUM_UNSUPPORTED_OPTION(["hooks.streamWrite"]);
	}
}

/**
 * The config with its output resolved to channels, once: explicit `channels`
 * win, then `destination`, then the transport's targets.
 */
function withChannels(config: LogConfig): LogConfig {
	if (config.channels !== undefined) return config;
	const channels = channelsFromConfig(config, config.level);
	return channels === undefined ? config : { ...config, channels };
}

/** `config.redact`'s censor (or removal), compiled once. */
function redactAction(redact: LogConfig["redact"]): RedactAction {
	if (redact === undefined || Array.isArray(redact)) {
		return { remove: false, custom: false, censor: () => "[Redacted]" };
	}
	const censor = redact.censor ?? "[Redacted]";
	return {
		remove: redact.remove === true,
		custom: typeof censor === "function",
		censor: typeof censor === "function" ? censor : () => censor,
	};
}

/**
 * The serializers a key is looked up in, on a null prototype as pino builds
 * its own: every own key of a merging object (a request body, often) is read
 * here, and on an ordinary object `valueOf`, `hasOwnProperty` or `__proto__`
 * answered an `Object.prototype` member — called as a serializer, it threw
 * out of the log call or rewrote the field.
 */
function serializerBag(
	configured: Record<string, LogSerializer> | undefined,
): Record<string, LogSerializer> {
	const bag: Record<string, LogSerializer> = Object.create(null);
	bag.err = serializeError;
	bag.error = serializeError;
	if (configured !== undefined) {
		for (const key of Object.keys(configured)) {
			const serializer = configured[key];
			if (typeof serializer === "function") bag[key] = serializer;
		}
	}
	return bag;
}

/**
 * Say on stderr that a channel lost a line. Every interpolated value is
 * sanitized — a channel name / message / error carrying CR/LF or ANSI escapes
 * could otherwise forge log lines here (the fallback bypasses the channel's own
 * sanitizer).
 */
function reportFailure(
	channel: LogChannel,
	message: string,
	err: unknown,
): void {
	process.stderr.write(
		`[Spectrum] Channel '${sanitizeLogValue(channel.name)}' failed for: ${sanitizeLogValue(
			message,
		)} — ${sanitizeLogValue(String(err))}\n`,
	);
}

export class Logger {
	#config: LogConfig;
	#module: string;
	#correlationId?: string;
	#bindings: Record<string, unknown>;
	/**
	 * This instance's level, when it has been set on the instance.
	 *
	 * The config object is shared by reference with the parent, every sibling
	 * child and the manager, so writing the level into it made
	 * `child.level = 'debug'` turn on debug for the whole application. pino
	 * keeps the level on the logger; so does this.
	 */
	#level?: LogLevelWithSilent;
	/** `config.redact` compiled once, as pino compiles its redactor once. */
	readonly #redactPaths: string[][];
	readonly #redactAction: RedactAction;
	/**
	 * How a JSON channel writes this logger's lines, when the config moved
	 * anything away from the defaults.
	 */
	readonly #lineOptions: JsonLineOptions | undefined;
	/** The serializers by key, built once: a line only looks its fields up. */
	readonly #serializers: Record<string, LogSerializer>;
	readonly #serializerKeys: readonly string[];
	/** The level `#rank` was resolved for, so a dropped call costs one compare. */
	#rankedLevel: LogLevelWithSilent | undefined;
	#rank = 0;
	/** Whether nobody else holds `#bindings`, so its values can be prepared. */
	#ownsBindings: boolean;
	/** What every line starts with; `null` when lines need an entry. */
	#start: LineStart | null | undefined;
	/** The config's `name` when `#start` was prepared. */
	#startName: string | undefined;

	constructor(
		config: LogConfig,
		module = "app",
		correlationId?: string,
		bindings?: Record<string, unknown>,
	) {
		// A migrated config declares `transport.targets`; spectrum writes through
		// channels. Convert once here so every read path downstream sees only
		// channels — an explicit `channels` list wins, since it is the more
		// specific statement of intent.
		rejectUnsupportedOptions(config);
		this.#config = withChannels(config);
		this.#module = module;
		this.#correlationId = correlationId;
		this.#bindings = bindings ?? {};
		this.#ownsBindings = bindings === undefined;
		if (this.#config.level !== undefined) assertLogLevel(this.#config.level);
		for (const value of Object.values(this.#config.modules ?? {})) {
			assertLogLevel(value);
		}
		this.#redactPaths = redactPathsOf(this.#config.redact);
		this.#redactAction = redactAction(this.#config.redact);
		this.#lineOptions = lineOptions(this.#config);
		this.#serializers = serializerBag(this.#config.serializers);
		const { errorKey } = this.#config;
		// The error key takes the `err` serializer unless it has its own.
		if (errorKey !== undefined && this.#serializers[errorKey] === undefined) {
			this.#serializers[errorKey] = this.#serializers.err ?? serializeError;
		}
		this.#serializerKeys = Object.keys(this.#serializers);
	}

	/** Whether the logger is enabled. When false every log call is a no-op. */
	get isEnabled(): boolean {
		return this.#config.enabled !== false;
	}

	/** The level this logger is at. */
	get level(): LogLevelWithSilent {
		return this.#level ?? this.#config.level ?? "info";
	}

	set level(level: LogLevelWithSilent) {
		this.#level = assertLogLevel(level);
	}

	/** Numeric value of the current level (`silent` → +Infinity). */
	get levelNumber(): number {
		return levelThreshold(this.level);
	}

	/** A pino-style mapping of level labels and values. */
	get levels(): {
		values: Record<string, number>;
		labels: Record<number, string>;
	} {
		const labels: Record<number, string> = {};
		for (const [label, value] of Object.entries(LOG_LEVEL_ORDER)) {
			labels[value] = label;
		}
		return { values: { ...LOG_LEVEL_ORDER }, labels };
	}

	/** Whether a given level would be emitted for this logger + module. */
	isLevelEnabled(level: LogLevel): boolean {
		if (!this.isEnabled) return false;
		return LOG_LEVEL_ORDER[level] >= this.#threshold();
	}

	/**
	 * Run `callback` only when `level` is enabled — useful to guard expensive
	 * log-data computation.
	 *
	 * An async callback's promise is HANDED BACK, as upstream hands it back.
	 * Swallowing it turned a rejection inside the guarded block into an
	 * unhandled rejection with no caller able to await it.
	 */
	ifLevelEnabled(
		level: LogLevel,
		callback: (logger: this) => Promise<void>,
	): Promise<void> | undefined;
	ifLevelEnabled(level: LogLevel, callback: (logger: this) => void): void;
	ifLevelEnabled(
		level: LogLevel,
		callback: (logger: this) => unknown,
	): unknown {
		if (this.isLevelEnabled(level)) return callback(this);
		return undefined;
	}

	/**
	 * Create a child logger. Accepts arbitrary bindings that are merged into
	 * every entry; `module` and `correlationId` are honoured as conventions.
	 * This is the preferred way to scope per-request logging.
	 *
	 * `options` are upstream's: the child's own `level`, a `redact` that
	 * replaces the parent's, `serializers` added to the parent's, and a
	 * `msgPrefix` appended to the parent's.
	 */
	child(
		bindings: Record<string, unknown> = {},
		options?: ChildOptions,
	): Logger {
		if (!this.isEnabled) return this;
		const { module, correlationId, ...rest } = bindings;
		const nextModule = typeof module === "string" ? module : this.#module;
		const nextCorrelation =
			typeof correlationId === "string" ? correlationId : this.#correlationId;
		const child = new Logger(
			options === undefined ? this.#config : this.#childConfig(options),
			nextModule,
			nextCorrelation,
			{ ...this.#bindings, ...rest },
		);
		child.#ownsBindings = true;
		// A child starts where its parent stands now, and moves on its own
		// afterwards — pino's semantics, and the reason the level cannot live
		// in the config the two of them share.
		const level = options?.level ?? this.#level;
		if (level !== undefined) child.level = level;
		this.#config.onChild?.(child);
		return child;
	}

	/** The config a child with options writes under; the parent's is untouched. */
	#childConfig(options: ChildOptions): LogConfig {
		return {
			...this.#config,
			...(options.redact !== undefined ? { redact: options.redact } : {}),
			...(options.serializers !== undefined
				? {
						serializers: {
							...this.#config.serializers,
							...options.serializers,
						},
					}
				: {}),
			...(options.msgPrefix !== undefined
				? { msgPrefix: (this.#config.msgPrefix ?? "") + options.msgPrefix }
				: {}),
		};
	}

	/** Current bindings (logger name + child bindings + module/correlationId). */
	bindings(): Record<string, unknown> {
		const out: Record<string, unknown> = {
			...(this.#config.name !== undefined ? { name: this.#config.name } : {}),
			...this.#bindings,
			module: this.#module,
		};
		if (this.#correlationId !== undefined)
			out.correlationId = this.#correlationId;
		return out;
	}

	/**
	 * Set the correlation ID on THIS instance.
	 * Prefer child() for per-request scoping to avoid shared-state mutation.
	 */
	setCorrelationId(id: string): void {
		this.#correlationId = id;
		this.#start = undefined;
	}

	log(
		level: LogLevel,
		mergingObject: unknown,
		message?: string,
		...values: unknown[]
	): void;
	log(level: LogLevel, message: string, ...values: unknown[]): void;
	log(level: LogLevel, arg0: unknown, ...rest: unknown[]): void {
		this.#write(level, arg0, rest);
	}

	trace(mergingObject: unknown, message?: string, ...values: unknown[]): void;
	trace(message: string, ...values: unknown[]): void;
	trace(arg0: unknown, ...rest: unknown[]): void {
		this.#write("trace", arg0, rest);
	}

	debug(mergingObject: unknown, message?: string, ...values: unknown[]): void;
	debug(message: string, ...values: unknown[]): void;
	debug(arg0: unknown, ...rest: unknown[]): void {
		this.#write("debug", arg0, rest);
	}

	info(mergingObject: unknown, message?: string, ...values: unknown[]): void;
	info(message: string, ...values: unknown[]): void;
	info(arg0: unknown, ...rest: unknown[]): void {
		this.#write("info", arg0, rest);
	}

	warn(mergingObject: unknown, message?: string, ...values: unknown[]): void;
	warn(message: string, ...values: unknown[]): void;
	warn(arg0: unknown, ...rest: unknown[]): void {
		this.#write("warn", arg0, rest);
	}

	error(mergingObject: unknown, message?: string, ...values: unknown[]): void;
	error(message: string, ...values: unknown[]): void;
	error(arg0: unknown, ...rest: unknown[]): void {
		this.#write("error", arg0, rest);
	}

	fatal(mergingObject: unknown, message?: string, ...values: unknown[]): void;
	fatal(message: string, ...values: unknown[]): void;
	fatal(arg0: unknown, ...rest: unknown[]): void {
		this.#write("fatal", arg0, rest);
	}

	/**
	 * No-op — the `silent` level exists so a call site can be written and stay
	 * written. It takes the same arguments as every other level, because
	 * upstream's does and switching a call to it must not stop compiling.
	 */
	silent(mergingObject: unknown, message?: string, ...values: unknown[]): void;
	silent(message: string, ...values: unknown[]): void;
	silent(): void {}

	/**
	 * Resolve the numeric threshold for this logger + module.
	 *
	 * Only an OWN entry of `modules` overrides: bracket access answered for
	 * `constructor`, `toString` or `__proto__` with an inherited function, which
	 * is no level, and the fallback put such a module at `info` under a logger
	 * configured for `error`. Without an override a module is at the logger's
	 * own level — never at one more verbose than configured.
	 */
	#threshold(): number {
		const modules = this.#config.modules;
		if (modules === undefined) {
			const level = this.level;
			if (level !== this.#rankedLevel) {
				this.#rank = this.#thresholdOf(level);
				this.#rankedLevel = level;
			}
			return this.#rank;
		}
		const override = Object.hasOwn(modules, this.#module)
			? modules[this.#module]
			: undefined;
		return this.#thresholdOf(
			isLogLevelWithSilent(override) ? override : this.level,
		);
	}

	#thresholdOf(raw: LogLevelWithSilent): number {
		if (raw === "silent") return levelThreshold("silent");
		if (isLogLevel(raw)) return LOG_LEVEL_ORDER[raw];
		return LOG_LEVEL_ORDER.info;
	}

	/**
	 * Resolve a call's args into a message string and an optional merging object.
	 *
	 * - `(object, message?, ...values)` → object merged at root (pino).
	 * - `(error, message?, ...values)` → `{ err }` merged (pino err serializer).
	 * - `(message, ...values)` → printf, with pino's formatter rules.
	 * - `(message, singleObject)` → the object merged as structured fields,
	 *   the message written as given; `(message, singleError)` → `{ err }`.
	 *
	 * NAMED DEVIATION — the last form is spectrum's own (ream's request logger
	 * is `info(message, data)`), and it no longer looks at the message to
	 * decide: a `%j` or `%c` that request data put into the message used to
	 * turn the fields into clear text inside `msg`, or swallow them.
	 */
	#resolveArgs(
		arg0: unknown,
		rest: unknown[],
	): { message: string; mergingObject: Record<string, unknown> | undefined } {
		const { message, mergingObject, given } = this.#splitArgs(arg0, rest);
		// The prefix goes on a message the call gave, as upstream's does.
		const prefix = this.#config.msgPrefix;
		return {
			message: prefix !== undefined && given ? prefix + message : message,
			mergingObject,
		};
	}

	#splitArgs(
		arg0: unknown,
		rest: unknown[],
	): {
		message: string;
		mergingObject?: Record<string, unknown>;
		given: boolean;
	} {
		const errorKey = this.#config.errorKey ?? "err";
		if (arg0 instanceof Error) {
			const message =
				typeof rest[0] === "string"
					? this.#format(rest[0], rest.slice(1))
					: arg0.message;
			return { message, mergingObject: { [errorKey]: arg0 }, given: true };
		}
		if (isMergeableObject(arg0)) {
			if (typeof rest[0] === "string") {
				return {
					message: this.#format(rest[0], rest.slice(1)),
					mergingObject: arg0,
					given: true,
				};
			}
			// An object carrying an error and no message is described by the
			// error's message, as upstream does.
			const err = Object.hasOwn(arg0, errorKey) ? arg0[errorKey] : undefined;
			return err instanceof Error
				? { message: err.message, mergingObject: arg0, given: true }
				: { message: "", mergingObject: arg0, given: false };
		}

		const template = typeof arg0 === "string" ? arg0 : String(arg0);
		if (rest.length === 1) {
			const only = rest[0];
			if (only instanceof Error) {
				return {
					message: template,
					mergingObject: { [errorKey]: only },
					given: true,
				};
			}
			if (isMergeableObject(only)) {
				return { message: template, mergingObject: only, given: true };
			}
		}
		return { message: this.#format(template, rest), given: true };
	}

	/** printf interpolation; an object goes in serialised and redacted. */
	#format(template: string, values: readonly unknown[]): string {
		return formatMessage(template, values, (value) =>
			this.#interpolated(value),
		);
	}

	/**
	 * An object a `%j`, `%o` or `%O` writes into the message: through the
	 * serializers and the redaction paths, as a merging object goes. pino
	 * redacts an interpolated object with the logger's full path list; a
	 * value that skipped it would put the very field the config censors in
	 * clear text, one key away from where the config looks for it.
	 */
	#interpolated(value: unknown): string {
		let out: unknown = value;
		if (value instanceof Error) out = serializeError(value);
		else if (
			isMergeableObject(value) &&
			this.#serializerKeys.some((key) => Object.hasOwn(value, key))
		) {
			// Copied only when a serializer applies: a copy is not the object a
			// circular reference points back to.
			out = this.#applySerializers({ ...value });
		}
		out = this.#redactValue(out);
		return stringifyValue(out, this.#lineOptions?.limits) ?? "undefined";
	}

	/** The merging object with the mixin's fields; the merging object wins by default. */
	#withMixin(
		given: Record<string, unknown> | undefined,
		level: LogLevel,
	): Record<string, unknown> | undefined {
		const mixin = this.#config.mixin;
		if (mixin === undefined) return given;
		const mergingObject = given ?? {};
		const mixed: unknown = mixin(mergingObject, LOG_LEVEL_ORDER[level], this);
		const mixinObject = isMergeableObject(mixed) ? mixed : {};
		const strategy = this.#config.mixinMergeStrategy;
		return strategy !== undefined
			? strategy(mergingObject, mixinObject)
			: { ...mixinObject, ...mergingObject };
	}

	/** Run the serializers on `bag`, in place: the caller hands in its own copy. */
	#applySerializers(bag: Record<string, unknown>): Record<string, unknown> {
		for (const key of this.#serializerKeys) {
			if (!Object.hasOwn(bag, key)) continue;
			const serializer = this.#serializers[key];
			if (serializer !== undefined) bag[key] = serializer(bag[key]);
		}
		return bag;
	}

	#applyRedact(bag: Record<string, unknown>): Record<string, unknown> {
		const out = this.#redactValue(bag);
		return isMergeableObject(out) ? out : bag;
	}

	#redactValue(value: unknown): unknown {
		return redactPaths(value, this.#redactPaths, this.#redactAction);
	}

	#write(
		level: LogLevel,
		arg0: unknown,
		rest: unknown[],
		viaHook = false,
	): void {
		// Kept apart from #emit, and small: the engine can then inline it, and a
		// dropped call costs neither a call nor its arguments' array.
		if (!this.isEnabled) return;
		if (LOG_LEVEL_ORDER[level] < this.#threshold()) return;
		this.#emit(level, arg0, rest, viaHook);
	}

	#emit(
		level: LogLevel,
		arg0: unknown,
		rest: unknown[],
		viaHook: boolean,
	): void {
		const hook = this.#config.hooks?.logMethod;
		if (hook !== undefined && !viaHook) {
			hook.call(
				this,
				[arg0, ...rest],
				(...args: unknown[]) =>
					this.#write(level, args[0], args.slice(1), true),
				LOG_LEVEL_ORDER[level],
			);
			return;
		}

		if (rest.length < 2 && this.#writeDirect(level, arg0, rest)) return;

		const { message, mergingObject } = this.#resolveArgs(arg0, rest);
		const merged = this.#withMixin(mergingObject, level);

		// The name a multi-logger config gave this logger is a binding, as pino
		// carries it: a merging object still wins over it.
		const name = this.#config.name;
		const bag: Record<string, unknown> =
			name !== undefined
				? { name, ...this.#bindings, ...merged }
				: { ...this.#bindings, ...merged };
		this.#applySerializers(bag);

		// Structural fields are assigned AFTER the merged bag so a merging object
		// can never overwrite level/module/timestamp (log-injection hardening).
		// The bag is this call's own copy, so it becomes the entry as it is.
		const entry: LogEntry = Object.assign(
			this.#redactPaths.length === 0 ? bag : this.#applyRedact(bag),
			{
				level,
				message,
				module: this.#module,
				correlationId: this.#correlationId,
				timestamp: nowIso(),
			},
		);

		if (this.#lineOptions !== undefined) {
			attachLineOptions(entry, this.#lineOptions);
		}

		// Observers before the channels: a channel that throws falls back to
		// stderr, and an observer must not be skipped by that path.
		if (hasLogListeners()) emitLog(entry);

		for (const channel of this.#config.channels ?? []) {
			try {
				channel.write(entry);
			} catch (err) {
				reportFailure(channel, message, err);
			}
		}
	}

	/**
	 * Write a plain call — a message, a message with fields — without building
	 * an entry, when only JSON channels will see it. `false` when the call or
	 * the config needs one, with nothing written yet.
	 */
	#writeDirect(level: LogLevel, arg0: unknown, rest: unknown[]): boolean {
		const { channels, mixin, msgPrefix, name } = this.#config;
		if (
			channels === undefined ||
			mixin !== undefined ||
			// A custom censor is called path by path, over the whole entry.
			(this.#redactPaths.length > 0 && this.#redactAction.custom) ||
			hasLogListeners()
		) {
			return false;
		}
		const only = rest[0];
		let message: string;
		let merged: Record<string, unknown> | undefined;
		if (typeof arg0 === "string") {
			message = arg0;
			if (rest.length === 1) {
				if (!isMergeableObject(only)) return false;
				merged = only;
			}
		} else if (typeof only === "string" && isMergeableObject(arg0)) {
			message = only;
			merged = arg0;
		} else {
			return false;
		}
		if (msgPrefix !== undefined) message = msgPrefix + message;

		if (this.#start === undefined || this.#startName !== name) {
			this.#start = this.#ownsBindings
				? lineStart(
						this.#lineOptions,
						this.#module,
						this.#correlationId,
						name,
						this.#bindings,
						this.#serializers,
						this.#redactPaths,
						this.#redactAction,
					)
				: null;
			this.#startName = name;
		}
		if (this.#start === null) return false;
		for (const channel of channels) {
			if (!takesLines(channel)) return false;
		}
		let line: string | undefined;
		try {
			line = directLine(this.#start, level, message, merged);
		} catch {
			// The full way reports it, channel by channel.
			return false;
		}
		if (line === undefined) return false;
		for (const channel of channels) {
			try {
				if (takesLines(channel)) channel[WRITE_LINE](line, level);
			} catch (err) {
				reportFailure(channel, message, err);
			}
		}
		return true;
	}
}
