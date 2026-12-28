// Center-controlled idle auto-updater for the default Linux `agy` CLI binary.
// Keeps `AGY_CLI_DISABLE_AUTO_UPDATE=true` on child processes and atomically
// publishes verified upgrades to a single private file `<rootDir>/cli/agy-<arch>`.

import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import semver from "semver";
import { AGENT_NAME, ensureIsolatedProfile, resolveProfile } from "./profile.ts";
import { closeProbeConnection, isAcpRequestTimeoutError } from "./probe-close.ts";
import { AcpConnection, buildAcpChildEnv } from "./vendor/acp/connection.ts";
import { redactText } from "./vendor/redact.ts";

const execFileAsync = promisify(execFile);

export const AGY_IDLE_UPDATE_DELAY_MS = 5 * 60 * 1000;
export const AGY_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const AGY_UPDATE_FAILURE_RETRY_MS = 30 * 60 * 1000;
export const AGY_UPDATE_BUSY_RECHECK_MS = 60 * 1000;

const VERSION_TIMEOUT_MS = 5_000;
const MANIFEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const EXTRACT_TIMEOUT_MS = 60_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

const DISABLED_VALUES = new Set(["false", "0", "no", "off"]);
const STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const VERSION_TOKEN_RE =
	/(?:^|[\s:/])v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=$|[\s,;)(])/;
const SHA512_RE = /^[0-9a-f]{128}$/i;
const BUILD_ID_RE = /^\d{1,32}$/;
const MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/";
const OFFICIAL_URL_PREFIX = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";

const ARCH_TARGETS = Object.freeze({
	x64: Object.freeze({
		arch: "x64",
		manifestUrl: `${MANIFEST_BASE}linux_amd64.json`,
		downloadDir: "linux-x64",
		archiveName: "cli_linux_x64.tar.gz",
	}),
	arm64: Object.freeze({
		arch: "arm64",
		manifestUrl: `${MANIFEST_BASE}linux_arm64.json`,
		downloadDir: "linux-arm",
		archiveName: "cli_linux_arm64.tar.gz",
	}),
});

function isStableVersion(v) {
	return typeof v === "string" && STABLE_SEMVER_RE.test(v) && semver.valid(v) === v && semver.prerelease(v) === null;
}

function safeErrorReason(err) {
	const raw = err instanceof Error ? err.message : String(err);
	const clean = redactText(raw).replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim();
	return !clean ? "unknown error" : clean.length > 240 ? `${clean.slice(0, 240)}...` : clean;
}

function requestSignal(stopSignal, timeoutMs) {
	const timeout = AbortSignal.timeout(timeoutMs);
	return stopSignal ? AbortSignal.any([stopSignal, timeout]) : timeout;
}

function assertSafeDirSync(dir) {
	const st = fs.lstatSync(dir);
	if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("cli cache directory must not be a symlink");
}

