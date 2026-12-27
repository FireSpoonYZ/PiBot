package com.ai.assistance.shower;

/**
 * Per-display capability Binder handed by shower-server to ShowerHomeActivity.
 * Bound to a single virtual display and invalidated once that display is released.
 */
interface IShowerHome {
    /** Returns true only while this capability's bound virtual display is still active. */
    boolean isActiveForDisplay(int displayId);

    /**
     * Launches a launchable package on this capability's bound virtual display through
     * Main.launchPackage, preserving cross-bot occupancy limits and display lifecycle checks.
     */
    boolean launchPackage(String packageName);
}
