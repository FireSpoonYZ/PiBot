package com.example.launcherprobe;

// The user service accepts PiBot business operations, never package or AppFunction IDs.
interface IPhoneApps {
    String availableTools() = 0;
    String execute(String operation, String argumentsJson, long deadlineMs) = 1;
    void destroy() = 16777114;
}
