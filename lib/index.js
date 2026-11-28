/**
 * dsh-utf8-output — repair OEM-codepage output from the host subprocess service.
 *
 * Root cause it works around: @deepseek-ai/dsh-subprocess-local/lib/output.js
 * decodes collected bytes with a bare Buffer#toString("utf8"), so Windows
 * console children written in CP936/GBK (Chinese) turn into U+FFFD and the
 * damage is irreversible.
 *
 * This plugin does NOT patch the core module. It hooks the cordis
 * "subprocess" service: every handle it returns exposes .collected.stdout /
 * .collected.stderr (OutputCollector instances keeping the raw chunks), so a
 * replacement readFrom()/finalize() can re-decode the original bytes.
 *
 * The service object is shared across plugins (cordis returns per-plugin
 * proxies over one instance), so patching it once here also covers cached
 * service references held by other plugins, e.g. dsh-ops.
 *
 * Known limits (see README): only the GB18030/GBK (CP936) decoder is
 * implemented; other OEM code pages stay as stock output. UTF-16LE output and
 * GBK bytes that happen to be valid UTF-8 cannot be told apart from UTF-8
 * without out-of-band knowledge.
 *
 * Scope (local variant): only confined `read-only` executions are repaired.
 * On Windows the ACL sandbox forces PowerShell into ConstrainedLanguage under
 * read-only, its UTF-8 output preamble then fails, and the shell falls back to
 * the OEM code page — the exact condition this plugin repairs. Every other
 * shape (workspace-write, danger-full-access, unconfined spawns, custom
 * runners) keeps the stock decode untouched.
 */

const REPLACEMENT = "\uFFFD";

/** Shared empty buffer for "nothing was cut at this edge". */
const EMPTY = Buffer.alloc(0);

export const name = "dsh-utf8-output";

/** cordis: wait for the service instead of racing plugin load order. */
export const inject = ["subprocess"];

/** One UTF-8 character occupies at most 4 bytes, so at most 3 bytes of a
 * cut character can survive at a window edge. */
const MAX_EDGE_DAMAGE = 3;

/** Sandbox modes whose confined output this variant repairs. */
const REPAIRED_SANDBOX_MODES = new Set(["read-only"]);

/**
 * Read the sandbox mode out of one spawn spec's argv when it is the documented
 * Windows ACL runner form:
 *
 *   <node> <runner> --workspace <dir> --temp <dir> --mode <mode>
 *          [--write-sid ... --temp-write-sid ...] -- <actual argv...>
 *
 * The mode travels per call with the wrapped argv — the subprocess spec itself
 * carries no sandbox facts. Unconfined spawns (danger-full-access) and custom
 * runner forms carry no `--mode` marker and report null.
 * @param {unknown} spec spawn spec handed to ctx.subprocess.spawn
 * @returns {string | null} the sandbox mode, or null when it cannot be read
 */
function sandboxModeOf(spec) {
	const argv = spec?.argv;
	if (!Array.isArray(argv)) return null;
	const separator = argv.indexOf("--");
	if (separator < 0) return null;
	const modeIndex = argv.indexOf("--mode");
	if (modeIndex < 0 || modeIndex >= separator) return null;
	const head = argv.slice(0, separator);
	if (!head.includes("--workspace") || !head.includes("--temp")) return null;
	const mode = argv[modeIndex + 1];
	return mode === "read-only" || mode === "workspace-write" || mode === "danger-full-access" ? mode : null;
}

/**
 * Whether one spawn's collected output should be re-decoded. A spec without a
 * recognizable runner argv cannot be attributed to a sandbox mode, so it keeps
 * the stock behavior instead of guessing.
 * @param {unknown} spec spawn spec handed to ctx.subprocess.spawn
 * @returns {boolean}
 */
function shouldRepair(spec) {
	const mode = sandboxModeOf(spec);
	return mode !== null && REPAIRED_SANDBOX_MODES.has(mode);
}

// TextDecoder construction is not free, and every read would otherwise build
// up to four of them. The decoders are stateless when used with decode() and
// no { stream: true }.
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });
const GB18030_LOOSE = new TextDecoder("gb18030");

/**
 * @param {Buffer} buf
 * @returns {string | null} decoded text, or null when the bytes are not UTF-8
 */
