import assert from "node:assert/strict";
import test from "node:test";
import { apply as install } from "../lib/index.js";

// The patch is Windows-only (AGENTS.md). Run every wiring test as win32 so the
// suite is meaningful on Linux CI, and let the platform tests below switch the
// reported platform explicitly.
const withPlatform = (platform, fn) => {
	const original = process.platform;
	if (original !== platform) Object.defineProperty(process, "platform", { value: platform, configurable: true });
	try {
		return fn();
	} finally {
		if (original !== platform) Object.defineProperty(process, "platform", { value: original, configurable: true });
	}
};
const apply = (ctx) => withPlatform("win32", () => install(ctx));

const REPLACEMENT = "\uFFFD";
const GBK_ZHONGWEN = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xd6, 0xd0, 0xce, 0xc4]);

/**
 * The argv a Windows ACL sandbox runner spawns for one read-only command; the
 * bridge repairs output only for this wrapped shape (see lib/index.js).
 */
const READ_ONLY_SPEC = {
	argv: [
		"node",
		"C:\\dsh\\@deepseek-ai\\dsh-sandbox-windows-acl\\lib\\runner.js",
		"--workspace",
		"C:\\ws",
		"--temp",
		"C:\\Temp",
		"--mode",
		"read-only",
		"--",
		"pwsh",
		"-Command",
		"Get-ChildItem",
	],
};

/**
 * Minimal stand-in for the host OutputCollector: a bounded tail window plus
 * the same readFrom/finalize/snapshot contract the plugin relies on.
 */
function makeCollector(full, maxBytes = 4096) {
	const bytes = full.length > maxBytes ? full.subarray(full.length - maxBytes) : full;
	const windowStart = full.length - bytes.length;
	return {
		snapshot: () => ({ bytes, totalBytes: full.length }),
		readFrom(fromByte) {
			const offset = Math.max(0, fromByte - windowStart);
			return { text: bytes.subarray(offset).toString("utf8"), lossy: fromByte < windowStart };
		},
		finalize() {
			return { text: bytes.toString("utf8"), lossy: false };
		},
	};
}

function makeCtx(full, maxBytes = 4096) {
	const service = {
		spawn(spec = READ_ONLY_SPEC) {
			return { collected: { stdout: makeCollector(full, maxBytes), stderr: makeCollector(Buffer.alloc(0)) } };
		},
	};
	const ctx = { get: (name) => (name === "subprocess" ? service : undefined) };
	apply(ctx);
	return ctx;
}

const count = (text) => (text.match(/\uFFFD/g) || []).length;
const cjk = (text) => (text.match(/[\u4e00-\u9fff]/g) || []).length;

test("colon: gbk output is repaired through the service", () => {
	const ctx = makeCtx(GBK_ZHONGWEN);
	const handle = ctx.get("subprocess").spawn(READ_ONLY_SPEC);
	assert.equal(handle.collected.stdout.readFrom(0).text, "测试中文");
});

test("finalize is repaired too", () => {
	const ctx = makeCtx(GBK_ZHONGWEN);
	const handle = ctx.get("subprocess").spawn(READ_ONLY_SPEC);
	assert.equal(handle.collected.stdout.finalize().text, "测试中文");
});

test("gbk output larger than the window stays clean", () => {
	const full = Buffer.concat(Array(20000).fill(GBK_ZHONGWEN));
	const ctx = makeCtx(full, 4096);
	const handle = ctx.get("subprocess").spawn(READ_ONLY_SPEC);
	const r = handle.collected.stdout.readFrom(0);
	assert.equal(count(r.text), 0, "no replacement characters");
	assert.equal(cjk(r.text), 2048);
	assert.equal(r.lossy, true);
});

test("utf-8 output larger than the window is not mistaken for gbk", () => {
	const full = Buffer.from("测试中文".repeat(5000), "utf8");
	const ctx = makeCtx(full, 4097);
	const handle = ctx.get("subprocess").spawn(READ_ONLY_SPEC);
	const r = handle.collected.stdout.readFrom(0);
	assert.ok(count(r.text) <= 3);
	assert.ok(cjk(r.text) > 1000);
	assert.ok(r.text.endsWith("测试中文"));
});

test("plain utf-8 and ascii pass through", () => {
	const ctx = makeCtx(Buffer.from("hello 测试中文\n", "utf8"));
	const handle = ctx.get("subprocess").spawn(READ_ONLY_SPEC);
	assert.equal(handle.collected.stdout.readFrom(0).text, "hello 测试中文\n");
});

