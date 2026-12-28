// Center Antigravity ACP bridge service.
//
// Exports openAntigravity({ dataRoot, bin, geminiHome, escalateAfterMs } = {}) returning:
//   - authStatus({ signal } = {}) => Promise<{ authenticated: boolean }>
//   - login({ notify, prompt, signal } = {}) => Promise<void>
//   - logout() => Promise<void>
//   - catalog({ signal } = {}) => Promise<Model[]>
//   - run(params, { signal } = {}) => AsyncIterable<AntigravityRunEvent>
//   - submitToolResult({ deviceId, sessionId, runId, callId, content, isError }) => Promise<{ ok: true }>
//   - steer({ deviceId, sessionId, runId, sections, routeNote, inputs }) => Promise<{ ok: true }>
//   - cancel({ deviceId, sessionId, runId? }) => Promise<void>
//   - close() => Promise<void>

import {
	AGY_CLI_UNAVAILABLE_FAILURE,
	AGY_HISTORY_CHANGED,
	ANTIGRAVITY_ESCALATE_AFTER_MS,
} from "../../center-contract/antigravity.js";
import { hasStoredAcpAuthToken, loginAcpProfile, logoutAcpProfile, probeAcpAuth } from "./auth.ts";
import { probeAcpCatalog, resolveSessionThoughtLevel } from "./catalog.ts";
import { createAgyCliUpdater } from "./cli-update.js";
import { classifyTurnError, classifyTurnNotice, isEmptyOutputRetryChunk } from "./dialect.ts";
import { SharedMcpBridge } from "./mcp-bridge.ts";
import {
	AGENT_NAME,
	ensureIsolatedProfile,
	resolveProfile,
} from "./profile.ts";
import { makeSessionKey, SessionStore } from "./sessions.ts";
import {
	assertPromptFits,
	formatTurnPrompt,
	isAllowedBridgeServer,
	POLL_TOOL_NAME,
	prependInitialInstructions,
	RunToolWaiters,
	toMcpToolDefinitions,
} from "./tool-waiters.ts";
import { AcpDriver, AcpSharedServer } from "./vendor/acp/driver.ts";
import { redactText } from "./vendor/redact.ts";

const AUTH_CACHE_TTL_MS = 60_000;
const MAX_IDLE_SESSIONS = 4;
const IDLE_SESSION_TTL_MS = 10 * 60 * 1000;

function describeError(error) {
	return error instanceof Error ? error.message : String(error);
}

function isValidId(value) {
	return typeof value === "string" && value.length > 0 && value.length <= 256 &&
		value.isWellFormed() && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);
}

function createAbortError(message) {
	const err = new Error(message);
	err.name = "AbortError";
	return err;
}

function createStateError(message) {
	return Object.assign(new Error(message), { code: "INVALID_STATE", statusCode: 409 });
}

function createArgumentError(message) {
	return Object.assign(new Error(message), { code: "INVALID_ARGUMENT", statusCode: 400 });
}

