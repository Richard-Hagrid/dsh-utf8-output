import assert from "node:assert/strict";
import test from "node:test";
import { apply as install } from "../lib/index.js";

// The bridge is Windows-only, so every gate test simulates win32 the same way
// the wiring suite does.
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

const GBK_ZHONGWEN = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xd6, 0xd0, 0xce, 0xc4]);
/** Stock decode: the bytes are not UTF-8, so the core collector shows U+FFFD. */
const STOCK = GBK_ZHONGWEN.toString("utf8");

function makeCollector() {
	return {
		snapshot: () => ({ bytes: GBK_ZHONGWEN, totalBytes: GBK_ZHONGWEN.length }),
		readFrom: () => ({ text: STOCK, lossy: false }),
		finalize: () => ({ text: STOCK }),
	};
}

function makeService() {
	const service = {
		spawn: () => ({ collected: { stdout: makeCollector(), stderr: makeCollector() } }),
	};
	apply({ get: (name) => (name === "subprocess" ? service : undefined) });
	return service;
}

/** The wrapped argv the Windows ACL runner spawns for one confined command. */
function runnerSpec(mode, command = ["pwsh", "-NoLogo", "-Command", "Get-ChildItem"]) {
	return {
		argv: ["node", "C:\\dsh\\dsh-sandbox-windows-acl\\lib\\runner.js", "--workspace", "C:\\ws", "--temp", "C:\\Temp", "--mode", mode, "--", ...command],
	};
}

test("read-only runner output is repaired", () => {
	const service = makeService();
	assert.equal(service.spawn(runnerSpec("read-only")).collected.stdout.readFrom(0).text, "测试中文");
});

test("workspace-write runner output keeps the stock decode", () => {
	const service = makeService();
	assert.equal(service.spawn(runnerSpec("workspace-write")).collected.stdout.readFrom(0).text, STOCK);
});

test("danger-full-access runner-shaped output keeps the stock decode", () => {
	const service = makeService();
	assert.equal(service.spawn(runnerSpec("danger-full-access")).collected.stdout.readFrom(0).text, STOCK);
});

test("an unconfined spawn keeps the stock decode", () => {
	const service = makeService();
	assert.equal(service.spawn({ argv: ["pwsh", "-NoLogo", "-Command", "Get-ChildItem"] }).collected.stdout.readFrom(0).text, STOCK);
});

test("mode flags after the -- separator do not mark a command as sandboxed", () => {
	const service = makeService();
	const spec = { argv: ["pwsh", "-Command", "x", "--", "--workspace", "a", "--temp", "b", "--mode", "read-only"] };
	assert.equal(service.spawn(spec).collected.stdout.readFrom(0).text, STOCK);
});

test("a partial runner shape without --workspace/--temp keeps the stock decode", () => {
	const service = makeService();
	const spec = { argv: ["node", "runner.js", "--mode", "read-only", "--", "pwsh", "-Command", "x"] };
	assert.equal(service.spawn(spec).collected.stdout.readFrom(0).text, STOCK);
});

test("a spawn without a spec is not repaired", () => {
	const service = makeService();
	assert.equal(service.spawn().collected.stdout.readFrom(0).text, STOCK);
});
