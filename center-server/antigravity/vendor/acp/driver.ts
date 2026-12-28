// Shared ACP server + per-session Two-Slot (`active` + `steering` + `pendingSteers[]`)
// turn flight modeled on Orca's `AcpSharedServer` and `AcpTurnFlight`.

import { randomUUID } from "node:crypto";
import { buildSystemPromptAppendMeta } from "../../dialect.ts";
import { prependInitialInstructions } from "../../tool-waiters.ts";
import type {
	AgyUsage,
	DriverActivity,
	DriverState,
	DriverTurnRequest,
	ToolResultImage,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
} from "../driver-types.ts";
import { redactText } from "../redact.ts";
import { AcpAuthError, AcpConnection, type AcpMcpServer } from "./connection.ts";
import { type AcpEditDiff, mapStopReason, mapUpdate, TextAccumulator } from "./events.ts";

const CANCEL_SAFETY_NET_MS = 10_000;

export interface AcpSharedServerOptions {
	cwd: string | (() => string);
	bin: string | (() => string);
	binArgs?: string[] | (() => string[]);
	geminiDir?: string;
	extraEnv?: Record<string, string>;
	enableToolImages?: boolean;
	beforeStart?: () => void;
	log?: (msg: string, data?: unknown) => void;
}

type ExitInfo = { code: number | null; signal: string | null; stderrTail: string };
type ExitListener = (conn: AcpConnection, info: ExitInfo) => void;

/** Owns ONE shared `agy acp --agent pibot-center --process-per-session` child process
 *  and loopback `ToolImageHook` listener, multiplexing all native sessions via `SessionRouter`. */
export class AcpSharedServer {
	#opts: AcpSharedServerOptions;
	#conn: AcpConnection | undefined;
	#starting: Promise<AcpConnection> | undefined;
	#pendingExits = new Set<Promise<void>>();
	#exitListeners = new Set<ExitListener>();
	#sessionClaims = new WeakMap<AcpConnection, Map<string, Set<symbol>>>();
	#sessionGates = new WeakMap<AcpConnection, Map<string, Promise<void>>>();

	constructor(opts: AcpSharedServerOptions) {
		this.#opts = opts;
	}

	get alive(): boolean {
		return Boolean(this.#conn?.alive && !this.#conn.toolImagesUnavailable);
	}

	get currentConnection(): AcpConnection | undefined {
		return this.#conn?.alive ? this.#conn : undefined;
	}

	onConnectionExit(listener: ExitListener): () => void {
		this.#exitListeners.add(listener);
		return () => this.#exitListeners.delete(listener);
	}

	#getClaimMap(conn: AcpConnection): Map<string, Set<symbol>> {
		let bySession = this.#sessionClaims.get(conn);
		if (!bySession) {
			bySession = new Map();
			this.#sessionClaims.set(conn, bySession);
		}
		return bySession;
	}

