/**
 * The short way from a log call to a JSON line.
 *
 * The full way builds a {@link LogEntry}, which a channel then reads back key by
 * key. When nothing but built-in JSON channels will see the line, the entry is
 * never needed: the line is put together from what this logger writes every
 * time, prepared once, and the call's own fields.
 *
 * It writes the bytes the full way would, or declines: anything it does not
 * cover makes it return `undefined`, before any field has been read.
 */

import { nowIso } from "./clock.js";
import {
	DEFAULT_LINE_OPTIONS,
	field,
	type JsonLineOptions,
	type LineTemplate,
	labelOf,
	startsWithDigit,
	templateOf,
	timeFragment,
} from "./jsonLine.js";
import { type RedactAction, redactPaths } from "./redact.js";
import {
	isReservedEntryKey,
	LOG_LEVEL_ORDER,
	type LogChannel,
	type LogLevel,
	type LogSerializer,
} from "./types.js";

/** @internal Whether the channel writes `jsonLine(entry)` and nothing else. */
export const TAKES_LINES = Symbol("spectrum.takesLines");
/** @internal Write a finished line, its newline included. */
export const WRITE_LINE = Symbol("spectrum.writeLine");

/** @internal A channel that can be handed the line instead of the entry. */
export interface LineChannel extends LogChannel {
	/**
	 * False when `write` was replaced (a subclass, a spy): the replacement is
	 * owed the entry.
	 */
	[TAKES_LINES](): boolean;
	[WRITE_LINE](line: string, level: LogLevel): void;
}

/** @internal */
export function takesLines(
	channel: LogChannel & Partial<LineChannel>,
): channel is LineChannel {
	return channel[TAKES_LINES]?.() === true;
}

/** What one logger writes on every line. */
export interface LineStart {
	readonly options: JsonLineOptions;
	readonly template: LineTemplate;
	/** From `base` to the last binding: `,"pid":1,"module":"db"`. */
	readonly fixed: string;
	/** The name and binding keys: a field of the call may replace one in place. */
	readonly ownKeys: readonly string[];
	readonly serializers: Record<string, LogSerializer>;
	readonly redact: readonly (readonly string[])[];
	readonly action: RedactAction;
	/** By key of a call's field; `null` when it needs the full way. */
	readonly fields: Map<string, FieldPlan | null>;
}

/** How a call's field is written. */
interface FieldPlan {
	/** `,"key":` */
	readonly label: string;
	/** The redaction paths that start at this key; `null` for none. */
	readonly paths: readonly (readonly string[])[] | null;
	/** Whether the field is left out, whatever its value. */
	readonly removed: boolean;
}

/** Keys can come from request data: past this many, new ones are not kept. */
const MAX_LABELS = 256;

function planOf(
	key: string,
	redact: readonly (readonly string[])[],
	action: RedactAction,
): FieldPlan {
	const paths = redact.filter(([first]) => first === key || first === "*");
	return {
		label: labelOf(key),
		paths: paths.length > 0 ? paths : null,
		removed: action.remove && paths.some((tokens) => tokens.length === 1),
	};
}

/** The value as the paths leave it; a path of one segment names the key itself. */
function redacted(
	value: unknown,
	key: string,
	paths: readonly (readonly string[])[],
	action: RedactAction,
): unknown {
	if (paths.every((tokens) => tokens.length > 1)) {
		return redactPaths(value, paths, action, 1, key);
	}
	let out = value;
	for (const tokens of paths) {
		out =
			tokens.length === 1
				? action.censor(out, [key])
				: redactPaths(out, [tokens], action, 1, key);
	}
	return out;
}

/** Whether the full way would write this key somewhere else, or differently. */
function isSpecial(
	key: string,
	template: LineTemplate,
	messageKey: string,
	serializers: Record<string, LogSerializer>,
): boolean {
	return (
		isReservedEntryKey(key) ||
		key === "time" ||
		key === messageKey ||
		// Redaction paths are applied to what an object's `toJSON` returns.
		key === "toJSON" ||
		startsWithDigit(key) ||
		template.baseKeys.has(key) ||
		serializers[key] !== undefined
	);
}

/**
 * Prepare a logger's lines; `null` when they need the full way. Only plain
 * values are prepared: an object bound to a logger may change between lines,
 * and each line writes it as it stands.
 */
export function lineStart(
	configured: JsonLineOptions | undefined,
	module: string,
	correlationId: string | undefined,
	name: string | undefined,
	bindings: Record<string, unknown>,
	serializers: Record<string, LogSerializer>,
	redact: readonly (readonly string[])[],
	action: RedactAction,
): LineStart | null {
	const options = configured ?? DEFAULT_LINE_OPTIONS;
	const template = templateOf(options);
	if (template === null) return null;
	const { limits, messageKey } = options;
	let fixed =
		template.base +
		field("module", module, limits) +
		field("correlationId", correlationId, limits);
	const fixedField = (key: string, value: unknown): string => {
		const { paths, removed } = planOf(key, redact, action);
		if (removed) return "";
		return field(
			key,
			paths === null ? value : redacted(value, key, paths, action),
			limits,
		);
	};
	const ownKeys = Object.keys(bindings);
	if (name !== undefined) {
		if (
			Object.hasOwn(bindings, "name") ||
			isSpecial("name", template, messageKey, serializers)
		) {
			return null;
		}
		fixed += fixedField("name", name);
	}
	for (const key of ownKeys) {
		const value = bindings[key];
		const type = typeof value;
		if (
			(type !== "string" && type !== "number" && type !== "boolean") ||
			isSpecial(key, template, messageKey, serializers)
		) {
			return null;
		}
		fixed += fixedField(key, value);
	}
	if (name !== undefined) ownKeys.push("name");
	return {
		options,
		template,
		fixed,
		ownKeys,
		serializers,
		redact,
		action,
		fields: new Map(),
	};
}

function planFor(start: LineStart, key: string): FieldPlan | null {
	const known = start.fields.get(key);
	if (known !== undefined) return known;
	const { options, template, ownKeys, serializers, redact, action } = start;
	const plan =
		isSpecial(key, template, options.messageKey, serializers) ||
		ownKeys.includes(key)
			? null
			: planOf(key, redact, action);
	if (start.fields.size < MAX_LABELS) start.fields.set(key, plan);
	return plan;
}

/** The line with its newline, or `undefined` when it needs the full way. */
export function directLine(
	start: LineStart,
	level: LogLevel,
	message: string,
	merged: Record<string, unknown> | undefined,
): string | undefined {
	const { limits, messageKey, timestamp } = start.options;
	let extras = "";
	if (merged !== undefined) {
		const keys = Object.keys(merged);
		for (const key of keys) {
			if (planFor(start, key) === null) return undefined;
		}
		for (const key of keys) {
			const plan = planFor(start, key);
			if (plan === null) return undefined;
			if (plan.removed) continue;
			let value = merged[key];
			if (plan.paths !== null) {
				value = redacted(value, key, plan.paths, start.action);
			}
			extras += field(key, value, limits, plan.label);
		}
	}
	return `{"level":${LOG_LEVEL_ORDER[level]}${timeFragment(timestamp, nowIso())}${start.fixed}${extras}${field(messageKey, message, limits)}}\n`;
}
