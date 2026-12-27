/**
 * Redaction paths, in the syntax pino's `redact` option is written in.
 *
 * Upstream hands those paths to `fast-redact`, so a migrated `config/logger.ts`
 * legitimately contains `req.headers.authorization`, `*.password`,
 * `users[*].token` and `headers["set-cookie"]`. Understanding only the first of
 * those — a literal dot-path — is not a smaller feature: it is a redaction that
 * silently does nothing. The config says the password is censored, and the
 * password is written out in full.
 */

import { E_SPECTRUM_INVALID_REDACT_PATH } from "./errors.js";

/**
 * fast-redact's own tokenizer: a run of characters that is not `.`, `[` or
 * `]`, or anything between a pair of brackets.
 */
const PATH_TOKEN = /[^.[\]]+|\[(?:.)*?\]/g;

function invalidPath(detail: string): Error {
	return new E_SPECTRUM_INVALID_REDACT_PATH([detail]);
}

/**
 * Refuse a path the tokenizer would read as something else.
 *
 * `password,token` used to parse as one key with a comma in it, match nothing,
 * and write both fields in clear under a config that reads as censoring them.
 * These are upstream's rules (empty, `..`, `,`, unbalanced brackets), checked
 * when the logger is built so a typo fails at boot instead of in production.
 */
function validateRedactPath(path: string): void {
	if (path === "" || path.includes("..") || path.includes(",")) {
		throw invalidPath(`Invalid redaction path (${path})`);
	}
	let depth = 0;
	let quote = "";
	for (const char of path) {
		if ((char === '"' || char === "'") && depth > 0) {
			if (quote === "") quote = char;
			else if (char === quote) quote = "";
		} else if (char === "[" && quote === "") {
			depth += 1;
		} else if (char === "]" && quote === "") {
			depth -= 1;
			if (depth < 0) throw invalidPath(`Invalid redaction path (${path})`);
		}
	}
	if (depth !== 0) throw invalidPath(`Invalid redaction path (${path})`);
}

/**
 * The paths of a `redact` option, checked: an array of strings, or an object
 * whose `paths` is one.
 */
export function redactPathsOf(redact: unknown): string[][] {
	if (redact === undefined) return [];
	const paths =
		typeof redact === "object" && redact !== null && "paths" in redact
			? redact.paths
			: redact;
	if (!Array.isArray(paths)) {
		throw invalidPath("redact must contain an array of strings");
	}
	return paths.map((path: unknown) => {
		if (typeof path !== "string") {
			throw invalidPath("Redaction paths must be (non-empty) strings");
		}
		return parseRedactPath(path);
	});
}

/**
 * Split a redaction path into the keys it names.
 *
 * `a["b-c"]` and `a.b-c` name the same key: the brackets and the quotes are
 * notation, not part of the name.
 */
