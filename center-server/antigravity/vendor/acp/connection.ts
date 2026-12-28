// ACP connection + multiplexed SessionRouter: owns the shared `agy acp` process,
// JSON-RPC session over stdio, per-session notification/config routing, and shared
// PreInvocation tool-image hook bindings.

import { spawn, type ChildProcess } from "node:child_process";
import { supportsSystemPromptAppend } from "../../dialect.ts";
import type { AgyUsage, ToolResultImage } from "../driver-types.ts";
import { redactText } from "../redact.ts";
import { frameCarriesUsage } from "./events.ts";
import { JsonRpcResponseError, JsonRpcSession } from "./jsonrpc.ts";
import {
	createToolImageHook,
	type AcpToolImageBinding,
	type AcpToolImageHook,
} from "./tool-image-hook.ts";

export interface AcpMcpServer {
	name: string;
	type: "http" | "sse";
	url: string;
	headers: Array<{ name: string; value: string }>;
}

export interface AcpSessionInfo {
	sessionId: string;
}

/** Auth failed (-32000 family). */
export class AcpAuthError extends Error {
	readonly code = "UNAUTHENTICATED";

	constructor(message: string) {
		super(message);
		this.name = "AcpAuthError";
	}
}

export interface AcpConnectionOptions {
	/** Process working directory for the spawned server. */
	cwd: string;
	/** Resolved server binary (or node executable when binArgs carries a fake-server script). */
	bin: string;
	binArgs?: string[];
	/** Isolated Gemini profile directory forwarded via `--gemini-dir`. */
	geminiDir?: string;
	extraEnv?: Record<string, string>;
	/** Enable private loopback PreInvocation hook listener for tool-result images. */
	enableToolImages?: boolean;
	log: (msg: string, data?: unknown) => void;
	/** Optional connection-wide `session/update` observer (in addition to per-session router listeners). */
	onUpdate?: (sessionId: string, update: unknown) => void;
	/** Process exit. Fires exactly once. */
	onExit: (info: { code: number | null; signal: string | null; stderrTail: string }) => void;
	/** Fallback mcpServers entries when `newSession`/`resumeSession` omits explicit `mcpServers`. */
	mcpServers?: () => AcpMcpServer[];
}

export interface AcpCloseOptions {
	/** Optional active session to close via `session/close` before closing stdin. */
	sessionId?: string;
	/** Max ms to wait for `session/close` before proceeding (default: 1500ms). */
	sessionCloseTimeoutMs?: number;
	/** Max ms to wait for clean exit after closing stdin before escalating to `kill()` (default: 1500ms). */
	gracefulExitTimeoutMs?: number;
	/** Skip graceful `session/close` and stdin EOF wait; terminate immediately via `kill()`. */
	force?: boolean;
}

const INIT_TIMEOUT_MS = 30_000;
const SESSION_OP_TIMEOUT_MS = 20_000;
const CLOSE_SESSION_TIMEOUT_MS = 1_500;
const GRACEFUL_EXIT_TIMEOUT_MS = 1_500;
const KILL_GRACE_MS = 750;
const MAX_BUFFERED_SESSION_UPDATES = 256;
const MAX_UNCLAIMED_NEW_SESSIONS = 64;

export interface AcpPermissionOption {
	optionId?: string;
	kind?: string;
	name?: string;
}