function decodeUtf8Strict(buf) {
	try {
		return UTF8_STRICT.decode(buf);
	} catch {
		return null;
	}
}

/**
 * Length of an incomplete GB18030 character at the end of `buf`, or 0 when the
 * tail is a whole character (or plain garbage).
 *
 * GB18030 has a 2-byte form (lead 0x81-0xFE, trail 0x40-0xFE without 0x7F) and
 * a 4-byte form (lead 0x81-0xFE, digit 0x30-0x39, lead 0x81-0xFE, digit
 * 0x30-0x39). A stream cut at a read boundary can therefore end after 1, 2 or 3
 * bytes of a character. A digit is never a valid 2-byte trail, so the longest
 * matching shape is unambiguous.
 * @param {Buffer} buf
 * @returns {number} 1-3 cut bytes, or 0 when nothing is provably cut
 */
function incompleteGbkTailLength(buf) {
	const n = buf.length;
	if (n === 0) return 0;
	if (n >= 3 && isGbkLead(buf[n - 3]) && isGbkDigit(buf[n - 2]) && isGbkLead(buf[n - 1])) return 3;
	if (n >= 2 && isGbkLead(buf[n - 2]) && isGbkDigit(buf[n - 1])) return 2;
	if (isGbkLead(buf[n - 1])) return 1;
	return 0;
}

/**
 * @param {number} byte
 * @returns {boolean} the byte can start a GB18030 sequence
 */
function isGbkLead(byte) {
	return byte >= 0x81 && byte <= 0xfe;
}

/**
 * @param {number} byte
 * @returns {boolean} the byte is a 4-byte-form digit
 */
function isGbkDigit(byte) {
	return byte >= 0x30 && byte <= 0x39;
}

/**
 * Decode one GB18030 window, tolerating a character cut at the tail.
 *
 * The tail is the dangerous edge. Treating "the whole window decodes without
 * U+FFFD" as the validity test meant that ONE trailing lead byte made a
 * perfectly readable window fail that test, so the window fell through to a
 * UTF-8 misread and every character in it became mojibake. Here a provably cut
 * tail is set aside as `carry`, the readable prefix survives, and the collector
 * glues the leftover bytes onto its next read.
 * @param {Buffer} buf
 * @param {boolean} allowTail when false, a cut tail is a failure instead of a carry
 * @returns {{text: string, carry: Buffer} | null} null when the window is not GB18030
 */
function decodeGbkWindow(buf, allowTail) {
	const whole = GB18030_LOOSE.decode(buf);
	if (!whole.includes(REPLACEMENT)) return { text: whole, carry: EMPTY };
	if (!allowTail) return null;
	const cut = incompleteGbkTailLength(buf);
	if (cut === 0) return null;
	const text = GB18030_LOOSE.decode(buf.subarray(0, buf.length - cut));
	if (text.includes(REPLACEMENT)) return null;
	// Copy: the carry outlives this window and the collector reuses its chunks.
	return { text, carry: Buffer.from(buf.subarray(buf.length - cut)) };
}

/**
 * Number of continuation bytes (0x80-0xBF) the buffer starts with, capped at
 * the longest possible cut multi-byte character.
 * @param {Buffer} buf
 * @returns {number}
 */
function leadingContinuationRun(buf) {
	let run = 0;
	while (run < MAX_EDGE_DAMAGE && run < buf.length && buf[run] >= 0x80 && buf[run] <= 0xbf) run += 1;
	return run;
}

/**
 * Length of an unfinished UTF-8 sequence at the end of the buffer, or 0 when
 * the last bytes form a complete character (or plain invalid bytes).
 * @param {Buffer} buf
 * @returns {number}
 */
function incompleteTailLength(buf) {
	let run = 0;
	while (run < MAX_EDGE_DAMAGE && run < buf.length && buf[buf.length - 1 - run] >= 0x80 && buf[buf.length - 1 - run] <= 0xbf) {
		run += 1;
	}
	const leadIndex = buf.length - 1 - run;
	if (leadIndex < 0) return run; // only continuation bytes survive
	const lead = buf[leadIndex];
	let need;
	if (lead >= 0xf0 && lead <= 0xf4) need = 4;
	else if (lead >= 0xe0 && lead <= 0xef) need = 3;
	else if (lead >= 0xc2 && lead <= 0xdf) need = 2;
	else return 0; // ASCII, or a lead no valid sequence uses
	const have = run + 1;
	return have < need ? have : 0;
}

