import { describe, expect, it } from "vitest";
import { Logger } from "../../src/Logger.js";
import { stringifyRecord } from "../../src/stringify.js";
import type { LogChannel, LogEntry } from "../../src/types.js";

class Capture implements LogChannel {
	readonly name = "capture";
	readonly entries: LogEntry[] = [];
	write(entry: LogEntry): void {
		this.entries.push(entry);
	}
}

/** Log `merging` through `paths` and hand back the JSON line as written. */
function line(paths: string[], merging: Record<string, unknown>): string {
	const capture = new Capture();
	new Logger({ level: "info", channels: [capture], redact: paths }).info(
		merging,
		"line",
	);
	const [entry] = capture.entries;
	if (entry === undefined) throw new Error("nothing logged");
	return stringifyRecord(entry);
}

class User {
	email = "a@b.c";
	passwordHash = "$argon2id$secret";
	apiToken = "tok_live";
	toJSON(): Record<string, unknown> {
		return { email: this.email };
	}
}

describe("spectrum > redaction keeps what the redacted object is", () => {
	it("keeps a model's toJSON when a path matches inside it", () => {
		const out = line(["user.apiToken"], { user: new User() });
		expect(out).toContain('"user":{"email":"a@b.c"}');
		expect(out).not.toContain("argon2id");
		expect(out).not.toContain("tok_live");
	});

	it("still censors a field the toJSON exposes", () => {
		class Exposing {
			token = "tok_live";
			toJSON(): Record<string, unknown> {
				return { token: this.token };
			}
		}
		const out = line(["thing.token"], { thing: new Exposing() });
		expect(out).toContain('"thing":{"token":"[Redacted]"}');
	});

	it("keeps the prototype through a wildcard segment", () => {
		const out = line(["*.apiToken"], {
			user: new User(),
			other: { apiToken: "x" },
		});
		expect(out).toContain('"user":{"email":"a@b.c"}');
		expect(out).toContain('"other":{"apiToken":"[Redacted]"}');
	});

	it("writes a Date under a wildcard path as an ISO string", () => {
		const at = new Date("2026-01-02T03:04:05.000Z");
		const out = line(["meta.*.secret"], {
			meta: { at, creds: { secret: "s" } },
		});
		expect(out).toContain('"at":"2026-01-02T03:04:05.000Z"');
		expect(out).toContain('"secret":"[Redacted]"');
	});

	it("does not run a prototype setter while copying", () => {
		let setterRan = false;
		class Guarded {
			secret = "s";
			plain = "p";
			set trap(_value: unknown) {
				setterRan = true;
			}
		}
		const guarded = new Guarded();
		Object.defineProperty(guarded, "trap", {
			value: 1,
			enumerable: true,
			writable: true,
		});
		const out = line(["g.secret"], { g: guarded });
		expect(setterRan).toBe(false);
		expect(out).toContain('"secret":"[Redacted]"');
		expect(out).toContain('"trap":1');
	});

	it("leaves the caller's object untouched", () => {
		const user = new User();
		line(["user.apiToken"], { user });
		expect(user.apiToken).toBe("tok_live");
	});
});

describe("spectrum > redaction through accessors", () => {
	function withHeaders(): Record<string, unknown> {
		const req: Record<string, unknown> = { id: 1 };
		Object.defineProperty(req, "headers", {
			enumerable: true,
			get: () => ({ authorization: "Bearer SECRET", accept: "*/*" }),
		});
		return req;
	}

	it("censors a secret reached through an own getter", () => {
		const out = line(["req.headers.authorization"], { req: withHeaders() });
		expect(out).not.toContain("SECRET");
		expect(out).toContain('"authorization":"[Redacted]"');
		expect(out).toContain('"accept":"*/*"');
	});

	it("censors a getter-backed value named by the last segment", () => {
		const out = line(["req.headers"], { req: withHeaders() });
		expect(out).not.toContain("SECRET");
		expect(out).toContain('"headers":"[Redacted]"');
	});

	it("keeps the line when a getter on the path throws", () => {
		const req: Record<string, unknown> = { id: 1 };
		Object.defineProperty(req, "headers", {
			enumerable: true,
			get: () => {
				throw new Error("no");
			},
		});
		const out = line(["req.headers.authorization"], { req, kept: true });
		expect(out).toContain('"kept":true');
	});
});

describe("spectrum > several paths into the same object", () => {
	it("censors each of them, the caller's object untouched", () => {
		const req = { headers: { authorization: "A", cookie: "C", host: "h" } };
		const out = line(["req.headers.authorization", "req.headers.cookie"], {
			req,
		});
		expect(out).toContain(
			'"headers":{"authorization":"[Redacted]","cookie":"[Redacted]","host":"h"}',
		);
		expect(req.headers).toEqual({ authorization: "A", cookie: "C", host: "h" });
	});

	it("censors an object only where a path reaches it", () => {
		const shared = { token: "t", id: 1 };
		const out = line(["a.token", "a.id"], { a: shared, b: shared });
		expect(out).toContain('"a":{"token":"[Redacted]","id":"[Redacted]"}');
		expect(out).toContain('"b":{"token":"t","id":1}');
	});

	it("never writes to a value a censor function was handed", () => {
		const kept: unknown[] = [];
		const capture = new Capture();
		new Logger({
			level: "info",
			channels: [capture],
			redact: {
				paths: ["a.b.x", "a.b", "a.b.y"],
				censor: (value, path) => {
					if (path.length === 2) kept.push(value);
					return path.length === 2 ? value : "C";
				},
			},
		}).info({ a: { b: { x: 1, y: 2 } } }, "line");
		expect(kept).toEqual([{ x: "C", y: 2 }]);
		expect(capture.entries[0]?.a).toEqual({ b: { x: "C", y: "C" } });
	});
});