function isUsableCachedBin(cliDir, cachedBinPath) {
	try {
		assertSafeDirSync(cliDir);
		const st = fs.lstatSync(cachedBinPath);
		if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) return false;
		if (process.platform !== "win32") fs.accessSync(cachedBinPath, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function removeSafeStageDir(cliDir, dir) {
	if (!dir) return;
	try {
		assertSafeDirSync(cliDir);
		if (path.dirname(dir) !== cliDir) return;
		const st = await fs.promises.lstat(dir);
		if (!st.isDirectory() || st.isSymbolicLink()) return;
		await fs.promises.rm(dir, { recursive: true, force: true });
	} catch {
		/* ignore */
	}
}

export function resolveUpdateTarget({
	platform = process.platform,
	arch = process.arch,
	env = process.env,
	explicitBin = false,
} = {}) {
	if (explicitBin || (typeof env?.PIBOT_AGY_BIN === "string" && env.PIBOT_AGY_BIN.length > 0)) return null;
	if (DISABLED_VALUES.has(String(env?.PIBOT_AGY_AUTO_UPDATE ?? "").trim().toLowerCase())) return null;
	return platform === "linux" ? (ARCH_TARGETS[arch] ?? null) : null;
}

export function parseCliVersion(text) {
	if (typeof text !== "string") return null;
	const trimmed = stripVTControlCharacters(text).trim();
	if (!trimmed) return null;
	const direct = semver.valid(trimmed);
	if (direct) return direct;
	const match = VERSION_TOKEN_RE.exec(trimmed);
	return match?.[1] ? semver.valid(match[1]) : null;
}

export function validateOfficialManifest(raw, target) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("manifest must be a JSON object");
	if (!target || !ARCH_TARGETS[target.arch]) throw new Error("unsupported update target");
	const { version, url, sha512 } = raw;
	if (!isStableVersion(version)) throw new Error("manifest version must be a stable semver");
	if (typeof sha512 !== "string" || !SHA512_RE.test(sha512)) throw new Error("manifest sha512 must be 128 hex chars");
	const prefix = `${OFFICIAL_URL_PREFIX}${version}-`;
	const suffix = `/${target.downloadDir}/${target.archiveName}`;
	if (
		typeof url !== "string" ||
		!url.startsWith(prefix) ||
		!url.endsWith(suffix) ||
		!BUILD_ID_RE.test(url.slice(prefix.length, url.length - suffix.length))
	) {
		throw new Error("manifest url does not match official release path");
	}
	return { version, url, sha512: sha512.toLowerCase() };
}

export async function probeCliVersion(binPath, { signal } = {}) {
	signal?.throwIfAborted?.();
	try {
		const { stdout, stderr } = await execFileAsync(binPath, ["--version"], {
			env: buildAcpChildEnv(),
			timeout: VERSION_TIMEOUT_MS,
			maxBuffer: 64 * 1024,
			signal,
			windowsHide: true,
			encoding: "utf8",
		});
		const version = parseCliVersion(stdout) ?? parseCliVersion(stderr);
		return version ? { status: "ok", version } : { status: "invalid", reason: "unrecognized --version output" };
	} catch (err) {
		if (signal?.aborted) throw err;
		if (err?.code === "ENOENT") return { status: "missing" };
		return { status: "error", reason: safeErrorReason(err) };
	}
}

async function* boundedChunks(res, maxBytes, signal, hash) {
	const rawLen = res.headers?.get?.("content-length");
	const declared = typeof rawLen === "string" && rawLen.trim() ? Number(rawLen) : NaN;
	if (res.redirected || res.status !== 200 || (Number.isFinite(declared) && declared > maxBytes) || !res.body) {
		await res.body?.cancel?.().catch(() => {});
		if (res.redirected) throw new Error("unexpected HTTP redirect");
		if (res.status !== 200) throw new Error(`unexpected HTTP status ${res.status}`);
		if (Number.isFinite(declared) && declared > maxBytes) throw new Error("response exceeds maximum allowed size");
		throw new Error("empty response body");
	}
	let total = 0;
	for await (const raw of res.body) {
		signal?.throwIfAborted?.();
		const chunk = raw instanceof Uint8Array ? raw : Buffer.from(raw);
		total += chunk.byteLength;
		if (total > maxBytes) throw new Error("response exceeds maximum allowed size");
		if (chunk.byteLength > 0) {
			hash?.update(chunk);
			yield chunk;
		}
	}
	if (total === 0) throw new Error("empty response body");
}

export async function fetchOfficialManifest(target, { fetchImpl = globalThis.fetch, signal, maxManifestBytes = MAX_MANIFEST_BYTES } = {}) {
	const sig = requestSignal(signal, MANIFEST_TIMEOUT_MS);
	const res = await fetchImpl(target.manifestUrl, {
		method: "GET",
		redirect: "error",
		signal: sig,
		headers: { accept: "application/json" },
	});
	const chunks = [];
	for await (const chunk of boundedChunks(res, maxManifestBytes, sig)) chunks.push(chunk);
	let parsed;
	try {
		parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new Error("manifest JSON is invalid");
	}
	return validateOfficialManifest(parsed, target);
}

export async function downloadAndExtractCliArchive(manifest, stageDir, { fetchImpl = globalThis.fetch, signal, maxArchiveBytes = MAX_ARCHIVE_BYTES } = {}) {
	const sig = requestSignal(signal, DOWNLOAD_TIMEOUT_MS);
	const res = await fetchImpl(manifest.url, { method: "GET", redirect: "error", signal: sig });
	const archivePath = path.join(stageDir, "cli.tar.gz");
	const hash = createHash("sha512");
	const handle = await fs.promises.open(archivePath, "wx", 0o600);
	try {
		await handle.writeFile(boundedChunks(res, maxArchiveBytes, sig, hash), { signal: sig });
	} finally {
		await handle.close().catch(() => {});
	}

	const actual = hash.digest();
	const expected = Buffer.from(manifest.sha512, "hex");
	if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
		throw new Error("archive sha512 checksum mismatch");
	}

	const extractDir = path.join(stageDir, "extract");
	await fs.promises.mkdir(extractDir, { recursive: true, mode: 0o700 });
	// Relative paths with cwd=stageDir avoid drive-letter parsing issues across tar implementations.
	await execFileAsync("tar", ["-xzf", "cli.tar.gz", "-C", "extract", "antigravity"], {
		cwd: stageDir,
		env: buildAcpChildEnv(),
		timeout: EXTRACT_TIMEOUT_MS,
		maxBuffer: 64 * 1024,
		signal,
		windowsHide: true,
	});
	const entries = await fs.promises.readdir(extractDir);
	if (entries.length !== 1 || entries[0] !== "antigravity") throw new Error("archive extracted unexpected files");
	const extractedBin = path.join(extractDir, "antigravity");
	const st = await fs.promises.lstat(extractedBin);
	if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) throw new Error("extracted antigravity binary is invalid");
	if (process.platform !== "win32") await fs.promises.chmod(extractedBin, 0o700);
	await fs.promises.rm(archivePath, { force: true }).catch(() => {});
	return extractedBin;
}