/**
 * GBK characters are two bytes wide. The collector keeps a tail window, so the
 * head can start mid-character (leaving one stray byte).
 *
 * Which edge to trust depends on what the caller knows:
 * - A window whose head was cut has exactly one aligned reading, found by
 *   dropping the stray leading bytes; that full-window reading wins over
 *   keeping a carry, because an unaligned window otherwise decodes cleanly into
 *   the wrong characters.
 * - An aligned window must not skip head bytes at all: the aligned reading is
 *   the only trustworthy one, and a cut tail is simply held back as `carry`.
 * @param {Buffer} buf
 * @param {boolean} headTruncated the caller knows the head may start mid-character
 * @returns {{text: string, carry: Buffer} | null}
 */
function decodeGbk(buf, headTruncated) {
	if (headTruncated) {
		for (const allowTail of [false, true]) {
			for (let skip = 0; skip <= MAX_EDGE_DAMAGE && skip < buf.length; skip += 1) {
				const window = decodeGbkWindow(skip === 0 ? buf : buf.subarray(skip), allowTail);
				if (window != null) return window;
			}
		}
		return null;
	}
	const aligned = decodeGbkWindow(buf, true);
	if (aligned != null) return aligned;
	for (let skip = 1; skip <= MAX_EDGE_DAMAGE && skip < buf.length; skip += 1) {
		const window = decodeGbkWindow(buf.subarray(skip), false);
		if (window != null) return window;
	}
	return null;
}

/**
 * Decode one collected window into text plus the bytes of a character cut at
 * its end.
 * @param {Buffer} buf
 * @param {boolean} headTruncated caller hint: the retained window may begin inside a
 * character, so a stray leading byte has to be dropped before decoding
 * @returns {{text: string, carry: Buffer}} `carry` is empty when nothing was cut
 */
export function decodeStreamChunk(buf, headTruncated) {
	if (buf == null || buf.length === 0) return { text: "", carry: EMPTY };
	const exact = decodeUtf8Strict(buf);
	if (exact != null) return { text: exact, carry: EMPTY };
	const loose = buf.toString("utf8");
	// Edge damage only: cutting the partial character at either edge leaves
	// clean UTF-8, so keep the loose text (it already carries the replacement).
	const head = leadingContinuationRun(buf);
	if (head > 0 && head < buf.length && decodeUtf8Strict(buf.subarray(head)) != null) return { text: loose, carry: EMPTY };
	const tail = incompleteTailLength(buf);
	if (tail > 0 && tail < buf.length && decodeUtf8Strict(buf.subarray(0, buf.length - tail)) != null) {
		// The tail is a cut UTF-8 character: keep its bytes so the next read can
		// finish it, instead of spending them on a replacement character.
		return { text: buf.subarray(0, buf.length - tail).toString("utf8"), carry: Buffer.from(buf.subarray(buf.length - tail)) };
	}
	// Not UTF-8 under any edge reading: treat it as GBK.
	return decodeGbk(buf, headTruncated) ?? { text: loose, carry: EMPTY };
}

/**
 * Stateless decode of one window.
 *
 * A character cut at the end cannot be completed here, so it surfaces as
 * U+FFFD rather than vanishing. The collector path uses
 * {@link decodeStreamChunk} and carries those bytes into the next read.
 * @param {Buffer} buf
 * @param {boolean} headTruncated
 * @returns {string}
 */
export function decodeStreamText(buf, headTruncated) {
	const { text, carry } = decodeStreamChunk(buf, headTruncated);
	return carry.length === 0 ? text : text + REPLACEMENT;
}

/**
 * @param {unknown} value
 * @returns {Buffer | null}
 */
function asBuffer(value) {
	if (Buffer.isBuffer(value)) return value;
	if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	return null;
}

/**
 * Read one collector's retained raw tail and its position in the full stream.
 *
 * Host cores expose this through snapshot(); older published builds
 * (e.g. @deepseek-ai/dsh-subprocess-local 0.0.1-rc.1) keep the same chunks /
 * total fields without the method, so read them directly before giving up.
 * @param {object} collector OutputCollector instance
 * @returns {{bytes: Buffer, totalBytes: number} | null}
 */