export interface AcpPermissionRequest {
	sessionId?: string;
	options: AcpPermissionOption[];
	toolCall?: {
		toolCallId?: string;
		kind?: string;
		title?: string;
		name?: string;
		_meta?: Record<string, unknown>;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

interface SessionRouteEntry {
	sessionId: string;
	registered: boolean;
	configOptions: unknown;
	listener?: (update: unknown) => void;
	bufferedUpdates: unknown[];
}

/** Multiplexed session router modeled on Orca's `AcpSharedServerSessionRouter`:
 *  routes `session/update` notifications by `params.sessionId` and buffers early
 *  frames emitted while `session/new` or `session/resume` is still in flight. */
export class SessionRouter {
	#sessions = new Map<string, SessionRouteEntry>();
	#unclaimedUpdates = new Map<string, unknown[]>();
	#inflightNewCount = 0;

	get size(): number {
		return this.#sessions.size;
	}

	has(sessionId: string): boolean {
		return Boolean(this.#sessions.get(sessionId)?.registered);
	}

	beginNewSession(): () => void {
		this.#inflightNewCount += 1;
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.#inflightNewCount = Math.max(0, this.#inflightNewCount - 1);
			if (this.#inflightNewCount === 0) {
				this.#unclaimedUpdates.clear();
			}
		};
	}

	prepareSession(sessionId: string): void {
		if (!sessionId || this.#sessions.has(sessionId)) return;
		this.#sessions.set(sessionId, {
			sessionId,
			registered: false,
			configOptions: undefined,
			bufferedUpdates: [],
		});
	}

	registerSession(sessionId: string, configOptions?: unknown): void {
		let entry = this.#sessions.get(sessionId);
		if (!entry) {
			entry = {
				sessionId,
				registered: true,
				configOptions,
				bufferedUpdates: [],
			};
			this.#sessions.set(sessionId, entry);
		} else {
			entry.registered = true;
			if (configOptions !== undefined) entry.configOptions = configOptions;
		}
		const unclaimed = this.#unclaimedUpdates.get(sessionId);
		if (unclaimed) {
			this.#unclaimedUpdates.delete(sessionId);
			for (const item of unclaimed) {
				if (entry.bufferedUpdates.length < MAX_BUFFERED_SESSION_UPDATES) {
					entry.bufferedUpdates.push(item);
				}
			}
		}
		this.#flush(entry);
	}

	abortPreparedSession(sessionId: string): void {
		const entry = this.#sessions.get(sessionId);
		if (entry && !entry.registered) {
			this.#sessions.delete(sessionId);
		}
	}

	updateConfigOptions(sessionId: string, configOptions: unknown): void {
		const entry = this.#sessions.get(sessionId);
		if (entry) entry.configOptions = configOptions;
	}

	getConfigOptions(sessionId: string): unknown {
		return this.#sessions.get(sessionId)?.configOptions;
	}

	attach(sessionId: string, listener: (update: unknown) => void): () => void {
		let entry = this.#sessions.get(sessionId);
		if (!entry) {
			entry = {
				sessionId,
				registered: false,
				configOptions: undefined,
				bufferedUpdates: [],
			};
			this.#sessions.set(sessionId, entry);
		}
		entry.listener = listener;
		this.#flush(entry);
		return () => {
			const current = this.#sessions.get(sessionId);
			if (current?.listener === listener) {
				current.listener = undefined;
			}
		};
	}

	routeUpdate(sessionId: string | null | undefined, update: unknown): boolean {
		if (typeof sessionId !== "string" || sessionId.length === 0) return false;

		const entry = this.#sessions.get(sessionId);
		if (entry) {
			if (entry.listener) {
				entry.listener(update);
			} else if (entry.bufferedUpdates.length < MAX_BUFFERED_SESSION_UPDATES) {
				entry.bufferedUpdates.push(update);
			}
			return true;
		}

		if (this.#inflightNewCount > 0) {
			let queue = this.#unclaimedUpdates.get(sessionId);
			if (!queue) {
				if (this.#unclaimedUpdates.size >= MAX_UNCLAIMED_NEW_SESSIONS) return false;
				queue = [];
				this.#unclaimedUpdates.set(sessionId, queue);
			}
			if (queue.length < MAX_BUFFERED_SESSION_UPDATES) {
				queue.push(update);
			}
			return true;
		}

		return false;
	}

	removeSession(sessionId: string): void {
		this.#sessions.delete(sessionId);
		this.#unclaimedUpdates.delete(sessionId);
	}

	clear(): void {
		this.#sessions.clear();
		this.#unclaimedUpdates.clear();
		this.#inflightNewCount = 0;
	}

	#flush(entry: SessionRouteEntry): void {
		if (!entry.listener || entry.bufferedUpdates.length === 0) return;
		const queued = entry.bufferedUpdates.splice(0);
		for (const item of queued) {
			entry.listener?.(item);
		}
	}
}

interface TurnHooks {
	sessionId: string;
	binding: AcpToolImageBinding;
	cancelled: boolean;
}

/** Copy `process.env` with `ANTIGRAVITY_*` and internal hook env keys stripped,
 *  enforce `AGY_CLI_DISABLE_AUTO_UPDATE=true`, then merge `extraEnv`. */
export function buildAcpChildEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (/^(?:ANTIGRAVITY_|PI_AGY_RECALL_|PI_AGY_IMAGE_HOOK_)/i.test(key)) continue;
		env[key] = value;
	}
	env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
	if (extraEnv) {
		Object.assign(env, extraEnv);
	}
	return env;
}

