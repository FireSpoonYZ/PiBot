// Declarative Antigravity ACP dialect: capability negotiation, internal retry-chunk
// suppression, standalone provider failure notice classification, and poisoned-session
// detection (modeled on Orca's antigravity-dialect / executor-error / quota-notice).

import {
	AGY_ACCOUNT_DISABLED_FAILURE,
	AGY_HISTORY_CHANGED,
	AGY_QUOTA_EXHAUSTED,
} from "../../center-contract/antigravity.js";
import { redactText } from "./vendor/redact.ts";

export interface DialectFailure {
	code?: string;
	message: string;
}

const MAX_NOTICE_CHARS = 4096;
const MAX_QUOTA_NOTICE_CHARS = 2048;

// agy 1.5+ emits this warning chunk before retrying internally on empty model output.
const EMPTY_OUTPUT_RETRY_CHUNK_RE = /^\s*\u26a0\uFE0F?\s*Model produced invalid output\.\s*$/u;

// Multi-paragraph prose (blank line separator) is never a standalone provider notice.
const BLANK_LINE_RE = /\r?\n[ \t]*\r?\n/;

const ACCOUNT_DISABLED_NOTICE_RE =
	/^(?:\u26a0\uFE0F?\s*)?This service has been disabled in this account for violation of Terms of Service\.\s+Please submit an appeal to continue using this product\.$/u;

const QUOTA_NOTICE_RE =
	/^\u26a0\uFE0F?\s*((?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model)\b.*)$/u;

const NETWORK_NOTICE_RE =
	/^\u26a0\uFE0F?\s*(There was a network issue connecting to the server, please try again\.)$/u;

const SESSION_LOSS_NOTICE_RE =
	/^\u26a0\uFE0F?\s*((?:Session not found\b|Failed to rebuild agent:)[\s\S]*)$/u;