function readTail(collector) {
	try {
		if (typeof collector.snapshot === "function") {
			const snap = collector.snapshot();
			const bytes = asBuffer(snap?.bytes);
			if (bytes != null) {
				const total = Number.isFinite(snap?.totalBytes) ? snap.totalBytes : bytes.length;
				// A window cannot start before the stream; clamping keeps a bogus
				// total (total < retained bytes) from shifting every offset.
				return { bytes, totalBytes: Math.max(total, bytes.length) };
			}
		}
		const chunks = collector.chunks;
		if (Array.isArray(chunks) && chunks.length > 0) {
			const parts = [];
			for (const chunk of chunks) {
				const buffer = asBuffer(chunk);
				if (buffer == null) {
					parts.length = 0;
					break;
				}
				parts.push(buffer);
			}
			if (parts.length > 0) {
				const bytes = Buffer.concat(parts);
				const total = Number.isFinite(collector.total) ? collector.total : bytes.length;
				return { bytes, totalBytes: Math.max(total, bytes.length) };
			}
		}
	} catch {
		// A collector that cannot be inspected keeps the stock decode.
	}
	return null;
}

/**
 * @param {string} message
 * @param {unknown} error
 */
function createWarn(ctx) {
	let reported = false;
	return (message, error) => {
		if (reported) return;
		reported = true;
		try {
			const logger = ctx?.logger;
			if (typeof logger?.warn === "function") logger.warn(`dsh-utf8-output: ${message}`, error);
			else if (typeof console?.warn === "function") console.warn(`dsh-utf8-output: ${message}`, error);
		} catch {
			// Logging must never break plugin load.
		}
	};
}

/**
 * Re-decode one collector's reads from its retained raw bytes.
 * @param {object} collector OutputCollector instance
 * @param {(message: string, error?: unknown) => void} warn
 */
function patchCollector(collector, warn) {
	if (!collector || collector.__utf8OutputPatched) return;
	try {
		Object.defineProperty(collector, "__utf8OutputPatched", { value: true, configurable: true });
	} catch {
		return;
	}
	// A read that ends inside a multi-byte character hands the leftover bytes to
	// the next read through this carry. Re-decoding each window from scratch used
	// to treat one cut byte as proof that the window was not GBK at all, turning
	// the whole window into a UTF-8 misread.
	let carry = EMPTY;

	const readFrom = typeof collector.readFrom === "function" ? collector.readFrom.bind(collector) : undefined;
	if (readFrom) {
		collector.readFrom = function patchedReadFrom(fromByte) {
			const result = readFrom(fromByte);
			// NaN/undefined would make every offset comparison lie; leave the
			// stock result alone instead of re-sending the whole tail.
			if (result == null || !Number.isFinite(fromByte)) return result;
			try {
				const tail = readTail(collector);
				if (tail == null || tail.bytes.length === 0) return result;
				// The retained window drops whole chunks from its head, so only a
				// truncated window can start inside a character; a continuation read
				// is aligned because the previous read either stopped on a boundary
				// or handed its leftovers over as `carry`.
				const headTruncated = tail.totalBytes > tail.bytes.length;
				const windowStart = tail.totalBytes - tail.bytes.length;
				const index = fromByte - windowStart;
				if (index < 0) {
					// The window slid between the stock read and this snapshot. When
					// the stock call still reported a lossless read, its text is the
					// correct slice: re-decoding the tail would duplicate bytes.
					// A carry belongs to a window this read no longer owns.
					carry = EMPTY;
					if (result.lossy === false) return result;
					return { ...result, text: decodeStreamChunk(tail.bytes, headTruncated).text, lossy: true };
				}
				if (index >= tail.bytes.length) return result;
				// fromByte 0 asks for the window from its start, not for a
				// continuation: bytes held back for a later read are still inside
				// this window, so replaying them would duplicate text.
				if (index === 0) carry = EMPTY;
				const slice = index === 0 ? tail.bytes : tail.bytes.subarray(index);
				const merged = carry.length === 0 ? slice : Buffer.concat([carry, slice]);
				const decoded = decodeStreamChunk(merged, index === 0 && headTruncated);
				carry = decoded.carry;
				return { ...result, text: decoded.text, lossy: false };
			} catch (error) {
				carry = EMPTY;
				warn("failed to re-decode subprocess output", error);
				return result;
			}
		};
	}

	const finalize = typeof collector.finalize === "function" ? collector.finalize.bind(collector) : undefined;
	if (finalize) {
		collector.finalize = function patchedFinalize() {
			const result = finalize();
			try {
				const tail = readTail(collector);
				if (tail != null && tail.bytes.length > 0 && result != null && typeof result === "object") {
					// The final read describes the whole retained tail, so a carry
					// from an earlier incremental read is already part of it.
					carry = EMPTY;
					result.text = decodeStreamChunk(tail.bytes, tail.totalBytes > tail.bytes.length).text;
				}
			} catch (error) {
				warn("failed to re-decode the final subprocess output", error);
			}
			return result;
		};
	}
}