function awaitWithAbort(promise, signal, message = "Antigravity auth check aborted") {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(createAbortError(message));
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(createAbortError(message));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

function toPiUsagePartial(usage) {
	if (!usage || typeof usage !== "object") return null;
	const out = {};
	if (typeof usage.input_tokens === "number") out.input = usage.input_tokens;
	if (typeof usage.output_tokens === "number" || typeof usage.thinking_tokens === "number") {
		out.output = (usage.output_tokens ?? 0) + (usage.thinking_tokens ?? 0);
	}
	if (typeof usage.cache_read_tokens === "number") out.cacheRead = usage.cache_read_tokens;
	if (typeof usage.total_tokens === "number") out.totalTokens = usage.total_tokens;
	return Object.keys(out).length > 0 ? out : null;
}

function toAntigravityUsage(usage) {
	if (!usage || typeof usage !== "object") return undefined;
	const input = usage.input_tokens ?? 0;
	const output = (usage.output_tokens ?? 0) + (usage.thinking_tokens ?? 0);
	const cacheRead = usage.cache_read_tokens ?? 0;
	const totalTokens = usage.total_tokens ?? (input + output + cacheRead);
	return { input, output, cacheRead, cacheWrite: 0, totalTokens };
}

function createEventStream({ onClose } = {}) {
	const queue = [];
	const waiters = [];
	let ended = false;

	const push = (event) => {
		if (ended) return;
		if (waiters.length > 0) waiters.shift()({ value: event, done: false });
		else queue.push(event);
	};

	const end = () => {
		if (ended) return;
		ended = true;
		while (waiters.length > 0) waiters.shift()({ value: undefined, done: true });
	};

	return {
		push,
		end,
		iterable: {
			[Symbol.asyncIterator]() {
				return {
					next() {
						if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
						if (ended) return Promise.resolve({ value: undefined, done: true });
						return new Promise((resolve) => waiters.push(resolve));
					},
					return() {
						end();
						onClose?.();
						return Promise.resolve({ value: undefined, done: true });
					},
				};
			},
		},
	};
}

export function openAntigravity({ dataRoot, bin, geminiHome, escalateAfterMs } = {}) {
	const profile = resolveProfile({ dataRoot, bin, geminiHome });
	const cliUnavailable = bin === undefined && process.env.PIBOT_INTERNAL_DOCKER_AGY_UNAVAILABLE === "1";
	const createCliUnavailableError = () => Object.assign(
		new Error(AGY_CLI_UNAVAILABLE_FAILURE.message),
		{ code: AGY_CLI_UNAVAILABLE_FAILURE.code },
	);
	const usesDefaultAgyBin = bin === undefined && !process.env.PIBOT_AGY_BIN;
	const store = new SessionStore(profile.sessionsPath);
	const mcpBridge = new SharedMcpBridge();
	const sharedServer = new AcpSharedServer({
		cwd: profile.workspaceDir,
		bin: () => profile.bin,
		binArgs: ["acp", "--agent", AGENT_NAME, "--process-per-session"],
		geminiDir: profile.geminiHome,
		enableToolImages: true,
		beforeStart: () => ensureIsolatedProfile(profile),
	});
	const sessions = new Map();
	const activeCatalogs = new Set();
	const activeAuthProbes = new Set();
	let activeLogin = null;
	let activeLogoutCount = 0;
	let switchBarrier = null;
	let cliUpdater = null;
	let cachedAuth = null;
	let inflightAuthStatus = null;
	let authEpoch = 0;
	let closed = false;
	let idleTrim = Promise.resolve();
	let idleTimer = null;
	let idleTimerDueAt = 0;
	let idleUseSeq = 0;

	async function closeDriverSafe(driver, mode, reason) {
		try {
			await driver.close(mode, reason);
		} catch (error) {
			if (!closed) {
				console.warn(`[antigravity] session close failed (${reason}): ${redactText(describeError(error))}`);
			}
		}
	}

	function clearIdleTimer() {
		if (idleTimer !== null) {
			clearTimeout(idleTimer);
			idleTimer = null;
			idleTimerDueAt = 0;
		}
	}

	function scheduleIdleTrim() {
		if (closed) {
			clearIdleTimer();
			return;
		}
		let earliestDueAt = Infinity;
		for (const slot of sessions.values()) {
			if (slot.retiring || !isIdleSlot(slot) || !slot.driver.alive) continue;
			const dueAt = slot.lastUsedAt + IDLE_SESSION_TTL_MS;
			if (dueAt < earliestDueAt) earliestDueAt = dueAt;
		}
		if (!Number.isFinite(earliestDueAt)) {
			clearIdleTimer();
			return;
		}
		if (idleTimer !== null && idleTimerDueAt === earliestDueAt) return;
		clearIdleTimer();
		const delayMs = Math.max(0, earliestDueAt - Date.now());
		idleTimerDueAt = earliestDueAt;
		idleTimer = setTimeout(() => {
			idleTimer = null;
			idleTimerDueAt = 0;
			void trimIdleSessions();
		}, delayMs);
		idleTimer.unref?.();
	}

	function invalidateAuthCacheIfNeeded(err) {
		if (
			err?.code === "UNAUTHENTICATED" ||
			err?.name === "AcpAuthError" ||
			(typeof err === "string" && /authentication required|UNAUTHENTICATED/i.test(err))
		) {
			authEpoch += 1;
			cachedAuth = null;
		}
	}

	function invalidateMcpRegistration(slot) {
		const registration = slot.mcpRegistration;
		slot.mcpRegistration = null;
		slot.mcpToken = "";
		registration?.unregister();
	}

	function registerSessionMcp(slot) {
		invalidateMcpRegistration(slot);
		const reg = mcpBridge.registerSession({
			listTools: () => slot.currentTools,
			captureContext: () => slot.activeRun,
			onToolCall: async (callId, name, args, mcpSignal, capturedRun) => {
				if (slot.mcpRegistration !== reg) {
					throw new Error("Antigravity MCP registration is no longer active");
				}
				if (!capturedRun || capturedRun !== slot.activeRun || capturedRun.aborted || capturedRun.deliveryError) {
					throw new Error("Antigravity MCP call belongs to an inactive run");
				}
				if (name !== POLL_TOOL_NAME && !capturedRun.allowedToolNames.has(name)) {
					return {
						content: [{ type: "text", text: `Error: unknown or unavailable tool "${name}"` }],
						isError: true,
					};
				}
				return await capturedRun.waiters.handleToolCall(callId, name, args, mcpSignal);
			},
			onDeliveryError: (error) => {
				if (slot.mcpRegistration !== reg) return;
				const run = slot.activeRun;
				invalidateMcpRegistration(slot);
				if (run) {
					if (!run.aborted) run.deliveryError ??= error;
					run.waiters.failAll("Antigravity MCP result delivery failed");
					if (!run.abortController.signal.aborted) run.abortController.abort();
					run.recyclePromise ??= closeDriverSafe(slot.driver, "recycle", "mcp delivery error");
				}
			},
		});
		slot.mcpRegistration = reg;
		slot.mcpToken = reg.token;
		return reg;
	}

	function getOrCreateSession(deviceId, sessionId) {
		const key = makeSessionKey(deviceId, sessionId);
		let slot = sessions.get(key);
		if (slot) return slot;

		const driver = new AcpDriver({
			server: sharedServer,
			resolveEffort: resolveSessionThoughtLevel,
			mcpServers: () => (slot.mcpToken ? [mcpBridge.serverConfig(slot.mcpToken)] : []),
			log: (msg, data) => {
				if (!closed && msg === "session-close-failed") {
					const detail = data && typeof data === "object" ? data : {};
					console.warn(
						`[antigravity] session close failed (${detail.cause || "unknown"}): ${redactText(String(detail.message || "unknown error"))}`,
					);
				}
			},
		});

		slot = {
			key,
			deviceId,
			sessionId,
			driver,
			mcpToken: "",
			mcpRegistration: null,
			currentTools: [],
			activeRun: null,
			locked: false,
			pendingQueue: [],
			retiring: false,
			lastUsedAt: Date.now(),
			lastUsedSeq: ++idleUseSeq,
		};

		sessions.set(key, slot);
		return slot;
	}

	function isIdleSlot(slot) {
		return (
			!slot.locked &&
			!slot.activeRun &&
			slot.pendingQueue.length === 0 &&
			!slot.driver.activeHandle &&
			!slot.driver.hasPendingCleanup
		);
	}

	function isIdleNow() {
		if (closed || activeLogin || activeLogoutCount > 0 || activeAuthProbes.size > 0 || activeCatalogs.size > 0 || switchBarrier) {
			return false;
		}
		for (const slot of sessions.values()) {
			if (!isIdleSlot(slot)) return false;
		}
		return true;
	}

	function trySwitchBinarySync(nextBin, reason) {
		if (closed || !isIdleNow()) return null;
		profile.bin = nextBin;
		clearIdleTimer();
		for (const slot of sessions.values()) {
			if (slot.mcpRegistration) invalidateMcpRegistration(slot);
		}
		// Keep a close barrier until the old shared process finishes exiting so its
		// exit listener cannot race with a newly started driver.run(), even on same-path updates.
		const closePromise = sharedServer.close(reason).catch(() => {});
		let barrier;
		barrier = closePromise.finally(() => {
			if (switchBarrier === barrier) switchBarrier = null;
			if (!closed) void trimIdleSessions();
		});
		switchBarrier = barrier;
		return barrier;
	}

	async function waitForBinaryReady(signal, abortMessage = "Operation aborted") {
		if (cliUpdater?.startupPromise) await awaitWithAbort(cliUpdater.startupPromise, signal, abortMessage);
		if (switchBarrier) await awaitWithAbort(switchBarrier, signal, abortMessage);
	}

	async function runAfterBinaryReady(signal, abortMessage, fn) {
		if (cliUpdater?.startupPromise || switchBarrier) await waitForBinaryReady(signal, abortMessage);
		return await fn();
	}

	cliUpdater = cliUnavailable ? null : createAgyCliUpdater({
		profile,
		explicitBin: bin !== undefined,
		isIdle: isIdleNow,
		onStartupBin: (nextBin) => {
			if (!closed) profile.bin = nextBin;
		},
		onSwitchBin: trySwitchBinarySync,
	});

	function acquireSlotTurn(slot, runId) {
		if (!slot.locked) {
			slot.locked = true;
			scheduleIdleTrim();
			return { waiter: null, ready: Promise.resolve() };
		}
		let wake;
		const ready = new Promise((resolve) => { wake = resolve; });
		const waiter = { runId, cancelled: false, wake };
		slot.pendingQueue.push(waiter);
		return { waiter, ready };
	}

	function releaseSlotTurn(slot) {
		while (slot.pendingQueue.length > 0) {
			const next = slot.pendingQueue.shift();
			if (!next.cancelled) {
				next.wake();
				return;
			}
		}
		slot.locked = false;
	}

	function cancelQueuedWaiters(slot, scoped, runId) {
		let matched = false;
		for (let i = slot.pendingQueue.length - 1; i >= 0; i -= 1) {
			const entry = slot.pendingQueue[i];
			if (!scoped || entry.runId === runId) {
				entry.cancelled = true;
				slot.pendingQueue.splice(i, 1);
				entry.wake();
				matched = true;
				if (scoped) break;
			}
		}
		return matched;
	}

	async function retireSlot(slot, reason, mode = "recycle") {
		cancelQueuedWaiters(slot, false, undefined);
		const run = slot.activeRun;
		if (run) {
			run.aborted = true;
			run.waiters.failAll(reason);
			if (!run.abortController.signal.aborted) run.abortController.abort();
		}
		invalidateMcpRegistration(slot);
		await closeDriverSafe(slot.driver, mode, reason);
	}

	function pickNextIdleEviction(now) {
		let liveIdleCount = 0;
		let oldest = null;
		for (const slot of [...sessions.values()]) {
			if (slot.retiring || !isIdleSlot(slot) || sessions.get(slot.key) !== slot) continue;
			if (!slot.driver.alive) {
				invalidateMcpRegistration(slot);
				sessions.delete(slot.key);
				continue;
			}
			liveIdleCount += 1;
			if (
				!oldest ||
				slot.lastUsedAt < oldest.lastUsedAt ||
				(slot.lastUsedAt === oldest.lastUsedAt && slot.lastUsedSeq < oldest.lastUsedSeq)
			) {
				oldest = slot;
			}
		}
		if (!oldest) return null;
		if (now - oldest.lastUsedAt >= IDLE_SESSION_TTL_MS) {
			return { slot: oldest, reason: "idle session timeout" };
		}
		if (liveIdleCount > MAX_IDLE_SESSIONS) {
			return { slot: oldest, reason: "idle session limit" };
		}
		return null;
	}

	function trimIdleSessions() {
		idleTrim = idleTrim.then(async () => {
			while (!closed) {
				const target = pickNextIdleEviction(Date.now());
				if (!target) break;
				const { slot, reason } = target;
				slot.retiring = true;
				slot.locked = true;
				try {
					await retireSlot(slot, reason, "recycle");
					if (slot.pendingQueue.length === 0 && !slot.activeRun && sessions.get(slot.key) === slot) {
						sessions.delete(slot.key);
					}
				} finally {
					slot.retiring = false;
					releaseSlotTurn(slot);
				}
			}
		}).catch((error) => {
			console.warn(`[antigravity] idle cleanup failed: ${redactText(describeError(error))}`);
		}).finally(() => {
			scheduleIdleTrim();
		});
		return idleTrim;
	}

	async function recycleIdleDrivers(reason) {
		const tasks = [];
		for (const slot of [...sessions.values()]) {
			if (slot.retiring || !isIdleSlot(slot) || slot.driver.state !== "ready") continue;
			slot.locked = true;
			tasks.push(retireSlot(slot, reason, "recycle").finally(() => releaseSlotTurn(slot)));
		}
		if (tasks.length > 0) await Promise.allSettled(tasks);
		if ([...sessions.values()].every((slot) => isIdleSlot(slot))) {
			await sharedServer.close(reason);
		}
		await trimIdleSessions();
	}

	async function abortPendingProbesAndLogin() {
		const pendingLogin = activeLogin;
		if (pendingLogin) pendingLogin.abortController.abort();
		const pendingAuth = [...activeAuthProbes];
		for (const entry of pendingAuth) entry.abortController.abort();
		const pendingCats = [...activeCatalogs];
		for (const entry of pendingCats) entry.abortController.abort();
		await Promise.allSettled([
			...(pendingLogin ? [pendingLogin.promise] : []),
			...pendingAuth.map((entry) => entry.promise),
			...pendingCats.map((entry) => entry.promise),
		]);
	}

	function resolveRunOverrideError(run) {
		if (run?.incompatibleImageError) {
			return { type: "error", code: AGY_HISTORY_CHANGED, message: run.incompatibleImageError.message };
		}
		if (run?.deliveryError) {
			return { type: "error", message: redactText(run.deliveryError.message) };
		}
		return null;
	}

	async function executeRun(stream, params, signal, onAbortRef) {
		const {
			deviceId,
			sessionId,
			runId,
			modelId,
			reasoning,
			initialSystemPrompt,
			tools,
			sections,
			routeNote,
			inputs,
		} = params;

		if (
			closed ||
			activeLogoutCount > 0 ||
			typeof deviceId !== "string" || !deviceId ||
			typeof sessionId !== "string" || !sessionId ||
			!isValidId(runId) ||
			typeof modelId !== "string" || !modelId ||
			!Array.isArray(inputs) || inputs.length === 0
		) {
			stream.push({
				type: "error",
				message: !closed && activeLogoutCount > 0
					? "Antigravity logout in progress"
					: "Invalid or closed Antigravity run",
			});
			stream.end();
			return;
		}
		if (cliUnavailable) {
			stream.push({ type: "error", ...AGY_CLI_UNAVAILABLE_FAILURE });
			stream.end();
			return;
		}

		const slot = getOrCreateSession(deviceId, sessionId);
		const { waiter, ready } = acquireSlotTurn(slot, runId);
		let holdsSlotLock = waiter === null;

		let run = null;
		let runFinished = false;
		let detachCallerSignal = null;

		const abortRun = (reason = "Operation aborted") => {
			if (runFinished) return;
			if (waiter) {
				waiter.cancelled = true;
				const idx = slot.pendingQueue.indexOf(waiter);
				if (idx >= 0) slot.pendingQueue.splice(idx, 1);
				waiter.wake();
			}
			if (!run) return;
			run.aborted = true;
			run.waiters.failAll(reason);
			if (!run.abortController.signal.aborted) run.abortController.abort();
		};
		onAbortRef.current = () => abortRun("Antigravity stream closed");

		const isCancelled = () =>
			closed ||
			activeLogoutCount > 0 ||
			sessions.get(slot.key) !== slot ||
			signal?.aborted ||
			Boolean(waiter?.cancelled) ||
			Boolean(run?.aborted);

		try {
			await ready;
			if (waiter && !waiter.cancelled) holdsSlotLock = true;
			if (isCancelled()) {
				stream.push({ type: "error", message: "Operation aborted", aborted: true });
				return;
			}

			const existing = store.get(slot.key);
			if (existing?.legacy === true) {
				stream.push({
					type: "error",
					code: AGY_HISTORY_CHANGED,
					message: "Legacy Antigravity session binding requires /clear",
				});
				return;
			}

			const formatted = formatTurnPrompt({ sections, routeNote, inputs });
			const effectiveCheckText =
				!existing && typeof initialSystemPrompt === "string" && initialSystemPrompt.length > 0
					? prependInitialInstructions(formatted.text, initialSystemPrompt)
					: formatted.text;
			assertPromptFits(effectiveCheckText, formatted.images);

			ensureIsolatedProfile(profile);
			await mcpBridge.ensureStarted();
			if (isCancelled()) {
				stream.push({ type: "error", message: "Operation aborted", aborted: true });
				return;
			}

			const mcpTools = toMcpToolDefinitions(Array.isArray(tools) ? tools : []);
			slot.currentTools = mcpTools;

			const runAbort = new AbortController();
			let resolveSettled;
			const settledPromise = new Promise((resolve) => { resolveSettled = resolve; });

			const hasToolImageHook = !existing || existing.toolImageHook === true;
			const waiters = new RunToolWaiters({
				escalateAfterMs: escalateAfterMs ?? ANTIGRAVITY_ESCALATE_AFTER_MS,
				onToolRequest: ({ callId, name, args }) => {
					if (!run || run.aborted || run.deliveryError) return;
					stream.push({ type: "tool_request", callId, name, args });
				},
				deliverToolImages: (callId, images) => {
					if (!run || run.aborted || run.deliveryError) {
						throw new Error("Active Antigravity run is no longer available");
					}
					if (!run.hasToolImageHook) {
						const err = Object.assign(
							new Error("This Antigravity session was created without tool-image hook support; use /clear to start a new session."),
							{ code: AGY_HISTORY_CHANGED },
						);
						run.incompatibleImageError ??= err;
						run.aborted = true;
						run.waiters.failAll(err.message);
						if (!run.abortController.signal.aborted) run.abortController.abort();
						throw err;
					}
					if (typeof slot.driver.queueToolResultImages !== "function") {
						throw new Error("Tool image delivery hook is unavailable");
					}
					slot.driver.queueToolResultImages(callId, images);
				},
			});

			run = {
				runId,
				abortController: runAbort,
				waiters,
				allowedToolNames: new Set(mcpTools.map((tool) => tool.name)),
				hasToolImageHook,
				aborted: false,
				deliveryError: null,
				incompatibleImageError: null,
				recyclePromise: null,
				handle: null,
				settledPromise,
				resolveSettled,
			};
			slot.activeRun = run;

			if (signal) {
				const onCallerAbort = () => abortRun("Operation aborted");
				if (signal.aborted) onCallerAbort();
				else {
					signal.addEventListener("abort", onCallerAbort, { once: true });
					detachCallerSignal = () => signal.removeEventListener("abort", onCallerAbort);
				}
			}

			if (isCancelled()) {
				stream.push({ type: "error", message: "Operation aborted", aborted: true });
				return;
			}

			if (cliUpdater?.startupPromise || switchBarrier) {
				await waitForBinaryReady(runAbort.signal, "Operation aborted");
				if (isCancelled()) {
					stream.push({ type: "error", message: "Operation aborted", aborted: true });
					return;
				}
			}

			if (!slot.driver.alive && slot.mcpRegistration) invalidateMcpRegistration(slot);
			if (!slot.mcpRegistration) {
				if (slot.driver.alive) {
					await closeDriverSafe(slot.driver, "recycle", "mcp registration reset");
				}
				registerSessionMcp(slot);
			}

			if (isCancelled()) {
				stream.push({ type: "error", message: "Operation aborted", aborted: true });
				return;
			}

			const handle = await slot.driver.run({
				cwd: profile.workspaceDir,
				model: modelId,
				...(reasoning !== undefined ? { effort: reasoning } : {}),
				mode: "default",
				...(existing?.conversationId ? { conversationId: existing.conversationId } : {}),
				agentName: AGENT_NAME,
				...(!existing && typeof initialSystemPrompt === "string" && initialSystemPrompt.length > 0
					? { initialSystemPrompt }
					: {}),
				prompt: formatted.text,
				...(formatted.images.length > 0 ? { images: formatted.images } : {}),
				beforePrompt: async ({ conversationId }) => {
					if (isCancelled() || runFinished || !slot.driver.activeHandle) {
						throw createAbortError("Operation aborted");
					}
					if (!existing) {
						store.set(slot.key, { conversationId, agentName: AGENT_NAME, toolImageHook: true });
						try {
							await store.flush();
						} catch (err) {
							store.delete(slot.key);
							throw err;
						}
						if (isCancelled() || runFinished || !slot.driver.activeHandle) {
							store.delete(slot.key);
							await store.flush().catch(() => {});
							throw createAbortError("Operation aborted");
						}
					}
				},
				signal: runAbort.signal,
			});
			run.handle = handle;

			for (;;) {
				const activity = await handle.next();
				if (!activity) break;
				if (run.aborted || run.deliveryError) continue;
				switch (activity.type) {
					case "thought":
						if (activity.delta) stream.push({ type: "thought_delta", delta: activity.delta });
						break;
					case "text":
						if (activity.delta && !isEmptyOutputRetryChunk(activity.delta)) {
							stream.push({ type: "text_delta", delta: activity.delta });
						}
						break;
					case "usage": {
						const usage = toPiUsagePartial(activity.usage);
						if (usage) stream.push({ type: "usage", usage });
						break;
					}
					case "tool_start":
						if (!isAllowedBridgeServer(activity.mcpServer)) {
							stream.push({
								type: "native_tool_start",
								toolCallId: activity.toolCallId ?? "",
								name: activity.name,
								args: activity.args ?? {},
							});
						}
						break;
					case "tool_done":
						if (!isAllowedBridgeServer(activity.mcpServer)) {
							stream.push({
								type: "native_tool_end",
								toolCallId: activity.toolCallId ?? "",
								name: activity.name,
								...(activity.output !== undefined ? { output: activity.output } : {}),
								isError: false,
							});
						}
						break;
					case "tool_error":
						if (!isAllowedBridgeServer(activity.mcpServer)) {
							stream.push({
								type: "native_tool_end",
								toolCallId: activity.toolCallId ?? "",
								name: activity.name,
								...(activity.message !== undefined ? { output: activity.message } : {}),
								isError: true,
							});
						}
						break;
				}
			}

			const outcome = await handle.outcome;
			const preDeliveryOverride = resolveRunOverrideError(run);
			if (preDeliveryOverride) {
				stream.push(preDeliveryOverride);
				return;
			}
			if (outcome.aborted || run.aborted) {
				stream.push({ type: "error", message: "Operation aborted", aborted: true });
				return;
			}
			if (outcome.sessionLoadFailed || outcome.status !== "OK") {
				const classified = classifyTurnError(outcome.rawError ?? outcome.error, {
					sessionLoadFailed: outcome.sessionLoadFailed,
				});
				invalidateAuthCacheIfNeeded(classified);
				stream.push({
					type: "error",
					...(classified.code ? { code: classified.code } : {}),
					message: classified.message,
				});
				return;
			}

			await slot.mcpRegistration?.waitForDeliveries({ signal: runAbort.signal });
			const postDeliveryOverride = resolveRunOverrideError(run);
			if (postDeliveryOverride) {
				stream.push(postDeliveryOverride);
				return;
			}
			if (run.aborted) {
				stream.push({ type: "error", message: "Operation aborted", aborted: true });
				return;
			}

			const noticeFailure = classifyTurnNotice(outcome.response);
			if (noticeFailure) {
				invalidateAuthCacheIfNeeded(noticeFailure);
				stream.push({
					type: "error",
					...(noticeFailure.code ? { code: noticeFailure.code } : {}),
					message: noticeFailure.message,
				});
				return;
			}

			const usage = toAntigravityUsage(outcome.usage);
			stream.push({
				type: "turn_done",
				conversationId: outcome.conversationId || existing?.conversationId || "",
				...(usage ? { usage } : {}),
			});
		} catch (error) {
			invalidateAuthCacheIfNeeded(error);
			const override = resolveRunOverrideError(run);
			if (override) {
				stream.push(override);
			} else if (isCancelled() || error?.name === "AbortError") {
				stream.push({ type: "error", message: "Operation aborted", aborted: true });
			} else {
				const classified = classifyTurnError(error);
				invalidateAuthCacheIfNeeded(classified);
				stream.push({
					type: "error",
					...(classified.code ? { code: classified.code } : {}),
					message: classified.message,
				});
			}
		} finally {
			runFinished = true;
			detachCallerSignal?.();
			if (run) {
				run.waiters.failAll("Antigravity run ended");
				if (slot.activeRun === run) slot.activeRun = null;
				if (run.recyclePromise) await run.recyclePromise;
				run.resolveSettled();
			}
			if (holdsSlotLock) {
				const hasUnpersistedSession = () => {
					const stored = store.get(slot.key);
					return Boolean(
						slot.driver.alive &&
						(!stored?.conversationId || slot.driver.activeSessionId !== stored.conversationId),
					);
				};
				const finishSlot = () => {
					if (!slot.driver.alive && slot.mcpRegistration) invalidateMcpRegistration(slot);
					slot.lastUsedAt = Date.now();
					slot.lastUsedSeq = ++idleUseSeq;
					releaseSlotTurn(slot);
					scheduleIdleTrim();
					void trimIdleSessions();
					cliUpdater?.touch();
				};
				if (slot.driver.hasPendingCleanup || hasUnpersistedSession()) {
					stream.end();
					try {
						await slot.driver.waitForCleanup?.();
						if (hasUnpersistedSession()) {
							await closeDriverSafe(slot.driver, "recycle", "unpersisted session cleanup");
						}
					} finally {
						finishSlot();
					}
				} else {
					finishSlot();
					stream.end();
				}
			} else {
				stream.end();
				cliUpdater?.touch();
			}
		}
	}

	return {
		async authStatus({ signal } = {}) {
			if (closed) throw new Error("Antigravity service is closed");
			if (signal?.aborted) throw createAbortError("Antigravity auth check aborted");
			if (cliUnavailable) return { authenticated: false };
			if (usesDefaultAgyBin && !hasStoredAcpAuthToken(profile)) {
				cachedAuth = { authenticated: false, expiresAt: Date.now() + AUTH_CACHE_TTL_MS };
				return { authenticated: false };
			}
			if (cachedAuth && Date.now() < cachedAuth.expiresAt) {
				return { authenticated: cachedAuth.authenticated };
			}
			if (!inflightAuthStatus) {
				const ac = new AbortController();
				const startEpoch = authEpoch;
				const probePromise = runAfterBinaryReady(
					ac.signal,
					"Antigravity auth check aborted",
					() => probeAcpAuth(profile, { signal: ac.signal }),
				);
				const entry = { abortController: ac, promise: probePromise };
				activeAuthProbes.add(entry);
				let sharedPromise;
				sharedPromise = probePromise
					.then((authenticated) => {
						const result = Boolean(authenticated);
						if (!closed && authEpoch === startEpoch) {
							cachedAuth = { authenticated: result, expiresAt: Date.now() + AUTH_CACHE_TTL_MS };
						}
						return { authenticated: result };
					})
					.finally(() => {
						activeAuthProbes.delete(entry);
						if (inflightAuthStatus === sharedPromise) inflightAuthStatus = null;
					});
				sharedPromise.catch(() => {});
				inflightAuthStatus = sharedPromise;
			}
			return await awaitWithAbort(inflightAuthStatus, signal);
		},

		async login({ notify, prompt, signal } = {}) {
			const makeAbortError = () => createAbortError("Antigravity 登录已取消");
			if (closed) throw new Error("Antigravity service is closed");
			if (signal?.aborted) throw makeAbortError();
			if (cliUnavailable) throw createCliUnavailableError();
			if (activeLogin) {
				activeLogin.abortController.abort();
				await activeLogin.promise.catch(() => {});
			}
			if (closed) throw new Error("Antigravity service is closed");
			if (signal?.aborted) throw makeAbortError();

			const ac = new AbortController();
			const onCallerAbort = () => ac.abort();
			signal?.addEventListener("abort", onCallerAbort, { once: true });

			const loginPromise = runAfterBinaryReady(
				ac.signal,
				"Antigravity 登录已取消",
				() => loginAcpProfile(profile, { notify, prompt, signal: ac.signal }),
			);
			const entry = { abortController: ac, promise: loginPromise };
			activeLogin = entry;
			try {
				await loginPromise;
				if (!closed && !ac.signal.aborted) {
					authEpoch += 1;
					cachedAuth = { authenticated: true, expiresAt: Date.now() + AUTH_CACHE_TTL_MS };
					await recycleIdleDrivers("post-login");
				}
			} finally {
				signal?.removeEventListener("abort", onCallerAbort);
				if (activeLogin === entry) activeLogin = null;
				cliUpdater?.touch();
			}
		},

		async logout() {
			if (closed) throw new Error("Antigravity service is closed");
			activeLogoutCount += 1;
			try {
				authEpoch += 1;
				cachedAuth = null;
				inflightAuthStatus = null;
				clearIdleTimer();
				await abortPendingProbesAndLogin();
				const allSlots = [...sessions.values()];
				sessions.clear();
				await Promise.allSettled(allSlots.map((slot) => retireSlot(slot, "oauth logout", "recycle")));
				if (switchBarrier) await switchBarrier;
				await sharedServer.close("oauth logout");
				await Promise.allSettled(allSlots.map((slot) => slot.driver.waitForCleanup?.()));
				logoutAcpProfile(profile);
				if (!closed) {
					cachedAuth = { authenticated: false, expiresAt: Date.now() + AUTH_CACHE_TTL_MS };
				}
			} finally {
				activeLogoutCount -= 1;
				cliUpdater?.touch();
			}
		},

		async catalog({ signal } = {}) {
			if (closed) throw new Error("Antigravity service is closed");
			if (cliUnavailable) {
				if (signal?.aborted) throw createAbortError("Antigravity catalog probe aborted");
				throw createCliUnavailableError();
			}
			const ac = new AbortController();
			const onCallerAbort = () => ac.abort();
			if (signal?.aborted) ac.abort();
			else signal?.addEventListener("abort", onCallerAbort, { once: true });

			const probePromise = runAfterBinaryReady(
				ac.signal,
				"Antigravity catalog probe aborted",
				() => probeAcpCatalog(profile, { signal: ac.signal }),
			);
			const entry = { abortController: ac, promise: probePromise };
			activeCatalogs.add(entry);
			try {
				return await probePromise;
			} catch (err) {
				invalidateAuthCacheIfNeeded(err);
				throw err;
			} finally {
				signal?.removeEventListener("abort", onCallerAbort);
				activeCatalogs.delete(entry);
				cliUpdater?.touch();
			}
		},

		run(params = {}, { signal } = {}) {
			const onAbortRef = { current: null };
			const stream = createEventStream({ onClose: () => onAbortRef.current?.() });
			void executeRun(stream, params, signal, onAbortRef).catch((err) => {
				stream.push({
					type: "error",
					message: redactText(err instanceof Error ? err.message : String(err)),
				});
				stream.end();
			});
			return stream.iterable;
		},

		async submitToolResult({ deviceId, sessionId, runId, callId, content, isError = false } = {}) {
			if (closed) throw createStateError("Antigravity service is closed");
			if (
				typeof deviceId !== "string" || !deviceId ||
				typeof sessionId !== "string" || !sessionId ||
				!isValidId(runId) ||
				!isValidId(callId)
			) {
				throw createArgumentError("Invalid tool result parameters");
			}
			const slot = sessions.get(makeSessionKey(deviceId, sessionId));
			const run = slot?.activeRun;
			if (!run || run.runId !== runId || run.aborted) {
				throw createStateError("No active Antigravity run matches this tool result");
			}
			if (!run.waiters.resolve(callId, content, Boolean(isError))) {
				throw createStateError("No pending Antigravity tool call matches this callId");
			}
			return { ok: true };
		},

		async steer({ deviceId, sessionId, runId, sections, routeNote, inputs } = {}) {
			if (closed) throw createStateError("Antigravity service is closed");
			if (
				typeof deviceId !== "string" || !deviceId ||
				typeof sessionId !== "string" || !sessionId ||
				!isValidId(runId) ||
				!Array.isArray(inputs) || inputs.length === 0
			) {
				throw createArgumentError("Invalid steer parameters");
			}
			const slot = sessions.get(makeSessionKey(deviceId, sessionId));
			const run = slot?.activeRun;
			if (!run || run.runId !== runId || run.aborted || run.deliveryError) {
				throw createStateError("Active Antigravity run has already ended");
			}
			const formatted = formatTurnPrompt({ sections, routeNote, inputs });
			assertPromptFits(formatted.text, formatted.images);
			try {
				await slot.driver.steer(
					formatted.text,
					formatted.images.length > 0 ? formatted.images : undefined,
				);
			} catch (err) {
				if (err && typeof err === "object" && err.code === "INVALID_STATE") {
					throw Object.assign(err, { statusCode: 409 });
				}
				if (err && typeof err === "object" && "code" in err) throw err;
				throw createStateError(err instanceof Error ? err.message : "Active Antigravity run has already ended");
			}
			return { ok: true };
		},

		async cancel(params = {}) {
			const { deviceId, sessionId, runId } = params;
			const scoped = Object.hasOwn(params, "runId") && runId !== undefined;
			if (scoped && !isValidId(runId)) throw createArgumentError("Invalid runId");
			if (typeof deviceId !== "string" || !deviceId || typeof sessionId !== "string" || !sessionId) return;
			const slot = sessions.get(makeSessionKey(deviceId, sessionId));
			if (!slot) return;
			if (cancelQueuedWaiters(slot, scoped, runId) && scoped) return;
			const run = slot.activeRun;
			if (!run || (scoped && run.runId !== runId)) return;
			run.aborted = true;
			run.waiters.failAll("Antigravity run cancelled");
			if (!run.abortController.signal.aborted) run.abortController.abort();
			const handle = run.handle ?? slot.driver.activeHandle;
			if (handle) await handle.outcome.catch(() => {});
			else await run.settledPromise;
			if (run.recyclePromise) await run.recyclePromise;
		},

		async close() {
			if (closed) return;
			closed = true;
			clearIdleTimer();
			const updaterClose = cliUpdater ? cliUpdater.close() : Promise.resolve();
			authEpoch += 1;
			cachedAuth = null;
			inflightAuthStatus = null;
			const allSlots = [...sessions.values()];
			sessions.clear();
			await Promise.allSettled([
				abortPendingProbesAndLogin(),
				...allSlots.map((slot) => retireSlot(slot, "service close", "shutdown")),
			]);
			if (switchBarrier) await switchBarrier;
			await sharedServer.close("service close");
			await Promise.allSettled(allSlots.map((slot) => slot.driver.waitForCleanup?.()));
			await idleTrim;
			await updaterClose;
			await mcpBridge.close();
			await store.flush();
		},
	};
}