export function parseRedactPath(path: string): string[] {
	validateRedactPath(path);
	const tokens = path.match(PATH_TOKEN);
	if (!tokens) return [];
	return tokens.map((token) => {
		const inner = token.startsWith("[") ? token.slice(1, -1) : token;
		return inner.replace(/['"`]/g, "");
	});
}

/**
 * What a matched value becomes: the censor's answer for the value and the
 * concrete path it was found at (wildcards resolved), as upstream calls a
 * censor function — or nothing at all, with `remove`.
 */
export interface RedactAction {
	censor: (value: unknown, path: string[]) => unknown;
	remove: boolean;
	/**
	 * Whether `censor` is the application's own function: it is then given the
	 * path, and may keep the values it was handed.
	 */
	custom: boolean;
}

const NO_TRAIL: readonly string[] = [];

/** Apply every path to a value, in order, without touching the input. */
export function redactPaths(
	value: unknown,
	paths: readonly (readonly string[])[],
	action: RedactAction,
	depth = 0,
	key = "",
): unknown {
	// An object several paths match in is copied by the first and written to by
	// the next ones. Not under a custom censor, which may have kept the copy.
	const copies =
		paths.length > 1 && !action.custom ? new Set<object>() : undefined;
	let out = value;
	for (const tokens of paths) {
		out = redactPath(out, tokens, action, depth, key, NO_TRAIL, copies);
	}
	return out;
}

/**
 * Replace everything `tokens` selects, without touching the input.
 *
 * Copy-on-write, and the copy is only made once something actually matched —
 * so an entry with no redacted field is passed through by reference, which is
 * the common case on the hot path. The same rule is what keeps the walk
 * honest: a path that names nothing leaves the object exactly as it was
 * instead of inventing the key it was looking for.
 */
function redactPath(
	node: unknown,
	tokens: readonly string[],
	action: RedactAction,
	depth: number,
	nodeKey: string,
	trail: readonly string[],
	copies: Set<object> | undefined,
): unknown {
	const segment = tokens[depth];
	if (segment === undefined || node === null || typeof node !== "object") {
		return node;
	}

	const view = writtenView(node, nodeKey);
	const isLast = depth === tokens.length - 1;
	let copy: Record<string, unknown> | unknown[] | null = null;

	const visit = (key: string): void => {
		const current = readKey(view, key);
		if (isLast && action.remove) {
			copy ??= ownCopy(view, node, copies);
			removeKey(copy, key);
			return;
		}
		const path = action.custom ? [...trail, key] : NO_TRAIL;
		const next = isLast
			? action.censor(current, [...path])
			: redactPath(current, tokens, action, depth + 1, key, path, copies);
		if (next === current) return;
		copy ??= ownCopy(view, node, copies);
		writeKey(copy, key, next);
	};

	if (segment === "*") {
		for (const key of Object.keys(view)) visit(key);
	} else if (Object.hasOwn(view, segment)) {
		// Only a key the object really has: `in` would answer for `toString` and
		// turn a redaction into an invented field.
		visit(segment);
	}
	return copy ?? node;
}

/** The copy to write to: the view itself when an earlier path made it. */
function ownCopy(
	view: object,
	node: object,
	copies: Set<object> | undefined,
): Record<string, unknown> | unknown[] {
	if (copies?.has(view) && (Array.isArray(view) || isRecord(view))) return view;
	const copy = Array.isArray(view) ? [...view] : copyObject(view);
	// A `toJSON` could hand its copy out under several keys, so an object that
	// has one is copied again by each path.
	if (copies !== undefined && view === node && !("toJSON" in copy)) {
		copies.add(copy);
	}
	return copy;
}

function isRecord(value: object): value is Record<string, unknown> {
	return !Array.isArray(value);
}

/**
 * The object a node is written as: what its `toJSON()` returns when it has
 * one, else the node itself.
 *
 * NAMED DEVIATION — upstream's redactor walks the raw object and the line
 * calls `toJSON()` afterwards. On a class instance whose fields are methods
 * (an HTTP request: `headers()`), a path such as `req.headers.authorization`
 * named no own key, matched nothing, and `toJSON()` then wrote the header in
 * clear. A path is written against the shape the line shows, so it is
 * applied to that shape. When nothing matches, the node is passed through
 * untouched.
 */
function writtenView(node: object, key: string): object {
	if (Array.isArray(node)) return node;
	try {
		const toJSON: unknown = Reflect.get(node, "toJSON");
		if (typeof toJSON !== "function") return node;
		const view: unknown = Reflect.apply(toJSON, node, [key]);
		return typeof view === "object" && view !== null ? view : node;
	} catch {
		return node;
	}
}

function removeKey(
	node: Record<string, unknown> | unknown[],
	key: string,
): void {
	if (Array.isArray(node)) {
		const index = Number(key);
		if (Number.isInteger(index)) node[index] = undefined;
		return;
	}
	Reflect.deleteProperty(node, key);
}

/**
 * A shallow copy that is still what the original was.
 *
 * A spread made a plain object: the class prototype went, and its `toJSON`
 * with it, so a model whose serialization hides its password hash wrote every
 * field the moment a redaction path matched inside it. Keeping the prototype
 * is what upstream's redactor does. Values are defined, not assigned, so a
 * setter on the prototype is not run against the copy.
 */
function copyObject(node: object): Record<string, unknown> {
	const prototype = Reflect.getPrototypeOf(node);
	if (prototype === Object.prototype) {
		try {
			return { ...node };
		} catch {
			// A getter threw: copied key by key, below.
		}
	}
	const copy: Record<string, unknown> = {};
	Reflect.setPrototypeOf(copy, prototype);
	for (const key of Object.keys(node)) {
		Object.defineProperty(copy, key, {
			value: readKey(node, key),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return copy;
}

/**
 * An own key's value, getter included.
 *
 * Reading the descriptor's `value` answered `undefined` for an accessor, so
 * the walk stopped there while the line, written later, ran the getter and
 * printed the secret behind it in clear. Upstream reads `source[key]`; so does
 * this. A getter that throws cannot be written either, and is not allowed to
 * take the line down with it.
 */
function readKey(node: object, key: string): unknown {
	try {
		return Reflect.get(node, key);
	} catch {
		return "[unreadable]";
	}
}

function writeKey(
	node: Record<string, unknown> | unknown[],
	key: string,
	value: unknown,
): void {
	if (Array.isArray(node)) {
		const index = Number(key);
		if (Number.isInteger(index)) node[index] = value;
		return;
	}
	if (Object.hasOwn(node, key)) {
		// The copy's own field: no setter can be behind it.
		node[key] = value;
		return;
	}
	Object.defineProperty(node, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}
