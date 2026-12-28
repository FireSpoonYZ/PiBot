// Bounded graceful shutdown for short-lived Antigravity ACP probe connections
// (auth status, catalog discovery, CLI smoke test). Keeps normal chat lifecycle
// untouched and never masks the probe's own result or error.

import type { AcpConnection } from "./vendor/acp/connection.ts";
import { redactText } from "./vendor/redact.ts";

const SESSION_CLOSE_TIMEOUT_MS = 1_500;
const GRACEFUL_EXIT_TIMEOUT_MS = 1_500;
const FINAL_EXIT_TIMEOUT_MS = 2_500;

export type ProbeConnectionLike = Pick<
	AcpConnection,
	"alive" | "pid" | "closeSession" | "endInput" | "kill" | "waitForExit"
>;

export interface CloseProbeOptions {
	sessionId?: string;
	force?: boolean;
	signal?: AbortSignal;
	log?: (msg: string, data?: unknown) => void;
}

export function isAcpRequestTimeoutError(err: unknown): boolean {
	return err instanceof Error && /ACP request timed out/i.test(err.message);
}

function waitForWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (completed: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(completed);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		timer.unref?.();
		void promise.then(() => finish(true));
	});
}

function safeLog(
	log: ((msg: string, data?: unknown) => void) | undefined,
	msg: string,
	data?: unknown,
): void {
	if (!log) return;
	try {
		log(msg, data);
	} catch {
		/* never mask probe outcome from cleanup logging */
	}
}

export async function closeProbeConnection(
	conn: ProbeConnectionLike,
	opts: CloseProbeOptions = {},
): Promise<void> {
	let exited = false;
	const exitDone = conn.waitForExit().then(
		() => {
			exited = true;
		},
		() => {
			exited = true;
		},
	);
	// Yield once so an already-resolved waitForExit() updates `exited` before teardown branches.
	await Promise.resolve();

	const onAbort = (): void => {
		if (!exited) conn.kill();
	};
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const forced = (): boolean => Boolean(opts.force || opts.signal?.aborted);
		let sessionCloseTimedOut = false;
		if (!forced() && opts.sessionId && conn.alive) {
			try {
				await conn.closeSession(opts.sessionId, SESSION_CLOSE_TIMEOUT_MS);
			} catch (err) {
				sessionCloseTimedOut = isAcpRequestTimeoutError(err);
				safeLog(opts.log, "probe-close-session-failed", {
					sessionId: opts.sessionId,
					timedOut: sessionCloseTimedOut,
					message: redactText(err instanceof Error ? err.message : String(err)),
				});
			}
		}

		if (!forced() && !sessionCloseTimedOut && !exited && conn.alive) {
			conn.endInput();
			await waitForWithTimeout(exitDone, GRACEFUL_EXIT_TIMEOUT_MS);
		}

		if (!exited) {
			conn.kill();
			const completed = await waitForWithTimeout(exitDone, FINAL_EXIT_TIMEOUT_MS);
			if (!completed) {
				const detail = { pid: conn.pid ?? null, timeoutMs: FINAL_EXIT_TIMEOUT_MS };
				if (opts.log) {
					safeLog(opts.log, "probe-close-timeout", detail);
				} else {
					try {
						console.warn(
							`[antigravity] probe close timed out waiting for exit (pid=${detail.pid ?? "unknown"})`,
						);
					} catch {
						/* ignore */
					}
				}
			}
		}
	} finally {
		opts.signal?.removeEventListener("abort", onAbort);
	}
}
