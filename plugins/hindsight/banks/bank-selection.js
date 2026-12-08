function codedError(code, message) {
    return Object.assign(new Error(message), { code });
}
export function resolveOperationBank(args) {
    const requested = args.requestedBank?.trim();
    if (!requested || requested === "project")
        return args.projectBankId;
    if (requested === "global") {
        // Stable codes let host tool wrappers distinguish local configuration state
        // from backend/network failures instead of reporting HINDSIGHT_UNAVAILABLE.
        if (!args.config.banks.user.enabled)
            throw codedError("HINDSIGHT_SHARED_DISABLED", "User Hindsight bank is disabled. Enable banks.user first.");
        if (!args.config.banks.user.bankId)
            throw codedError("HINDSIGHT_NOT_CONFIGURED", "User Hindsight bank ID is not configured.");
        return args.config.banks.user.bankId;
    }
    return requested;
}