const EXECUTOR_OR_RPC_NOTICE_RE =
	/^\u26a0\uFE0F?\s*((?:agent executor error\b|failed to construct executor\b|request failed\b|(?:CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|INTERNAL|UNAVAILABLE|UNAUTHENTICATED)(?=$|[\s:—([]))[\s\S]*)$/u;

/** True when an `agent_message_chunk` is an internal agy empty-output retry notice. */
export function isEmptyOutputRetryChunk(text: string): boolean {
	return typeof text === "string" && EMPTY_OUTPUT_RETRY_CHUNK_RE.test(text);
}

/** True when an error or notice indicates the native agy session is lost or poisoned
 *  and cannot recover without starting a fresh conversation via `/clear`. */
export function isSessionPoisonedText(text: string): boolean {
	if (!text) return false;
	if (/\bsession not found\b/i.test(text)) return true;
	if (/\bfailed to rebuild agent:/i.test(text)) return true;
	if (/corrupted thought signature/i.test(text) && /(?:\b400\b|INVALID_ARGUMENT)/i.test(text)) {
		return true;
	}
	if (/unknown model key\s+MODEL_PLACEHOLDER_/i.test(text)) return true;
	if (/failed to construct executor:\s*plan model not specified/i.test(text)) return true;
	return false;
}

/** Classify standalone upstream provider notices that `agy` emits as ordinary assistant
 *  text followed by `stopReason: "end_turn"`. Returns `null` for normal assistant prose
 *  (including multi-paragraph explanations quoting a warning). */
export function classifyTurnNotice(rawText: string): DialectFailure | null {
	if (typeof rawText !== "string" || rawText.length === 0) return null;
	const trimmed = rawText.trim();
	if (!trimmed || trimmed.length > MAX_NOTICE_CHARS) return null;
	if (BLANK_LINE_RE.test(trimmed)) return null;

	if (ACCOUNT_DISABLED_NOTICE_RE.test(trimmed)) {
		return {
			code: AGY_ACCOUNT_DISABLED_FAILURE.code,
			message: AGY_ACCOUNT_DISABLED_FAILURE.message,
		};
	}

	if (!/[\r\n]/.test(trimmed) && trimmed.length <= MAX_QUOTA_NOTICE_CHARS) {
		const quotaMatch = QUOTA_NOTICE_RE.exec(trimmed);
		if (quotaMatch?.[1]) {
			return {
				code: AGY_QUOTA_EXHAUSTED,
				message: redactText(quotaMatch[1].trim()),
			};
		}
	}

	const sessionMatch = SESSION_LOSS_NOTICE_RE.exec(trimmed);
	if (sessionMatch?.[1]) {
		const detail = redactText(sessionMatch[1].trim());
		return {
			code: AGY_HISTORY_CHANGED,
			message: `The native Antigravity session cannot continue (${detail}); use /clear to start a new session.`,
		};
	}

	const networkMatch = NETWORK_NOTICE_RE.exec(trimmed);
	if (networkMatch?.[1]) {
		return { message: redactText(networkMatch[1]) };
	}

	const rpcMatch = EXECUTOR_OR_RPC_NOTICE_RE.exec(trimmed);
	if (rpcMatch?.[1]) {
		const detail = redactText(rpcMatch[1].trim());
		if (isSessionPoisonedText(detail)) {
			return {
				code: AGY_HISTORY_CHANGED,
				message: `The native Antigravity session cannot continue (${detail}); use /clear to start a new session.`,
			};
		}
		if (/^UNAUTHENTICATED\b/.test(detail)) {
			return { code: "UNAUTHENTICATED", message: detail };
		}
		return { message: detail };
	}

	return null;
}

function extractErrorDetail(error: unknown): string {
	if (typeof error === "string") return error;
	if (error instanceof Error) {
		const data = (error as { data?: unknown }).data;
		if (typeof data === "string" && data.length > 0) {
			return `${error.message}: ${data}`;
		}
		if (data && typeof data === "object") {
			const dataMsg = (data as { message?: unknown; details?: unknown }).message ??
				(data as { details?: unknown }).details;
			if (typeof dataMsg === "string" && dataMsg.length > 0) {
				return `${error.message}: ${dataMsg}`;
			}
		}
		return error.message;
	}
	return String(error ?? "Antigravity turn failed");
}

/** Classify RPC / turn failures, mapping native session loss & poisoning to `AGY_HISTORY_CHANGED`. */
export function classifyTurnError(
	error: unknown,
	opts: { sessionLoadFailed?: boolean } = {},
): DialectFailure {
	const rawDetail = extractErrorDetail(error);
	const clean = redactText(rawDetail || "Antigravity turn failed");

	if (opts.sessionLoadFailed) {
		return {
			code: AGY_HISTORY_CHANGED,
			message: "The native Antigravity session could not be resumed; use /clear to start a new session.",
		};
	}

	if (isSessionPoisonedText(rawDetail)) {
		return {
			code: AGY_HISTORY_CHANGED,
			message: `The native Antigravity session cannot continue (${clean}); use /clear to start a new session.`,
		};
	}

	const explicitCode =
		error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
			? ((error as { code: string }).code)
			: undefined;

	if (
		explicitCode === "UNAUTHENTICATED" ||
		(error instanceof Error && error.name === "AcpAuthError") ||
		/authentication required|\bUNAUTHENTICATED\b/i.test(rawDetail)
	) {
		return { code: "UNAUTHENTICATED", message: clean };
	}

	return {
		...(explicitCode ? { code: explicitCode } : {}),
		message: clean,
	};
}

/** True when `initialize` advertised `_meta.antigravity.systemPrompt.append === true`. */
export function supportsSystemPromptAppend(agentCapabilities: unknown): boolean {
	if (!agentCapabilities || typeof agentCapabilities !== "object") return false;
	const meta = (agentCapabilities as { _meta?: unknown })._meta;
	if (!meta || typeof meta !== "object") return false;
	const agy = (meta as { antigravity?: unknown }).antigravity;
	if (!agy || typeof agy !== "object") return false;
	const sp = (agy as { systemPrompt?: unknown }).systemPrompt;
	if (!sp || typeof sp !== "object") return false;
	return (sp as { append?: unknown }).append === true;
}

/** Build `session/new` `_meta` payload for appending initial system instructions. */
export function buildSystemPromptAppendMeta(initialSystemPrompt: string): Record<string, unknown> {
	return {
		antigravity: {
			systemPrompt: {
				append: initialSystemPrompt,
			},
		},
	};
}
