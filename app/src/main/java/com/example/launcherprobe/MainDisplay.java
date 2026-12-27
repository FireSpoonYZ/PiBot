package com.example.launcherprobe;

import android.app.ActivityOptions;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.view.Display;

/**
 * 普通外部与主界面启动统一指定主屏（display 0），避免受 Shower 虚拟屏影响；不做无选屏降级。
 */
final class MainDisplay {
    private MainDisplay() { }

    static Bundle options() {
        return ActivityOptions.makeBasic()
                .setLaunchDisplayId(Display.DEFAULT_DISPLAY)
                .toBundle();
    }

    static void startActivity(Context context, Intent intent) {
        context.startActivity(intent, options());
    }
}