test("partial readFrom gets the same clean decode", () => {
	const ctx = makeCtx(Buffer.concat([GBK_ZHONGWEN, Buffer.from("tail\n")]));
	const handle = ctx.get("subprocess").spawn(READ_ONLY_SPEC);
	const r = handle.collected.stdout.readFrom(8);
	assert.equal(r.text, "tail\n");
});

test("apply is idempotent and keeps the handle identity", () => {
	const full = GBK_ZHONGWEN;
	const ctx = makeCtx(full);
	const svc = ctx.get("subprocess");
	const before = svc.spawn;
	apply(ctx);
	assert.equal(svc.spawn, before, "second apply must not re-wrap");
	const marker = new Date();
	assert.ok(svc.spawn({ ...READ_ONLY_SPEC, marker }) !== undefined);
});
/**
 * Older published cores (e.g. @deepseek-ai/dsh-subprocess-local 0.0.1-rc.1)
 * keep the chunks/total fields but expose no snapshot(); the plugin must fall
 * back to them instead of silently returning the stock lossy text.
 */
function makeLegacyCollector(full, maxBytes = 4096) {
	const bytes = full.length > maxBytes ? full.subarray(full.length - maxBytes) : full;
	const windowStart = full.length - bytes.length;
	return {
		chunks: [bytes],
		bytes: bytes.length,
		total: full.length,
		readFrom(fromByte) {
			const offset = Math.max(0, fromByte - windowStart);
			return { text: bytes.subarray(offset).toString("utf8"), lossy: fromByte < windowStart };
		},
		finalize() {
			return { text: bytes.toString("utf8"), lossy: false };
		},
	};
}

test("collector without snapshot() still decodes from chunks/total", () => {
	const service = {
		spawn(spec = READ_ONLY_SPEC) {
			return { collected: { stdout: makeLegacyCollector(GBK_ZHONGWEN), stderr: makeLegacyCollector(Buffer.alloc(0)) } };
		},
	};
	const ctx = { get: (name) => (name === "subprocess" ? service : undefined) };
	apply(ctx);
	const handle = ctx.get("subprocess").spawn(READ_ONLY_SPEC);
	assert.equal(handle.collected.stdout.readFrom(0).text, "测试中文");
	assert.equal(handle.collected.stdout.finalize().text, "测试中文");
});

test("legacy collector keeps a large gbk window clean", () => {
	const full = Buffer.concat(Array(20000).fill(GBK_ZHONGWEN));
	const service = {
		spawn(spec = READ_ONLY_SPEC) {
			return { collected: { stdout: makeLegacyCollector(full, 4096), stderr: makeLegacyCollector(Buffer.alloc(0)) } };
		},
	};
	const ctx = { get: (name) => (name === "subprocess" ? service : undefined) };
	apply(ctx);
	const r = ctx.get("subprocess").spawn(READ_ONLY_SPEC).collected.stdout.readFrom(0);
	assert.equal(count(r.text), 0);
	assert.equal(cjk(r.text), 2048);
});
/* ---- robustness: window races, malformed state, lifecycle ---- */

test("a window slide between read and snapshot does not duplicate bytes", () => {
	const collector = (() => {
		let full = Buffer.from("a".repeat(100), "utf8");
		let appended = false;
		return {
			snapshot() {
				const bytes = full.subarray(full.length - 60);
				return { bytes, totalBytes: full.length };
			},
			readFrom(fromByte) {
				const windowStart = full.length - 60;
				const bytes = full.subarray(windowStart);
				const result = { text: bytes.subarray(fromByte - windowStart).toString("utf8"), lossy: fromByte < windowStart, nextOffset: full.length };
				if (!appended) {
					appended = true;
					full = Buffer.concat([full, Buffer.from("bbbbbbbb")]);
				}
				return result;
			},
			finalize() {
				return { text: "", truncated: false };
			},
		};
	})();
	const service = { spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: collector, stderr: null } }) };
	apply({ get: (name) => (name === "subprocess" ? service : undefined) });
	const r = service.spawn(READ_ONLY_SPEC).collected.stdout.readFrom(44);
	assert.equal(r.text.length, 56, "only the requested slice, never the larger tail");
	assert.equal(r.lossy, false);
});

test("a total shorter than the retained window does not shift offsets", () => {
	const bytes = Buffer.from("测试中文", "utf8");
	const collector = {
		snapshot: () => ({ bytes, totalBytes: 4 }),
		readFrom: () => ({ text: bytes.toString("utf8"), lossy: false, nextOffset: bytes.length }),
		finalize: () => ({ text: bytes.toString("utf8"), truncated: false }),
	};
	const service = { spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: collector, stderr: null } }) };
	apply({ get: (name) => (name === "subprocess" ? service : undefined) });
	assert.equal(service.spawn(READ_ONLY_SPEC).collected.stdout.readFrom(0).text, "测试中文");
	assert.equal(service.spawn(READ_ONLY_SPEC).collected.stdout.finalize().text, "测试中文");
});

