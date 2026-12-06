// Turn-driver types for the Antigravity ACP bridge.

export type DriverState = "idle" | "starting" | "ready" | "running" | "dead";

export interface ToolResultImage {
	data: string;
	mimeType: string;
}

export interface DriverProfile {
	cwd: string;
	model: string;
	effort?: string;
	mode?: string;
}

export interface DriverTurnRequest extends DriverProfile {
	/** Existing native session to reuse (hot) or resume (cold via session/resume). */
	conversationId?: string | null;
	/** Custom agy agent name (static `pibot-center`). */
	agentName?: string;
	/** Initial system instructions for a brand-new native session (`session/new`). */
	initialSystemPrompt?: string;
	prompt: string;
	/** Persist session binding after session setup and before the first prompt is sent. */
	beforePrompt?: (info: { conversationId: string }) => void | Promise<void>;
	/** Image blocks riding with the prompt, forwarded as ACP `image` content blocks. */
	images?: ToolResultImage[];
	signal?: AbortSignal;
}

export type AgyUsage = {
	input_tokens?: number;
	output_tokens?: number;
	thinking_tokens?: number;
	cache_read_tokens?: number;
	total_tokens?: number;
};

export type DriverActivity =
	| { type: "text"; delta: string }
	| { type: "thought"; tokens?: number; delta?: string }
	| {
			type: "tool_start";
			stepId?: number;
			name: string;
			args: Record<string, unknown>;
			mcpServer?: string;
			toolCallId?: string;
	  }
	| {
			type: "tool_done";
			stepId?: number;
			name: string;
			args: Record<string, unknown>;
			mcpServer?: string;
			toolCallId?: string;
			output?: string;
			durationSeconds?: number;
			diff?: { path: string; oldText?: string; newText: string };
	  }
	| {
			type: "tool_error";
			stepId?: number;
			name: string;
			message: string;
			mcpServer?: string;
			toolCallId?: string;
	  }
	| { type: "usage"; usage: AgyUsage };

export interface TurnOutcome {
	conversationId?: string;
	status: "OK" | "ERROR" | "UNKNOWN";
	response: string;
	error?: string;
	rawError?: unknown;
	usage?: AgyUsage;
	finished: boolean;
	aborted: boolean;
	/** ACP could not resume the requested session before dispatching a prompt. */
	sessionLoadFailed?: true;
	promptAttempted?: boolean;
	promptTerminal?: boolean;
}

export interface TurnHandle {
	id: string;
	outcome: Promise<TurnOutcome>;
	next(): Promise<DriverActivity | null>;
}

export interface TurnDriver {
	readonly state: DriverState;
	readonly alive: boolean;
	readonly activeSessionId: string | null;
	readonly activeHandle: TurnHandle | null;
	run(request: DriverTurnRequest): Promise<TurnHandle>;
	steer(prompt: string, images?: ToolResultImage[]): Promise<void>;
	queueToolResultImages?(toolCallId: string, images: readonly ToolResultImage[]): void;
	cancel(): void;
	set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined);
	close(reason: "recycle" | "shutdown", cause?: string): Promise<void>;
}