/**
 * @param {unknown} handle
 * @param {(message: string, error?: unknown) => void} warn
 */
function patchHandle(handle, warn) {
	try {
		patchCollector(handle?.collected?.stdout, warn);
		patchCollector(handle?.collected?.stderr, warn);
	} catch (error) {
		warn("failed to patch the subprocess handle", error);
	}
}

/**
 * @param {object} ctx cordis context
 */
export function apply(ctx) {
	// Windows OEM code pages are the only problem this plugin repairs; on other
	// platforms stock UTF-8 decoding is already correct, so stay a no-op.
	if (process.platform !== "win32") return;
	const warn = createWarn(ctx);
	const service = ctx?.get?.("subprocess") ?? ctx?.subprocess;
	if (!service || typeof service.spawn !== "function") {
		warn("subprocess service unavailable; OEM-codepage repair is inactive");
		return;
	}
	if (service.__utf8OutputBridged) return;
	// A frozen service can take neither the marker nor the wrapper. Check first so
	// the warning names the real cause instead of the assignment TypeError below.
	if (!Object.isExtensible(service)) {
		warn("subprocess service is frozen; OEM-codepage repair is inactive");
		return;
	}
	const spawn = service.spawn;
	const bridgedSpawn = function bridgedSpawn(...args) {
		const handle = spawn.apply(this, args);
		// Only confined read-only executions are repaired; the mode rides the
		// wrapped argv, so every other execution keeps the stock decode.
		if (!shouldRepair(args[0])) return handle;
		// A few core builds hand back a promise or a thenable; patch whatever
		// settles instead of silently patching a pending object.
		if (handle != null && typeof handle.then === "function") {
			return handle.then(
				(settled) => {
					patchHandle(settled, warn);
					return settled;
				},
				(error) => {
					throw error;
				},
			);
		}
		patchHandle(handle, warn);
		return handle;
	};
	try {
		service.spawn = bridgedSpawn;
	} catch (error) {
		warn("cannot replace subprocess.spawn; OEM-codepage repair is inactive", error);
		return;
	}
	try {
		// Publish the marker only after the wrapper is really installed. Writing it
		// first left "already bridged" behind whenever the assignment threw, and the
		// next load skipped the repair at the check above without any warning.
		Object.defineProperty(service, "__utf8OutputBridged", { value: true, configurable: true });
	} catch (error) {
		// Without a marker the next instance would wrap this one again, so undo the
		// wrapper and stay a stock service instead of double-decoding.
		try {
			service.spawn = spawn;
		} catch {}
		warn("subprocess service is frozen; OEM-codepage repair is inactive", error);
		return;
	}
	const restore = () => {
		try {
			// The marker belongs to our wrapper. Someone else may have re-bridged on
			// top of it, and clearing their marker would let the next load wrap again.
			if (service.spawn !== bridgedSpawn) return;
			service.spawn = spawn;
			delete service.__utf8OutputBridged;
		} catch (error) {
			warn("failed to restore subprocess.spawn", error);
		}
	};
	// Without this, a plugin reload leaves the stale wrapper (and its bridge
	// marker) in place, so the new instance would install nothing.
	if (typeof ctx?.on === "function") ctx.on("dispose", restore);
}