test("a non-finite offset leaves the stock result untouched", () => {
	const ctx = makeCtx(GBK_ZHONGWEN);
	const stdout = ctx.get("subprocess").spawn(READ_ONLY_SPEC).collected.stdout;
	const r = stdout.readFrom(Number.NaN);
	assert.equal(r.text, GBK_ZHONGWEN.toString("utf8"), "no whole-tail re-send");
});

test("a frozen service warns once and keeps the stock behaviour", () => {
	const warnings = [];
	const service = Object.freeze({ spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: makeCollector(GBK_ZHONGWEN), stderr: null } }) });
	const ctx = { get: () => service, logger: { warn: (...args) => warnings.push(args) } };
	assert.doesNotThrow(() => apply(ctx));
	assert.equal(warnings.length, 1);
	assert.match(String(warnings[0][0]), /frozen/);
});

test("a promise-returning spawn is patched after it settles", async () => {
	const service = { spawn: async (spec = READ_ONLY_SPEC) => ({ collected: { stdout: makeCollector(GBK_ZHONGWEN), stderr: null } }) };
	apply({ get: () => service });
	const handle = await service.spawn(READ_ONLY_SPEC);
	assert.equal(handle.collected.stdout.readFrom(0).text, "测试中文");
});

test("dispose restores the original spawn", () => {
	const collected = makeCollector(GBK_ZHONGWEN);
	const service = { spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: collected, stderr: null } }) };
	const handlers = {};
	const ctx = { get: () => service, on: (event, fn) => { handlers[event] = fn; } };
	const original = service.spawn;
	apply(ctx);
	assert.notEqual(service.spawn, original);
	handlers.dispose();
	assert.equal(service.spawn, original);
	assert.equal(service.spawn(READ_ONLY_SPEC).collected.stdout.readFrom(0).text, GBK_ZHONGWEN.toString("utf8"));
});

test("dispose clears the bridge marker so a reload re-installs the patch", () => {
	const collected = makeCollector(GBK_ZHONGWEN);
	const service = { spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: collected, stderr: null } }) };
	const handlers = {};
	const ctx = { get: () => service, on: (event, fn) => { handlers[event] = fn; } };
	const original = service.spawn;
	apply(ctx);
	handlers.dispose();
	assert.equal(service.__utf8OutputBridged, undefined, "dispose must not leave a stale bridge marker");
	apply(ctx);
	assert.equal(service.__utf8OutputBridged, true);
	assert.notEqual(service.spawn, original, "a reload must bridge again");
	assert.equal(service.spawn(READ_ONLY_SPEC).collected.stdout.readFrom(0).text, "测试中文");
	handlers.dispose();
	assert.equal(service.spawn, original);
});

test("apply is a no-op on non-Windows platforms", () => {
	for (const platform of ["linux", "darwin", "freebsd"]) {
		const service = { spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: makeCollector(GBK_ZHONGWEN), stderr: null } }) };
		const original = service.spawn;
		withPlatform(platform, () => install({ get: () => service }));
		assert.equal(service.spawn, original, `spawn must stay untouched on ${platform}`);
		assert.equal(service.__utf8OutputBridged, undefined);
		assert.equal(service.spawn(READ_ONLY_SPEC).collected.stdout.readFrom(0).text, GBK_ZHONGWEN.toString("utf8"));
	}
});

test("on win32 the bridge is installed and dispose still restores it", () => {
	const service = { spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: makeCollector(GBK_ZHONGWEN), stderr: null } }) };
	const handlers = {};
	const original = service.spawn;
	apply({ get: () => service, on: (event, fn) => { handlers[event] = fn; } });
	assert.equal(service.__utf8OutputBridged, true);
	assert.equal(service.spawn(READ_ONLY_SPEC).collected.stdout.readFrom(0).text, "测试中文");
	handlers.dispose();
	assert.equal(service.spawn, original);
});