export async function smokeTestCliBinary(binPath, expectedVersion, stageDir, { signal } = {}) {
	const probe = await probeCliVersion(binPath, { signal });
	if (probe.status !== "ok") throw new Error(`candidate --version failed (${probe.reason || probe.status})`);
	if (probe.version !== expectedVersion) {
		throw new Error(`candidate --version mismatch (expected ${expectedVersion}, got ${probe.version})`);
	}
	signal?.throwIfAborted?.();

	const probeRoot = path.join(stageDir, "probe");
	await fs.promises.mkdir(probeRoot, { recursive: true, mode: 0o700 });
	signal?.throwIfAborted?.();
	const probeProfile = resolveProfile({
		dataRoot: probeRoot,
		bin: binPath,
		geminiHome: path.join(probeRoot, "antigravity", "gemini"),
	});
	ensureIsolatedProfile(probeProfile);

	const conn = new AcpConnection({
		cwd: probeProfile.workspaceDir,
		bin: binPath,
		binArgs: ["acp", "--agent", AGENT_NAME, "--process-per-session"],
		geminiDir: probeProfile.geminiHome,
		log: () => {},
		onExit: () => {},
		mcpServers: () => [],
	});
	let forceClose = false;
	const onAbort = () => conn.kill();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await conn.start();
		signal?.throwIfAborted?.();
	} catch (err) {
		if (isAcpRequestTimeoutError(err)) {
			forceClose = true;
		}
		throw err;
	} finally {
		try {
			await closeProbeConnection(conn, { force: forceClose, signal });
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	}
}