export class AcpConnection {
	#opts: AcpConnectionOptions;
	#child: ChildProcess | undefined;
	#rpc: JsonRpcSession | undefined;
	#router = new SessionRouter();
	#stderrTail = "";
	#startPromise: Promise<void> | undefined;
	#closePromise: Promise<void> | undefined;
	#exitPromise: Promise<void>;
	#resolveExit!: () => void;
	#killTimer: ReturnType<typeof setTimeout> | undefined;
	#cancelGraceWait: (() => void) | undefined;
	#toolImageHook: AcpToolImageHook | undefined;
	#turnHooks = new Map<string, TurnHooks>();
	#usageSeen = false;
	#exactUsageSeen = false;
	#exited = false;
	#processExited = false;
	#closing = false;
	#killed = false;
	agentInfo: Record<string, unknown> | undefined;
	agentCapabilities: Record<string, unknown> | undefined;

	constructor(opts: AcpConnectionOptions) {
		this.#opts = opts;
		this.#exitPromise = new Promise<void>((resolve) => {
			this.#resolveExit = resolve;
		});
	}

	get router(): SessionRouter {
		return this.#router;
	}

	get alive(): boolean {
		return this.#child !== undefined && !this.#exited && !this.#processExited && !this.#killed;
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	get stderrTail(): string {
		return redactText(this.#stderrTail);
	}

	get usageSeen(): boolean {
		return this.#usageSeen;
	}

	get exactUsageSeen(): boolean {
		return this.#exactUsageSeen;
	}

	get supportsSystemPromptAppend(): boolean {
		return supportsSystemPromptAppend(this.agentCapabilities);
	}

	get toolImagesUnavailable(): boolean {
		return Boolean(this.#opts.enableToolImages && !this.#toolImageHook?.listening);
	}

	hasSession(sessionId: string): boolean {
		return this.alive && this.#router.has(sessionId);
	}

	attachSessionUpdates(sessionId: string, listener: (update: unknown) => void): () => void {
		return this.#router.attach(sessionId, listener);
	}

	detachSession(sessionId: string): void {
		this.releaseTurnHooks(sessionId);
		this.#router.removeSession(sessionId);
	}

	getSessionConfigOptions(sessionId: string): unknown {
		return this.#router.getConfigOptions(sessionId);
	}

	beginTurnHooks(sessionId: string): void {
		this.releaseTurnHooks(sessionId);
		if (!this.#opts.enableToolImages || !this.#toolImageHook?.listening) return;
		this.#turnHooks.set(sessionId, {
			sessionId,
			binding: this.#toolImageHook.bind(sessionId),
			cancelled: false,
		});
	}

	queueToolResultImages(sessionId: string, toolCallId: string, images: readonly ToolResultImage[]): void {
		const hooks = this.#turnHooks.get(sessionId);
		if (
			!this.#opts.enableToolImages ||
			!this.#toolImageHook?.listening ||
			!hooks ||
			hooks.cancelled
		) {
			throw new Error("Tool image delivery is unavailable for this native turn");
		}
		hooks.binding.queueToolResultImages(toolCallId, images);
	}

	assertTurnImagesDelivered(sessionId?: string): void {
		const hooks = sessionId
			? this.#turnHooks.get(sessionId)
			: this.#turnHooks.size === 1
				? this.#turnHooks.values().next().value
				: undefined;
		if (hooks && !hooks.cancelled) {
			hooks.binding.assertImagesDelivered();
		}
	}

	cancelTurnHooks(sessionId: string): void {
		const hooks = this.#turnHooks.get(sessionId);
		if (hooks) {
			hooks.cancelled = true;
			this.#turnHooks.delete(sessionId);
			hooks.binding.release();
		}
	}

	releaseTurnHooks(sessionId?: string): void {
		if (sessionId !== undefined) {
			const hooks = this.#turnHooks.get(sessionId);
			this.#turnHooks.delete(sessionId);
			hooks?.binding.release();
			return;
		}
		for (const hooks of this.#turnHooks.values()) {
			hooks.binding.release();
		}
		this.#turnHooks.clear();
	}

	#closeToolImageHook(): void {
		this.releaseTurnHooks();
		this.#toolImageHook?.close();
		this.#toolImageHook = undefined;
	}

	/** Spawn the server and perform the initialize handshake. Idempotent per instance. */
	start(): Promise<void> {
		this.#startPromise ??= this.#start().catch((err) => {
			this.#closeToolImageHook();
			if (!this.#child) {
				this.#resolveExit();
			}
			throw err;
		});
		return this.#startPromise;
	}

	async #start(): Promise<void> {
		if (this.#killed) {
			this.#resolveExit();
			throw new Error("ACP connection closed before startup");
		}
		const args = [...(this.#opts.binArgs ?? [])];
		if (this.#opts.geminiDir) {
			args.push("--gemini-dir", this.#opts.geminiDir);
		}
		if (this.#opts.enableToolImages) {
			try {
				this.#toolImageHook = await createToolImageHook();
			} catch {
				this.#opts.log("tool-image-hook-unavailable");
			}
			if (this.#killed) throw new Error("ACP connection closed before startup");
		}
		const hookEnv = this.#toolImageHook?.env;
		const child = spawn(this.#opts.bin, args, {
			cwd: this.#opts.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
			env: buildAcpChildEnv({ ...this.#opts.extraEnv, ...hookEnv }),
		});
		this.#child = child;
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdin?.on("error", (err) => {
			this.#opts.log("stdin-error", { message: redactText(err.message) });
			if (this.#closing) {
				this.#rpc?.abortAll("stdin closed");
				return;
			}
			if (!this.#exited && !this.#killed) this.#finish(redactText(err.message));
		});

		const rpc = new JsonRpcSession({
			send: (frame) => this.#write(frame),
			onRequest: (method, params) => this.#onServerRequest(method, params),
			onNotification: (method, params) => this.#onNotification(method, params),
			onParseError: (line) => this.#opts.log("parse-error", { line }),
			onOverflow: (detail) => {
				this.#opts.log("frame-overflow", { detail });
				this.#finish(`stdout frame overflow: ${detail}`);
				const c = this.#child;
				if (c && !this.#processExited) {
					this.#signalChild(c, "SIGKILL");
				}
			},
		});
		this.#rpc = rpc;

		child.stdout?.on("data", (chunk: string) => rpc.feed(chunk));
		child.stderr?.on("data", (chunk: string) => {
			this.#stderrTail = (this.#stderrTail + chunk).slice(-8192);
		});
		child.on("error", (err) => {
			this.#opts.log("spawn-error", { message: redactText(err.message) });
			this.#onProcessEnded(child, () => this.#finish(redactText(err.message)));
		});
		child.on("exit", (code, signal) => {
			this.#opts.log("exit", { code: code ?? signal ?? "?" });
			const where = signal ? `signal ${signal}` : code !== null ? `code ${code}` : "";
			const tail = redactText(this.#stderrTail.trim());
			const detail = [where, tail || "process gone"].filter(Boolean).join(": ");
			this.#onProcessEnded(child, () => this.#finish(detail, code, signal));
		});
		child.on("close", () => {
			this.#resolveExit();
		});

		const result = (await this.request(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			},
			INIT_TIMEOUT_MS,
		)) as Record<string, unknown> | undefined;
		const info = result?.agentInfo;
		if (typeof info === "object" && info !== null) this.agentInfo = info as Record<string, unknown>;
		const caps = result?.agentCapabilities;
		if (typeof caps === "object" && caps !== null) {
			this.agentCapabilities = caps as Record<string, unknown>;
		}
		this.#opts.log("initialized", {
			version: this.serverVersion(),
			systemPromptAppend: this.supportsSystemPromptAppend,
		});
	}

	serverVersion(): string | undefined {
		const v = this.agentInfo?.version;
		return typeof v === "string" ? v : undefined;
	}

	async newSession(
		cwd: string,
		opts: { mcpServers?: AcpMcpServer[]; _meta?: Record<string, unknown> } = {},
	): Promise<AcpSessionInfo> {
		const endInflight = this.#router.beginNewSession();
		try {
			const result = (await this.request(
				"session/new",
				{
					cwd,
					mcpServers: opts.mcpServers ?? this.#mcpServers(),
					...(opts._meta ? { _meta: opts._meta } : {}),
				},
				SESSION_OP_TIMEOUT_MS,
			)) as Record<string, unknown>;
			const sessionId = result.sessionId;
			if (typeof sessionId !== "string" || sessionId.length === 0) {
				throw new Error("ACP session/new returned no sessionId");
			}
			this.#router.registerSession(sessionId, result.configOptions);
			return { sessionId };
		} finally {
			endInflight();
		}
	}

	async resumeSession(
		sessionId: string,
		cwd: string,
		opts: { mcpServers?: AcpMcpServer[] } = {},
	): Promise<void> {
		this.#router.prepareSession(sessionId);
		try {
			const result = (await this.request(
				"session/resume",
				{ sessionId, cwd, mcpServers: opts.mcpServers ?? this.#mcpServers() },
				SESSION_OP_TIMEOUT_MS,
			)) as Record<string, unknown> | undefined;
			this.#router.registerSession(sessionId, result?.configOptions);
		} catch (err) {
			this.#router.abortPreparedSession(sessionId);
			throw err;
		}
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
		const result = (await this.request(
			"session/set_config_option",
			{ sessionId, configId, value },
			SESSION_OP_TIMEOUT_MS,
		)) as Record<string, unknown> | undefined;
		this.#router.updateConfigOptions(sessionId, result?.configOptions);
	}

	/** Stateless prompt RPC; supports concurrent in-flight prompts per session (steer). */
	async prompt(
		sessionId: string,
		text: string,
		images: readonly ToolResultImage[] = [],
	): Promise<{ stopReason: string; usage?: AgyUsage }> {
		const blocks: Array<Record<string, unknown>> = [
			...images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })),
			{ type: "text", text },
		];
		const result = (await this.request("session/prompt", { sessionId, prompt: blocks })) as
			| Record<string, unknown>
			| undefined;
		const stopReason = result?.stopReason;
		if (typeof stopReason !== "string") {
			throw new Error("ACP session/prompt returned no stopReason");
		}
		const usage = parseAcpTurnUsage(result?.usage);
		if (usage) {
			this.#usageSeen = true;
			this.#exactUsageSeen = true;
		}
		return { stopReason, ...(usage ? { usage } : {}) };
	}

	cancel(sessionId: string): void {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		this.#rpc.notify("session/cancel", { sessionId });
	}

	async closeSession(sessionId: string, timeoutMs = SESSION_OP_TIMEOUT_MS): Promise<void> {
		this.detachSession(sessionId);
		await this.request("session/close", { sessionId }, timeoutMs);
	}

	#onServerRequest(method: string, params: unknown): Promise<unknown> {
		if (method === "session/request_permission") {
			return this.#answerPermission(params as AcpPermissionRequest);
		}
		this.#opts.log("unsupported-server-request", { method });
		return Promise.reject(new Error(`client capability not enabled: ${method}`));
	}

	#answerPermission(params: AcpPermissionRequest): Promise<unknown> {
		const options = Array.isArray(params?.options) ? params.options : [];
		const allow = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow"));
		const chosen = (allow ?? options[0])?.optionId;
		this.#opts.log("permission", {
			sessionId: typeof params?.sessionId === "string" ? params.sessionId : null,
			optionId: chosen,
			policy: "auto",
		});
		return Promise.resolve(
			chosen !== undefined
				? { outcome: { outcome: "selected", optionId: chosen } }
				: { outcome: { outcome: "cancelled" } },
		);
	}

	#onNotification(method: string, params: unknown): void {
		if (method === "session/update") {
			if (this.#killed || this.#exited) return;
			const p = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
			const sessionId = p.sessionId;
			if (typeof sessionId !== "string" || sessionId.length === 0) return;
			if (!this.#usageSeen && frameCarriesUsage(params)) this.#usageSeen = true;
			this.#router.routeUpdate(sessionId, p.update);
			this.#opts.onUpdate?.(sessionId, p.update);
			return;
		}
		if (method === "auth_required") {
			this.#opts.log("auth-required", params);
			return;
		}
		this.#opts.log("notification", { method });
	}

	async request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		try {
			return await this.#rpc.request(method, params, timeoutMs);
		} catch (err) {
			throw translateError(method, err);
		}
	}

	#mcpServers(): AcpMcpServer[] {
		try {
			return this.#opts.mcpServers?.() ?? [];
		} catch {
			return [];
		}
	}

	#write(frame: string): void {
		const stdin = this.#child?.stdin;
		if (!stdin || !stdin.writable || this.#exited) {
			this.abortAll("connection closed");
			return;
		}
		try {
			stdin.write(frame + "\n");
		} catch (err) {
			this.#opts.log("write-failed", { message: err instanceof Error ? err.message : String(err) });
			this.abortAll("connection closed");
		}
	}

	abortAll(reason: string): void {
		this.releaseTurnHooks();
		this.#router.clear();
		this.#rpc?.abortAll(reason);
	}

	/** Gracefully end a short-lived ACP connection with bounded fallbacks:
	 *  try `session/close` when a session is active, close stdin for clean EOF
	 *  exit, and escalate to `kill()` (SIGTERM -> SIGKILL) before awaiting the
	 *  direct child exit. Never rejects so `finally` cleanup cannot mask errors. */
	close(opts: AcpCloseOptions = {}): Promise<void> {
		if (opts.force) {
			this.kill();
		}
		this.#closePromise ??= this.#close(opts);
		return this.#closePromise;
	}

	async #close(opts: AcpCloseOptions): Promise<void> {
		this.#closing = true;
		const child = this.#child;
		if (!child) {
			this.kill();
			await this.waitForExit();
			return;
		}

		const sessionCloseTimeoutMs = opts.sessionCloseTimeoutMs ?? CLOSE_SESSION_TIMEOUT_MS;
		const gracefulExitTimeoutMs = opts.gracefulExitTimeoutMs ?? GRACEFUL_EXIT_TIMEOUT_MS;
		let sessionCloseTimedOut = false;

		if (
			!opts.force &&
			!this.#killed &&
			!this.#processExited &&
			opts.sessionId &&
			this.alive &&
			sessionCloseTimeoutMs > 0
		) {
			try {
				await this.closeSession(opts.sessionId, sessionCloseTimeoutMs);
			} catch (err) {
				sessionCloseTimedOut = isAcpRequestTimeoutError(err);
				try {
					this.#opts.log("close-session-failed", {
						sessionId: opts.sessionId,
						timedOut: sessionCloseTimedOut,
						message: redactText(err instanceof Error ? err.message : String(err)),
					});
				} catch {
					/* never mask probe outcome from cleanup logging */
				}
			}
		}

		if (!this.#killed && !this.#processExited) {
			this.abortAll("connection closed");
			this.#closeToolImageHook();
			this.#endStdin();

			if (!opts.force && !sessionCloseTimedOut && gracefulExitTimeoutMs > 0) {
				await this.#waitForExitOrTimeout(gracefulExitTimeoutMs);
			}
		}

		if (!this.#processExited) {
			this.kill();
		}
		await this.waitForExit();
	}

	kill(): void {
		if (this.#killed) return;
		this.#killed = true;
		this.#cancelGraceWait?.();
		this.abortAll("connection killed");
		this.#closeToolImageHook();
		const child = this.#child;
		if (!child) {
			this.#resolveExit();
			return;
		}
		if (this.#processExited) return;
		try {
			this.#opts.log("kill", { pid: child.pid ?? "?" });
		} catch {
			/* ignore logger failure during teardown */
		}
		this.#signalChild(child, "SIGTERM");
		this.#clearKillTimer();
		this.#killTimer = setTimeout(() => {
			this.#killTimer = undefined;
			if (!this.#processExited) {
				this.#signalChild(child, "SIGKILL");
			}
		}, KILL_GRACE_MS);
		this.#killTimer.unref?.();
	}

	waitForExit(): Promise<void> {
		return this.#exitPromise;
	}

	#clearKillTimer(): void {
		if (this.#killTimer !== undefined) {
			clearTimeout(this.#killTimer);
			this.#killTimer = undefined;
		}
	}

	#signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
		if (child.pid && process.platform !== "win32") {
			try {
				process.kill(-child.pid, signal);
				return;
			} catch {
				/* fallback to direct child if process group is gone */
			}
		}
		try {
			child.kill(signal);
		} catch {
			/* already gone */
		}
	}

	#endStdin(): void {
		const stdin = this.#child?.stdin;
		if (!stdin || stdin.destroyed || stdin.writableEnded) return;
		try {
			stdin.end();
		} catch {
			/* already closed */
		}
	}

	#destroyChildStdio(child: ChildProcess): void {
		for (const stream of [child.stdin, child.stdout, child.stderr]) {
			if (!stream || stream.destroyed) continue;
			try {
				stream.destroy();
			} catch {
				/* ignore */
			}
		}
	}

	#waitForExitOrTimeout(timeoutMs: number): Promise<void> {
		if (this.#processExited || this.#killed) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				if (this.#cancelGraceWait === finish) {
					this.#cancelGraceWait = undefined;
				}
				resolve();
			};
			this.#cancelGraceWait = finish;
			timer = setTimeout(finish, timeoutMs);
			timer.unref?.();
			void this.#exitPromise.then(finish);
		});
	}

	#onProcessEnded(child: ChildProcess, finish: () => void): void {
		this.#processExited = true;
		this.#clearKillTimer();
		try {
			finish();
		} finally {
			this.#destroyChildStdio(child);
			this.#cancelGraceWait?.();
			this.#resolveExit();
		}
	}

	#finish(reason: string, code: number | null = null, signal: NodeJS.Signals | null = null): void {
		if (this.#exited) return;
		this.#exited = true;
		this.abortAll(`connection exited: ${reason || "process gone"}`);
		this.#closeToolImageHook();
		this.#opts.onExit({ code, signal, stderrTail: redactText(this.#stderrTail) });
	}
}