	claimSession(conn: AcpConnection, sessionId: string): () => void {
		const bySession = this.#getClaimMap(conn);
		let claims = bySession.get(sessionId);
		if (!claims) {
			claims = new Set();
			bySession.set(sessionId, claims);
		}
		const token = Symbol();
		claims.add(token);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const current = bySession.get(sessionId);
			if (!current) return;
			current.delete(token);
			if (current.size === 0) bySession.delete(sessionId);
		};
	}

	hasSessionClaim(conn: AcpConnection, sessionId: string): boolean {
		return (this.#sessionClaims.get(conn)?.get(sessionId)?.size ?? 0) > 0;
	}

	#getGateMap(conn: AcpConnection): Map<string, Promise<void>> {
		let bySession = this.#sessionGates.get(conn);
		if (!bySession) {
			bySession = new Map();
			this.#sessionGates.set(conn, bySession);
		}
		return bySession;
	}

	tryAcquireSessionGateSync(conn: AcpConnection, sessionId: string): (() => void) | null {
		if (!conn.alive) return null;
		const bySession = this.#getGateMap(conn);
		if (bySession.has(sessionId)) return null;
		let resolveGate!: () => void;
		const gate = new Promise<void>((resolve) => {
			resolveGate = resolve;
		});
		bySession.set(sessionId, gate);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (bySession.get(sessionId) === gate) bySession.delete(sessionId);
			resolveGate();
		};
	}

	async acquireSessionGate(
		conn: AcpConnection,
		sessionId: string,
		isCancelled?: () => boolean,
	): Promise<(() => void) | null> {
		const bySession = this.#getGateMap(conn);
		for (;;) {
			if (isCancelled?.() || !conn.alive) return null;
			const pending = bySession.get(sessionId);
			if (!pending) {
				const syncGate = this.tryAcquireSessionGateSync(conn, sessionId);
				if (syncGate) return syncGate;
			} else {
				await pending;
			}
		}
	}

	async closeSessionIfUnclaimed(
		conn: AcpConnection,
		sessionId: string,
		cause?: string,
		opts: {
			alreadyGated?: boolean;
			rethrow?: boolean;
			fallbackLog?: (msg: string, data?: unknown) => void;
			onError?: (err: unknown) => void;
		} = {},
	): Promise<void> {
		if (!conn.alive || !sessionId || this.hasSessionClaim(conn, sessionId)) return;
		let releaseGate: (() => void) | null = null;
		if (!opts.alreadyGated) {
			releaseGate = this.tryAcquireSessionGateSync(conn, sessionId);
			if (!releaseGate) {
				releaseGate = await this.acquireSessionGate(conn, sessionId);
				if (!releaseGate) return;
			}
		}
		try {
			if (!conn.alive || this.hasSessionClaim(conn, sessionId)) return;
			await conn.closeSession(sessionId);
		} catch (err) {
			opts.onError?.(err);
			if (opts.rethrow) throw err;
			(this.#opts.log ?? opts.fallbackLog)?.("session-close-failed", {
				sessionId,
				cause,
				message: redactText(describe(err)),
			});
		} finally {
			releaseGate?.();
		}
	}

	ensureConnection(fallbackCwd?: string): Promise<AcpConnection> {
		if (this.#conn?.alive && !this.#conn.toolImagesUnavailable) return Promise.resolve(this.#conn);
		if (this.#starting) return this.#starting;
		if (this.#conn) {
			const stale = this.#conn;
			this.#conn = undefined;
			stale.abortAll("tool image hook unavailable");
			stale.kill();
		}

		let startPromise!: Promise<AcpConnection>;
		startPromise = (async () => {
			this.#opts.beforeStart?.();
			const bin = typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin;
			const binArgs = typeof this.#opts.binArgs === "function" ? this.#opts.binArgs() : this.#opts.binArgs;
			const cwd = fallbackCwd ?? (typeof this.#opts.cwd === "function" ? this.#opts.cwd() : this.#opts.cwd);
			const conn = new AcpConnection({
				cwd,
				bin,
				binArgs,
				geminiDir: this.#opts.geminiDir,
				extraEnv: this.#opts.extraEnv,
				enableToolImages: this.#opts.enableToolImages,
				log: (msg, data) => this.#opts.log?.(msg, data),
				onExit: (info) => this.#handleExit(conn, info),
			});
			this.#conn = conn;
			const started = conn.start();
			const exitWait = conn.waitForExit().finally(() => this.#pendingExits.delete(exitWait));
			this.#pendingExits.add(exitWait);
			try {
				await started;
				if (this.#conn !== conn || !conn.alive) throw new Error("ACP connection closed during startup");
				return conn;
			} catch (err) {
				if (this.#conn === conn) this.#conn = undefined;
				conn.kill();
				throw err;
			} finally {
				if (this.#starting === startPromise) this.#starting = undefined;
			}
		})();

		this.#starting = startPromise;
		return startPromise;
	}

	#handleExit(conn: AcpConnection, info: ExitInfo): void {
		if (this.#conn === conn) this.#conn = undefined;
		for (const listener of [...this.#exitListeners]) {
			try {
				listener(conn, info);
			} catch {
				/* isolate session listeners */
			}
		}
	}

	async close(reason = "shared server closed"): Promise<void> {
		const inflight = this.#starting;
		this.#starting = undefined;
		const conn = this.#conn;
		this.#conn = undefined;
		conn?.abortAll(reason);
		conn?.kill();
		if (inflight) await inflight.catch(() => {});
		if (this.#pendingExits.size > 0) await Promise.allSettled([...this.#pendingExits]);
	}
}

export interface AcpDriverOptions {
	server?: AcpSharedServer;
	bin?: string | (() => string);
	binArgs?: string[] | ((request: DriverTurnRequest) => string[]);
	geminiDir?: string;
	extraEnv?: Record<string, string>;
	enableToolImages?: boolean;
	resolveEffort?: (requested: string, configOptions: unknown) => string | undefined;
	mcpServers?: () => AcpMcpServer[];
	log?: (msg: string, data?: unknown) => void;
}

interface QueuedSteer {
	prompt: string;
	images?: readonly ToolResultImage[];
}

interface PromptFlightSlot {
	settled: boolean;
	result?: { stopReason: string; usage?: AgyUsage };
	error?: unknown;
}

interface ActiveTurn {
	id: string;
	request: DriverTurnRequest;
	sessionId: string;
	buffer: DriverActivity[];
	wake: (() => void)[];
	closed: boolean;
	resolve: (o: TurnOutcome) => void;
	outcome: Promise<TurnOutcome>;
	response: TextAccumulator;
	toolBatches: number;
	toolBatchOpen: boolean;
	contextUsed: number | undefined;
	activeSlot: PromptFlightSlot | null;
	steeringSlot: PromptFlightSlot | null;
	pendingSteers: QueuedSteer[];
	usage: {
		hasExact: boolean;
		input_tokens: number;
		output_tokens: number;
		thinking_tokens: number;
		cache_read_tokens: number;
		hasThinking: boolean;
		hasCacheRead: boolean;
	};
	lastStopReason: string | undefined;
	sawResult: boolean;
	promptStarted: boolean;
	promptTerminal: boolean;
	aborted: boolean;
	cancelTimer?: ReturnType<typeof setTimeout>;
	abortCleanup?: () => void;
	detachUpdates?: () => void;
	toolCalls: Map<string, { name: string; args: Record<string, unknown>; diff?: AcpEditDiff; mcpServer?: string }>;
}

export function acpMode(mode?: string): string {
	return mode === "plan" ? "plan" : mode === "accept-edits" ? "accept-edits" : "default";
}

export class AcpDriver implements TurnDriver {
	#opts: AcpDriverOptions;
	#server: AcpSharedServer;
	#ownsServer: boolean;
	#unsubscribeExit: (() => void) | undefined;
	#boundConn: AcpConnection | undefined;
	#boundSessionId: string | null = null;
	#releaseBoundClaim: (() => void) | undefined;
	#lastSessionId: string | undefined;
	#appliedModel: string | null = null;
	#appliedEffort: string | null = null;
	#active: ActiveTurn | undefined;
	#closed = false;
	#onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;
	#lastRequest: DriverTurnRequest | undefined;

	constructor(opts: AcpDriverOptions) {
		this.#opts = opts;
		if (opts.server) {
			this.#server = opts.server;
			this.#ownsServer = false;
		} else {
			if (!opts.bin) throw new Error("AcpDriver requires either `server` or `bin`");
			const { bin, binArgs } = opts;
			this.#server = new AcpSharedServer({
				cwd: () => this.#lastRequest?.cwd ?? process.cwd(),
				bin,
				binArgs: () =>
					typeof binArgs === "function"
						? binArgs(this.#lastRequest ?? { cwd: process.cwd(), model: "", prompt: "" })
						: (binArgs ?? []),
				geminiDir: opts.geminiDir,
				extraEnv: opts.extraEnv,
				enableToolImages: opts.enableToolImages,
				log: opts.log,
			});
			this.#ownsServer = true;
		}
	}

	#ensureExitSubscription(): void {
		if (this.#unsubscribeExit) return;
		this.#unsubscribeExit = this.#server.onConnectionExit((conn, info) => this.#onSharedConnectionExit(conn, info));
	}

	#releaseExitSubscription(): void {
		const unsub = this.#unsubscribeExit;
		this.#unsubscribeExit = undefined;
		unsub?.();
	}

	#bindSession(
		conn: AcpConnection,
		sessionId: string,
		releaseClaim: () => void,
		appliedModel: string | null,
		appliedEffort: string | null,
	): void {
		this.#unbindSession();
		this.#boundConn = conn;
		this.#boundSessionId = sessionId;
		this.#releaseBoundClaim = releaseClaim;
		this.#appliedModel = appliedModel;
		this.#appliedEffort = appliedEffort;
	}

	#unbindSession(): void {
		const release = this.#releaseBoundClaim;
		this.#releaseBoundClaim = undefined;
		this.#boundConn = undefined;
		this.#boundSessionId = null;
		this.#appliedModel = null;
		this.#appliedEffort = null;
		release?.();
	}

	get state(): DriverState {
		if (this.#active && !this.#active.closed) return "running";
		if (this.alive) return "ready";
		return this.#closed ? "dead" : "idle";
	}

	get alive(): boolean {
		return Boolean(
			!this.#closed &&
			this.#boundConn?.alive &&
			this.#boundSessionId &&
			this.#boundConn.hasSession(this.#boundSessionId),
		);
	}

	get activeSessionId(): string | null {
		return this.alive ? this.#boundSessionId : null;
	}

	get activeHandle(): TurnHandle | null {
		const t = this.#active;
		return t && !t.closed ? this.#makeHandle(t) : null;
	}

	set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
		this.#onTurnEnd = fn;
	}

	get onTurnEnd(): ((outcome: TurnOutcome) => void) | undefined {
		return this.#onTurnEnd;
	}

	/** Two-Slot `AcpTurnFlight` steer: at most 1 `active` + 1 overlapping `steering`
	 *  prompt on the wire at once; 3rd+ steers queue in `pendingSteers[]`. */
	async steer(prompt: string, images?: ToolResultImage[]): Promise<void> {
		const turn = this.#active;
		const conn = this.#boundConn;
		if (!turn || turn.closed || turn.aborted || !turn.promptStarted || !turn.activeSlot || !conn?.alive) {
			throw Object.assign(new Error("Cannot steer: no active native Antigravity prompt"), { code: "INVALID_STATE" });
		}
		if (!turn.steeringSlot) {
			turn.steeringSlot = this.#sendPromptSlot(turn, conn, prompt, images);
		} else {
			turn.pendingSteers.push({ prompt, images });
		}
	}

	queueToolResultImages(toolCallId: string, images: readonly ToolResultImage[]): void {
		const turn = this.#active;
		const conn = this.#boundConn;
		if (!turn || turn.closed || turn.aborted || !turn.promptStarted || !conn?.alive) {
			throw new Error("Tool image delivery requires an active native prompt");
		}
		conn.queueToolResultImages(turn.sessionId, toolCallId, images);
	}

	cancel(): void {
		const turn = this.#active;
		if (turn && !turn.closed) this.#abortTurn(turn);
	}

	run(request: DriverTurnRequest): Promise<TurnHandle> {
		if (request.signal?.aborted) return Promise.reject(new Error("aborted before start"));
		if (this.#active && !this.#active.closed) {
			return Promise.reject(Object.assign(new Error("Session already has an active native turn"), { code: "INVALID_STATE" }));
		}
		this.#closed = false;
		this.#lastRequest = request;
		this.#ensureExitSubscription();
		const turn = this.#createTurn(request);
		this.#active = turn;

		if (request.signal) {
			const onAbort = () => this.#abortTurn(turn);
			if (request.signal.aborted) onAbort();
			else {
				request.signal.addEventListener("abort", onAbort, { once: true });
				turn.abortCleanup = () => request.signal!.removeEventListener("abort", onAbort);
			}
		}

		void this.#executeTurn(turn).catch((err: unknown) => this.#failTurn(turn, `ACP turn failed: ${describe(err)}`, err));
		return Promise.resolve(this.#makeHandle(turn));
	}

	async #executeTurn(turn: ActiveTurn): Promise<void> {
		const { request } = turn;
		const conn = await this.#server.ensureConnection(request.cwd);
		if (turn.closed) return;

		let promptText = request.prompt;
		const hotReuse =
			Boolean(request.conversationId) &&
			this.#boundConn === conn &&
			this.#boundSessionId === request.conversationId &&
			conn.hasSession(request.conversationId!);

		let setupConn: AcpConnection | undefined;
		let setupSessionId: string | undefined;
		let releaseSetupGate: (() => void) | undefined;
		let releaseSetupClaim: (() => void) | undefined;
		let setupOpened = false;
		let appliedModel = hotReuse ? this.#appliedModel : null;
		let appliedEffort = hotReuse ? this.#appliedEffort : null;

		try {
			if (hotReuse) {
				turn.sessionId = request.conversationId!;
				turn.detachUpdates = conn.attachSessionUpdates(turn.sessionId, (u) => this.#onSessionUpdate(turn, u));
			} else {
				if (this.#boundConn && this.#boundSessionId) {
					const prevConn = this.#boundConn;
					const prevSessionId = this.#boundSessionId;
					this.#unbindSession();
					if (prevConn.alive && (prevConn !== conn || prevSessionId !== request.conversationId)) {
						void this.#server.closeSessionIfUnclaimed(prevConn, prevSessionId, "session rebind", {
							fallbackLog: this.#opts.log,
						});
					}
				}
				const mcpServers = this.#mcpServers();
				try {
					if (request.conversationId) {
						const sessionId = request.conversationId;
						const gate = await this.#server.acquireSessionGate(conn, sessionId, () => turn.closed);
						if (!gate) {
							if (!turn.closed) {
								if (turn.aborted) return this.#settleAborted(turn);
								return this.#failTurn(turn, "ACP connection closed before session resume");
							}
							return;
						}
						releaseSetupGate = gate;
						setupConn = conn;
						setupSessionId = sessionId;
						releaseSetupClaim = this.#server.claimSession(conn, sessionId);
						turn.sessionId = sessionId;
						turn.detachUpdates = conn.attachSessionUpdates(sessionId, (u) => this.#onSessionUpdate(turn, u));
						await conn.resumeSession(sessionId, request.cwd, { mcpServers });
						setupOpened = true;
					} else {
						const initPrompt = request.initialSystemPrompt;
						const useMetaAppend = Boolean(initPrompt) && conn.supportsSystemPromptAppend;
						const created = await conn.newSession(request.cwd, {
							mcpServers,
							...(useMetaAppend ? { _meta: buildSystemPromptAppendMeta(initPrompt!) } : {}),
						});
						setupConn = conn;
						setupSessionId = created.sessionId;
						setupOpened = true;
						if (turn.closed) return;
						releaseSetupGate = this.#server.tryAcquireSessionGateSync(conn, created.sessionId) ?? undefined;
						releaseSetupClaim = this.#server.claimSession(conn, created.sessionId);
						if (initPrompt && !useMetaAppend) {
							promptText = prependInitialInstructions(request.prompt, initPrompt);
						}
						turn.sessionId = created.sessionId;
						turn.detachUpdates = conn.attachSessionUpdates(turn.sessionId, (u) => this.#onSessionUpdate(turn, u));
					}
				} catch (err) {
					if (turn.closed) return;
					if (turn.aborted) return this.#settleAborted(turn);
					const sessionLoadFailed = Boolean(request.conversationId) && !(err instanceof AcpAuthError);
					this.#settle(turn, {
						conversationId: request.conversationId ?? turn.sessionId,
						status: "ERROR",
						response: turn.response.text,
						error: `ACP session failed: ${describe(err)}`,
						rawError: err,
						finished: true,
						aborted: false,
						...(sessionLoadFailed ? { sessionLoadFailed: true } : {}),
					});
					return;
				}
				if (turn.closed) return;
			}
			if (turn.closed) return;

			try {
				if (request.model !== appliedModel) {
					await conn.setConfigOption(turn.sessionId, "model", request.model);
					appliedModel = request.model;
					appliedEffort = null;
					if (hotReuse && this.#boundConn === conn && this.#boundSessionId === turn.sessionId) {
						this.#appliedModel = appliedModel;
						this.#appliedEffort = appliedEffort;
					}
				}
				if (request.effort) {
					const effort = this.#opts.resolveEffort
						? this.#opts.resolveEffort(request.effort, conn.getSessionConfigOptions(turn.sessionId))
						: request.effort;
					if (effort && effort !== appliedEffort) {
						await conn.setConfigOption(turn.sessionId, "thought_level", effort);
						appliedEffort = effort;
						if (hotReuse && this.#boundConn === conn && this.#boundSessionId === turn.sessionId) {
							this.#appliedEffort = appliedEffort;
						}
					}
				}
			} catch (err) {
				if (turn.closed) return;
				if (turn.aborted) return this.#settleAborted(turn);
				return this.#failTurn(turn, `ACP model selection failed: ${describe(err)}`, err);
			}
			if (turn.closed) return;

			if (!hotReuse) {
				await conn.setConfigOption(turn.sessionId, "mode", acpMode(request.mode)).catch((err) => {
					this.#opts.log?.("mode-apply-failed", { message: describe(err) });
				});
			}
			if (turn.closed) return;

			try {
				if (turn.aborted || request.signal?.aborted) return this.#settleAborted(turn);
				await request.beforePrompt?.({ conversationId: turn.sessionId });
				if (turn.closed) return;
				if (turn.aborted || request.signal?.aborted) return this.#settleAborted(turn);
				if (!hotReuse && setupConn && setupSessionId && releaseSetupClaim) {
					this.#bindSession(setupConn, setupSessionId, releaseSetupClaim, appliedModel, appliedEffort);
					setupConn = undefined;
					setupSessionId = undefined;
					releaseSetupClaim = undefined;
					setupOpened = false;
					releaseSetupGate?.();
					releaseSetupGate = undefined;
				}
				conn.beginTurnHooks(turn.sessionId);
				turn.promptStarted = true;
				turn.activeSlot = this.#sendPromptSlot(turn, conn, promptText, request.images);
			} catch (err) {
				if (turn.closed) return;
				if (turn.aborted) return this.#settleAborted(turn);
				this.#failTurn(turn, `ACP prompt failed: ${describe(err)}`, err);
			}
		} finally {
			if (releaseSetupClaim) {
				releaseSetupClaim();
				releaseSetupClaim = undefined;
			}
			if (setupConn && setupSessionId && (setupOpened || setupConn.hasSession(setupSessionId))) {
				const cause = turn.aborted ? "aborted session setup" : "uncommitted session setup";
				await this.#server.closeSessionIfUnclaimed(setupConn, setupSessionId, cause, {
					alreadyGated: Boolean(releaseSetupGate),
					fallbackLog: this.#opts.log,
				});
			}
			releaseSetupGate?.();
		}
	}

	#sendPromptSlot(
		turn: ActiveTurn,
		conn: AcpConnection,
		prompt: string,
		images?: readonly ToolResultImage[],
	): PromptFlightSlot {
		const slot: PromptFlightSlot = { settled: false };
		void conn.prompt(turn.sessionId, prompt, images ?? []).then(
			(result) => {
				slot.settled = true;
				slot.result = result;
				this.#advanceFlight(turn, conn);
			},
			(err: unknown) => {
				slot.settled = true;
				slot.error = err;
				this.#advanceFlight(turn, conn);
			},
		);
		return slot;
	}

	#advanceFlight(turn: ActiveTurn, conn: AcpConnection): void {
		if (turn.closed) return;

		if (turn.steeringSlot?.settled && turn.steeringSlot.error !== undefined && !turn.aborted) {
			const err = turn.steeringSlot.error;
			turn.pendingSteers.length = 0;
			turn.activeSlot = null;
			turn.steeringSlot = null;
			try { conn.cancel(turn.sessionId); } catch { /* ignore */ }
			return this.#failTurn(turn, `ACP prompt failed: ${describe(err)}`, err);
		}

		while (turn.activeSlot?.settled) {
			const finished = turn.activeSlot;
			if (finished.error !== undefined && !turn.aborted) {
				const hadSteeringInFlight = Boolean(turn.steeringSlot && !turn.steeringSlot.settled);
				turn.pendingSteers.length = 0;
				turn.activeSlot = null;
				turn.steeringSlot = null;
				if (hadSteeringInFlight) {
					try { conn.cancel(turn.sessionId); } catch { /* ignore */ }
				}
				return this.#failTurn(turn, `ACP prompt failed: ${describe(finished.error)}`, finished.error);
			}

			if (finished.result) {
				this.#accumulateUsage(turn, finished.result.usage);
				turn.lastStopReason = finished.result.stopReason;
				turn.promptTerminal = true;
			}

			if (turn.steeringSlot) {
				turn.activeSlot = turn.steeringSlot;
				turn.steeringSlot = null;
			} else if (!turn.aborted && turn.pendingSteers.length > 0) {
				const next = turn.pendingSteers.shift()!;
				turn.activeSlot = this.#sendPromptSlot(turn, conn, next.prompt, next.images);
			} else {
				turn.activeSlot = null;
				break;
			}

			if (!turn.aborted && !turn.steeringSlot && turn.pendingSteers.length > 0) {
				const next = turn.pendingSteers.shift()!;
				turn.steeringSlot = this.#sendPromptSlot(turn, conn, next.prompt, next.images);
			}
		}

		if (turn.activeSlot !== null) return;
		if (turn.aborted) return this.#settleAborted(turn);

		turn.sawResult = true;
		let settleUsage: AgyUsage | undefined;
		if (turn.usage.hasExact) {
			const merged: AgyUsage = {
				input_tokens: turn.usage.input_tokens,
				output_tokens: turn.usage.output_tokens,
				...(turn.usage.hasThinking ? { thinking_tokens: turn.usage.thinking_tokens } : {}),
				...(turn.usage.hasCacheRead ? { cache_read_tokens: turn.usage.cache_read_tokens } : {}),
			};
			const derived = (merged.input_tokens ?? 0) + (merged.output_tokens ?? 0) +
				Math.ceil((merged.cache_read_tokens ?? 0) / (turn.toolBatches + 1));
			settleUsage = { ...merged, total_tokens: turn.contextUsed ?? derived };
			this.#emit(turn, { type: "usage", usage: settleUsage });
		}
		const mapped = mapStopReason(turn.lastStopReason);
		if (mapped.status === "OK" && !mapped.aborted) {
			try {
				conn.assertTurnImagesDelivered(turn.sessionId);
			} catch (err) {
				return this.#failTurn(turn, describe(err), err);
			}
		}
		this.#settle(turn, {
			conversationId: turn.sessionId,
			status: mapped.status,
			response: turn.response.text,
			usage: settleUsage,
			error: mapped.error,
			finished: true,
			aborted: mapped.aborted,
		});
	}

	#accumulateUsage(turn: ActiveTurn, usage: AgyUsage | undefined): void {
		if (!usage) return;
		turn.usage.hasExact = true;
		turn.usage.input_tokens += usage.input_tokens ?? 0;
		turn.usage.output_tokens += usage.output_tokens ?? 0;
		if (usage.thinking_tokens !== undefined) {
			turn.usage.hasThinking = true;
			turn.usage.thinking_tokens += usage.thinking_tokens;
		}
		if (usage.cache_read_tokens !== undefined) {
			turn.usage.hasCacheRead = true;
			turn.usage.cache_read_tokens += usage.cache_read_tokens;
		}
	}

	#mcpServers(): AcpMcpServer[] {
		try {
			return this.#opts.mcpServers?.() ?? [];
		} catch {
			return [];
		}
	}

	#makeHandle(turn: ActiveTurn): TurnHandle {
		return { id: turn.id, outcome: turn.outcome, next: () => this.#nextActivity(turn) };
	}

	async #nextActivity(turn: ActiveTurn): Promise<DriverActivity | null> {
		for (;;) {
			if (turn.buffer.length > 0) return turn.buffer.shift() ?? null;
			if (turn.closed) return null;
			await new Promise<void>((r) => turn.wake.push(r));
		}
	}

	#emit(turn: ActiveTurn, activity: DriverActivity): void {
		if (turn.closed) return;
		if (turn.wake.length > 0) turn.wake.shift()!();
		turn.buffer.push(activity);
	}

	#onSessionUpdate(turn: ActiveTurn, update: unknown): void {
		if (turn.closed || this.#active !== turn) return;
		const mapped = mapUpdate(update);
		if (!mapped) return;
		switch (mapped.kind) {
			case "text": {
				const emit = turn.response.append(mapped.delta);
				if (emit) {
					turn.toolBatchOpen = false;
					this.#emit(turn, { type: "text", delta: emit });
				}
				return;
			}
			case "thought":
				if (mapped.delta) {
					turn.toolBatchOpen = false;
					this.#emit(turn, { type: "thought", delta: mapped.delta });
				}
				return;
			case "usage":
				turn.contextUsed = mapped.used;
				this.#emit(turn, { type: "usage", usage: { total_tokens: mapped.used } });
				return;
			case "tool_start":
				if (!turn.toolBatchOpen) {
					turn.toolBatches += 1;
					turn.toolBatchOpen = true;
				}
				turn.toolCalls.set(mapped.toolCallId, {
					name: mapped.name,
					args: mapped.args,
					diff: mapped.diff,
					mcpServer: mapped.mcpServer,
				});
				this.#emit(turn, {
					type: "tool_start",
					name: mapped.name,
					args: mapped.args,
					mcpServer: mapped.mcpServer,
					toolCallId: mapped.toolCallId,
				});
				return;
			case "tool_done": {
				let entry = turn.toolCalls.get(mapped.toolCallId);
				if (!entry && turn.toolCalls.size === 1) {
					entry = turn.toolCalls.values().next().value;
					turn.toolCalls.clear();
				}
				turn.toolCalls.delete(mapped.toolCallId);
				this.#emit(turn, {
					type: "tool_done",
					name: entry?.name ?? "tool",
					args: entry?.args ?? {},
					output: mapped.output,
					diff: mapped.diff ?? entry?.diff,
					mcpServer: mapped.mcpServer ?? entry?.mcpServer,
					toolCallId: mapped.toolCallId,
				});
				return;
			}
			case "tool_error": {
				const entry = turn.toolCalls.get(mapped.toolCallId);
				turn.toolCalls.delete(mapped.toolCallId);
				this.#emit(turn, {
					type: "tool_error",
					name: entry?.name ?? "tool",
					message: mapped.message,
					mcpServer: mapped.mcpServer ?? entry?.mcpServer,
					toolCallId: mapped.toolCallId,
				});
				return;
			}
			case "replay_user":
				return;
		}
	}

	#onSharedConnectionExit(conn: AcpConnection, info: ExitInfo): void {
		if (this.#boundConn !== conn && this.#active === undefined) return;
		const turn = this.#active;
		if (this.#boundConn === conn) this.#unbindSession();
		if (turn && !turn.closed) {
			if (turn.aborted || turn.sawResult) {
				this.#settle(turn, {
					conversationId: turn.sessionId,
					status: turn.response.text.length > 0 || turn.sawResult ? "OK" : "UNKNOWN",
					response: turn.response.text,
					finished: true,
					aborted: turn.aborted,
				});
			} else {
				const where = info.signal ? ` (signal ${info.signal})` : info.code !== null ? ` (code ${info.code})` : "";
				this.#failTurn(turn, `Antigravity session exited unexpectedly${where}; it restarts on the next turn`);
			}
		}
		if (!this.#active && !this.alive) {
			this.#unbindSession();
			this.#releaseExitSubscription();
		}
	}

	#abortTurn(turn: ActiveTurn): void {
		if (turn.closed || turn.aborted) return;
		turn.aborted = true;
		turn.pendingSteers.length = 0;
		const conn = this.#boundConn ?? this.#server.currentConnection;
		if (turn.sessionId) conn?.cancelTurnHooks(turn.sessionId);
		if (!conn?.alive || !turn.sessionId || !turn.promptStarted) {
			return this.#settleAborted(turn);
		}
		try {
			conn.cancel(turn.sessionId);
			turn.cancelTimer = setTimeout(() => {
				if (!turn.closed) this.#forceSettleHungCancel(turn, conn);
			}, CANCEL_SAFETY_NET_MS);
			turn.cancelTimer.unref?.();
		} catch {
			this.#forceSettleHungCancel(turn, conn);
		}
	}

	#forceSettleHungCancel(turn: ActiveTurn, conn: AcpConnection): void {
		const sessionId = turn.sessionId;
		if (this.#boundSessionId === sessionId) this.#unbindSession();
		if (sessionId && conn.alive) {
			void this.#server.closeSessionIfUnclaimed(conn, sessionId, "hung cancel", {
				fallbackLog: this.#opts.log,
				onError: (err) => {
					if (err instanceof Error && /ACP request timed out/i.test(err.message)) {
						conn.abortAll("shared ACP server hung on session/close");
						conn.kill();
					}
				},
			});
		}
		this.#settleAborted(turn);
	}

	#createTurn(request: DriverTurnRequest): ActiveTurn {
		let resolve!: (o: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => (resolve = r));
		return {
			id: randomUUID().slice(0, 8),
			request,
			sessionId: "",
			buffer: [],
			wake: [],
			closed: false,
			resolve,
			outcome,
			response: new TextAccumulator(),
			toolBatches: 0,
			toolBatchOpen: false,
			contextUsed: undefined,
			activeSlot: null,
			steeringSlot: null,
			pendingSteers: [],
			usage: {
				hasExact: false,
				input_tokens: 0,
				output_tokens: 0,
				thinking_tokens: 0,
				cache_read_tokens: 0,
				hasThinking: false,
				hasCacheRead: false,
			},
			lastStopReason: undefined,
			sawResult: false,
			promptStarted: false,
			promptTerminal: false,
			aborted: false,
			toolCalls: new Map(),
		};
	}

	#settleAborted(turn: ActiveTurn): void {
		this.#settle(turn, {
			conversationId: turn.sessionId,
			status: "OK",
			response: turn.response.text,
			finished: true,
			aborted: true,
		});
	}

	#settle(turn: ActiveTurn, outcome: TurnOutcome): void {
		if (turn.closed) return;
		const flushed = turn.response.flush();
		if (flushed) this.#emit(turn, { type: "text", delta: flushed });
		outcome.response = turn.response.text;
		outcome.promptAttempted = turn.promptStarted;
		outcome.promptTerminal = turn.promptTerminal;
		turn.closed = true;
		if (turn.cancelTimer) {
			clearTimeout(turn.cancelTimer);
			turn.cancelTimer = undefined;
		}
		turn.abortCleanup?.();
		turn.abortCleanup = undefined;
		turn.detachUpdates?.();
		turn.detachUpdates = undefined;
		if (turn.sessionId) this.#boundConn?.releaseTurnHooks(turn.sessionId);
		if (this.#active === turn) {
			this.#active = undefined;
			this.#lastRequest = undefined;
		}
		if (!this.#active && !this.alive) {
			this.#unbindSession();
			this.#releaseExitSubscription();
		}
		if (outcome.conversationId) this.#lastSessionId = outcome.conversationId;
		for (const wake of turn.wake) wake();
		turn.wake = [];
		turn.resolve(outcome);
		try {
			this.#onTurnEnd?.(outcome);
		} catch {
			/* listener errors must not break settling */
		}
	}

	#failTurn(turn: ActiveTurn, message: string, rawError?: unknown): void {
		this.#settle(turn, {
			conversationId: turn.sessionId,
			status: "ERROR",
			response: turn.response.text,
			error: message,
			...(rawError !== undefined ? { rawError } : {}),
			finished: true,
			aborted: turn.aborted,
		});
	}

	async close(reason: "recycle" | "shutdown", cause?: string): Promise<void> {
		const turn = this.#active;
		if (turn && !turn.closed) {
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: "ERROR",
				response: turn.response.text,
				error: `ACP driver ${reason === "recycle" ? "recycled" : "shut down"} mid-turn${cause ? ` (${cause})` : ""}`,
				finished: true,
				aborted: false,
			});
		}
		const conn = this.#boundConn;
		const sessionId = this.#boundSessionId;
		this.#unbindSession();
		this.#lastRequest = undefined;
		this.#closed = true;
		this.#releaseExitSubscription();

		if (this.#ownsServer) {
			await this.#server.close(`driver ${reason}${cause ? `: ${cause}` : ""}`);
			return;
		}
		if (reason === "shutdown" || cause === "oauth logout") {
			if (sessionId && conn && !this.#server.hasSessionClaim(conn, sessionId)) {
				conn.detachSession(sessionId);
			}
			return;
		}
		if (conn?.alive && sessionId) {
			if (turn && !turn.sawResult) {
				try { conn.cancel(sessionId); } catch { /* ignore */ }
			}
			await this.#server.closeSessionIfUnclaimed(conn, sessionId, cause, {
				rethrow: true,
				onError: (err) => {
					this.#opts.log?.("session-close-failed", {
						sessionId,
						cause,
						message: redactText(describe(err)),
					});
				},
			});
		}
	}

	snapshot(): Record<string, unknown> {
		const sessionId = this.#active?.sessionId || this.#boundSessionId || this.#lastSessionId;
		return { state: this.state, pid: this.#boundConn?.pid, conversationId: sessionId, engine: "acp" };
	}
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export type { AcpMcpServer } from "./connection.ts";