test("a bridge that cannot be installed leaves no marker and a later apply retries", () => {
	const service = {};
	const original = (spec = READ_ONLY_SPEC) => ({ collected: { stdout: makeCollector(GBK_ZHONGWEN), stderr: null } });
	// Extensible service, read-only own spawn: the marker can still be defined but
	// the wrapper assignment throws in ESM strict mode.
	Object.defineProperty(service, "spawn", { value: original, writable: false, configurable: true });
	const warnings = [];
	const ctx = { get: () => service, logger: { warn: (...args) => warnings.push(args) } };
	assert.doesNotThrow(() => apply(ctx));
	assert.equal(service.spawn, original, "the stock spawn must stay in place");
	assert.equal(service.__utf8OutputBridged, undefined, "a failed install must not leave the marker behind");
	assert.equal(warnings.length, 1);
	assert.match(String(warnings[0][0]), /cannot replace/);

	// Once the property is writable again (host upgrade, another plugin), the next
	// apply must retry instead of silently trusting a stale marker.
	Object.defineProperty(service, "spawn", { value: original, writable: true, configurable: true });
	apply(ctx);
	assert.equal(service.__utf8OutputBridged, true);
	assert.notEqual(service.spawn, original, "the retry must install the wrapper");
	assert.equal(service.spawn(READ_ONLY_SPEC).collected.stdout.readFrom(0).text, "测试中文");
});

test("dispose keeps the marker when it did not restore the wrapper", () => {
	const service = { spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: makeCollector(GBK_ZHONGWEN), stderr: null } }) };
	const handlers = {};
	apply({ get: () => service, on: (event, fn) => { handlers[event] = fn; } });
	const bridged = service.spawn;
	const foreign = () => bridged();
	// Another wrapper took over the top slot; ours may still be nested under it.
	service.spawn = foreign;
	handlers.dispose();
	assert.equal(service.spawn, foreign, "dispose must not clobber a foreign wrapper");
	assert.equal(service.__utf8OutputBridged, true, "the marker describes our installed bridge and must survive");
});

/* ---- incremental reads: a character split across two reads ---- */

/**
 * A collector whose retained window grows between reads, the way the host's
 * does chunk by chunk. `advance` moves the window end, so a test can put the
 * chunk boundary inside a multi-byte character — the shape the streaming
 * reader hits on long output.
 */
function makeGrowingCollector(full) {
	let total = 0;
	const retained = () => full.subarray(0, total);
	return {
		advance(size) {
			total = size;
		},
		snapshot: () => ({ bytes: retained(), totalBytes: total }),
		readFrom(fromByte) {
			const bytes = retained();
			return { text: bytes.subarray(Math.max(0, fromByte)).toString("utf8"), nextOffset: total, lossy: false };
		},
		finalize() {
			return { text: retained().toString("utf8"), truncated: false };
		},
	};
}

/** Install the bridge over one growing collector and return its stdout reader. */
function growingReader(full) {
	const collector = makeGrowingCollector(full);
	const service = { spawn: (spec = READ_ONLY_SPEC) => ({ collected: { stdout: collector, stderr: null } }) };
	apply({ get: (name) => (name === "subprocess" ? service : undefined) });
	return { collector, stdout: service.spawn(READ_ONLY_SPEC).collected.stdout };
}

test("a gbk character split across two reads is reassembled", () => {
	// 测试中文 = B2E2 CAD4 D6D0 CEC4; landing after byte 5 splits 中 (D6 D0).
	const full = Buffer.concat([GBK_ZHONGWEN, Buffer.from("\n")]);
	const { collector, stdout } = growingReader(full);
	collector.advance(5);
	const first = stdout.readFrom(0);
	collector.advance(full.length);
	const second = stdout.readFrom(first.nextOffset);
	assert.equal(first.text + second.text, "测试中文\n");
});

test("every chunk boundary in a gbk stream decodes back to the same text", () => {
	// Regression: a boundary inside a character used to make that read's whole
	// window fall back to a UTF-8 misread, so the stream came out as mojibake
	// from the boundary onwards.
	const full = Buffer.concat([GBK_ZHONGWEN, GBK_ZHONGWEN, Buffer.from("\n")]);
	const expected = "测试中文测试中文\n";
	for (let split = 1; split < full.length; split += 1) {
		const { collector, stdout } = growingReader(full);
		collector.advance(split);
		const first = stdout.readFrom(0);
		collector.advance(full.length);
		const second = stdout.readFrom(first.nextOffset);
		assert.equal(first.text + second.text, expected, "split at byte " + split);
	}
});

test("a from-zero read after a carry does not replay the held bytes", () => {
	const full = Buffer.concat([GBK_ZHONGWEN, Buffer.from("\n")]);
	const { collector, stdout } = growingReader(full);
	collector.advance(5);
	stdout.readFrom(0); // holds back the lead byte of 中
	collector.advance(full.length);
	assert.equal(stdout.readFrom(0).text, "测试中文\n", "a full read must not duplicate the carry");
	assert.equal(stdout.finalize().text, "测试中文\n", "finalize describes the whole window too");
});