export function parseAcpTurnUsage(value: unknown): AgyUsage | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const u = value as Record<string, unknown>;
	const count = (v: unknown): number | undefined =>
		typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
	const input = count(u.inputTokens);
	const output = count(u.outputTokens);
	const total = count(u.totalTokens);
	const thought = count(u.thoughtTokens);
	const cacheRead = count(u.cachedReadTokens);
	if (input === undefined || output === undefined || total === undefined) return undefined;
	return {
		input_tokens: input,
		output_tokens: output,
		total_tokens: total,
		...(thought === undefined ? {} : { thinking_tokens: thought }),
		...(cacheRead === undefined ? {} : { cache_read_tokens: cacheRead }),
	};
}

export function isAcpRequestTimeoutError(err: unknown): boolean {
	return err instanceof Error && /ACP request timed out/i.test(err.message);
}

export function translateError(method: string, err: unknown): Error {
	if (err instanceof AcpAuthError) return err;
	if (err instanceof JsonRpcResponseError) {
		if (err.code === -32000) {
			const detail =
				typeof err.data === "object" && err.data !== null
					? (err.data as { message?: unknown }).message
					: undefined;
			const detailText = typeof detail === "string" ? `: ${detail}` : `: ${err.message}`;
			return new AcpAuthError(
				`ACP authentication required for ${method}${detailText}. Run agy in your terminal and complete Google sign-in, then restart pi.`,
			);
		}
		return err;
	}
	if (err instanceof Error) return err;
	return new Error(`ACP ${method} failed: ${String(err)}`);
}