export function createAgyCliUpdater({
	profile,
	explicitBin = false,
	isIdle,
	onStartupBin,
	onSwitchBin,
	platform = process.platform,
	arch = process.arch,
	env = process.env,
	fetchImpl = globalThis.fetch,
} = {}) {
	const target = resolveUpdateTarget({ platform, arch, env, explicitBin });
	if (!target) return null;

	const baseBin = profile.bin;
	const cliDir = path.join(profile.rootDir, "cli");
	const cachedBinPath = path.join(cliDir, `agy-${target.arch}`);
	const stopController = new AbortController();

	let closed = false;
	let timer = null;
	let lastActiveAt = Date.now();
	let nextCheckAt = 0;
	let inFlight = null;
	let pendingSwitch = null;
	let pendingCleanup = null;
	let activeVersion = null;
	let baseVersion = null;
	let activeBin = baseBin;
	let startupPromise = null;
	let closePromise = null;

	function schedule(delayMs) {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		if (closed || inFlight) return;
		timer = setTimeout(() => {
			timer = null;
			void onTick();
		}, Math.max(0, delayMs));
		timer.unref?.();
	}

	function scheduleNext() {
		const idleAt = lastActiveAt + AGY_IDLE_UPDATE_DELAY_MS;
		const targetAt = pendingSwitch ? idleAt : Math.max(nextCheckAt, idleAt);
		const delay = targetAt - Date.now();
		schedule(delay <= 0 && !isIdle() ? AGY_UPDATE_BUSY_RECHECK_MS : delay);
	}

	function tryActivatePending() {
		if (closed || !pendingSwitch) return false;
		if (!isIdle() || Date.now() < lastActiveAt + AGY_IDLE_UPDATE_DELAY_MS) {
			scheduleNext();
			return false;
		}
		const pending = pendingSwitch;
		let nextBin = pending.binPath;
		if (pending.stageDir) {
			try {
				assertSafeDirSync(cliDir);
				const srcSt = fs.lstatSync(pending.binPath);
				if (!srcSt.isFile() || srcSt.isSymbolicLink() || srcSt.size <= 0) throw new Error("staged binary is invalid");
				try {
					const dstSt = fs.lstatSync(cachedBinPath);
					if (dstSt.isDirectory() || dstSt.isSymbolicLink()) throw new Error("cache target path is invalid");
				} catch (err) {
					if (err?.code !== "ENOENT") throw err;
				}
				fs.renameSync(pending.binPath, cachedBinPath);
				const oldStage = pending.stageDir;
				pending.binPath = cachedBinPath;
				pending.stageDir = null;
				pendingCleanup = removeSafeStageDir(cliDir, oldStage);
				nextBin = cachedBinPath;
			} catch (err) {
				pendingSwitch = null;
				pendingCleanup = removeSafeStageDir(cliDir, pending.stageDir);
				nextCheckAt = Date.now() + AGY_UPDATE_FAILURE_RETRY_MS;
				console.warn(`[antigravity] agy CLI publish failed: ${safeErrorReason(err)}`);
				scheduleNext();
				return false;
			}
		}
		if (!onSwitchBin?.(nextBin, "agy cli auto-update")) {
			scheduleNext();
			return false;
		}
		const prev = activeVersion ?? baseVersion ?? "unknown";
		activeVersion = pending.version;
		activeBin = nextBin;
		pendingSwitch = null;
		console.info(`[antigravity] switched agy CLI ${prev} -> ${activeVersion}`);
		scheduleNext();
		return true;
	}

	async function runCheckOnce() {
		const signal = stopController.signal;
		if (closed || signal.aborted) return;
		if (startupPromise) {
			await startupPromise;
			if (closed || signal.aborted) return;
		}
		let stageDir = null;
		try {
			const baseProbe = await probeCliVersion(baseBin, { signal });
			if (closed || signal.aborted) return;
			if (baseProbe.status === "missing") {
				nextCheckAt = Date.now() + AGY_UPDATE_CHECK_INTERVAL_MS;
				return;
			}
			if (baseProbe.status !== "ok") throw new Error(`base agy --version failed (${baseProbe.reason || baseProbe.status})`);

			baseVersion = baseProbe.version;
			const runningVersion =
				activeBin !== baseBin && activeVersion && semver.gt(activeVersion, baseVersion)
					? activeVersion
					: baseVersion;

			const manifest = await fetchOfficialManifest(target, { fetchImpl, signal });
			if (closed || signal.aborted) return;

			if (!semver.gt(manifest.version, runningVersion)) {
				nextCheckAt = Date.now() + AGY_UPDATE_CHECK_INTERVAL_MS;
				if (activeBin !== baseBin && activeVersion && semver.gte(baseVersion, activeVersion)) {
					pendingSwitch = { version: baseVersion, binPath: baseBin, stageDir: null };
					tryActivatePending();
				}
				return;
			}

			await fs.promises.mkdir(cliDir, { recursive: true, mode: 0o700 });
			assertSafeDirSync(cliDir);
			stageDir = await fs.promises.mkdtemp(path.join(cliDir, ".stage-"));

			const extractedBin = await downloadAndExtractCliArchive(manifest, stageDir, { fetchImpl, signal });
			if (closed || signal.aborted) return;
			await smokeTestCliBinary(extractedBin, manifest.version, stageDir, { signal });
			if (closed || signal.aborted) return;

			nextCheckAt = Date.now() + AGY_UPDATE_CHECK_INTERVAL_MS;
			pendingSwitch = { version: manifest.version, binPath: extractedBin, stageDir };
			stageDir = null;
			if (!tryActivatePending()) {
				console.info(`[antigravity] staged agy CLI ${manifest.version}; deferring switch until idle`);
			}
		} catch (err) {
			if (closed || signal.aborted) return;
			nextCheckAt = Date.now() + AGY_UPDATE_FAILURE_RETRY_MS;
			console.warn(`[antigravity] agy CLI auto-update failed: ${safeErrorReason(err)}`);
		} finally {
			if (stageDir) await removeSafeStageDir(cliDir, stageDir);
		}
	}

	async function onTick() {
		if (closed || inFlight) return;
		if (pendingSwitch) {
			tryActivatePending();
			return;
		}
		if (!isIdle() || Date.now() < Math.max(nextCheckAt, lastActiveAt + AGY_IDLE_UPDATE_DELAY_MS)) {
			scheduleNext();
			return;
		}
		const run = runCheckOnce().finally(() => {
			if (inFlight === run) inFlight = null;
			if (!closed) scheduleNext();
		});
		inFlight = run;
		await run;
	}

	if (isUsableCachedBin(cliDir, cachedBinPath)) {
		const signal = stopController.signal;
		startupPromise = (async () => {
			try {
				const baseProbe = await probeCliVersion(baseBin, { signal });
				if (closed || signal.aborted || baseProbe.status !== "ok") return;
				baseVersion = baseProbe.version;
				activeVersion = baseProbe.version;
				const cachedProbe = await probeCliVersion(cachedBinPath, { signal });
				if (closed || signal.aborted) return;
				if (cachedProbe.status !== "ok" || !isStableVersion(cachedProbe.version)) {
					console.warn(`[antigravity] ignoring invalid cached agy CLI; keeping base ${baseVersion}`);
					return;
				}
				if (semver.gt(cachedProbe.version, baseVersion)) {
					activeVersion = cachedProbe.version;
					activeBin = cachedBinPath;
					onStartupBin?.(cachedBinPath);
					console.info(`[antigravity] using cached agy CLI ${cachedProbe.version} (base ${baseVersion})`);
				} else if (semver.gt(baseVersion, cachedProbe.version)) {
					console.info(`[antigravity] keeping newer base agy CLI ${baseVersion} over cached ${cachedProbe.version}`);
				}
			} catch (err) {
				if (!closed && !signal.aborted) {
					console.warn(`[antigravity] failed to verify cached agy CLI: ${safeErrorReason(err)}`);
				}
			} finally {
				startupPromise = null;
			}
		})();
	}

	scheduleNext();

	return {
		get startupPromise() {
			return startupPromise;
		},
		touch() {
			lastActiveAt = Date.now();
		},
		close() {
			if (closed) return closePromise ?? Promise.resolve();
			closed = true;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
			const staged = pendingSwitch?.stageDir ?? null;
			pendingSwitch = null;
			const pending = [startupPromise, inFlight, pendingCleanup].filter(Boolean);
			stopController.abort();
			closePromise = Promise.allSettled(pending)
				.then(() => removeSafeStageDir(cliDir, staged))
				.then(() => {});
			return closePromise;
		},
	};
}
