package com.example.launcherprobe;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.os.Bundle;
import android.os.IBinder;
import android.os.RemoteException;
import android.util.LruCache;
import android.view.Display;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.BaseAdapter;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.SearchView;
import android.widget.TextView;

import com.ai.assistance.shower.IShowerHome;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.Collator;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** A normal, display-bound task under the opened apps, never an Android HOME handler. */
public final class ShowerHomeActivity extends Activity {
    private record App(String label, String id) {}

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final IBinder.DeathRecipient died = () -> runOnUiThread(this::finishAndRemoveTask);
    private final LruCache<String, Drawable> icons = new LruCache<>(48);
    private final List<App> filtered = new ArrayList<>();
    private List<App> apps;
    private IShowerHome home;
    private int displayId;
    private SearchView search;
    private TextView status;
    private ListView list;

    private boolean onShowerDisplay() {
        if (displayId <= Display.DEFAULT_DISPLAY) return false;
        Display current;
        try {
            current = getDisplay();
        } catch (UnsupportedOperationException detached) {
            return false;
        }
        return current != null && current.isValid()
                && current.getDisplayId() == displayId && "ShowerVirtualDisplay".equals(current.getName());
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Intent intent = getIntent();
        displayId = intent.getIntExtra("shower_display_id", -1);
        Bundle extras = intent.getBundleExtra("shower_home_capability_bundle");
        IBinder binder = extras == null ? null : extras.getBinder("shower_home_capability");
        if (!onShowerDisplay() || binder == null) {
            finishAndRemoveTask();
            return;
        }
        try {
            binder.linkToDeath(died, 0);
        } catch (RemoteException unavailable) {
            finishAndRemoveTask();
            return;
        }
        home = IShowerHome.Stub.asInterface(binder);
        buildUi();
        worker.execute(this::loadApps);
    }

    @Override protected void onResume() {
        super.onResume();
        if (!onShowerDisplay()) finishAndRemoveTask();
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        if (!onShowerDisplay()) finishAndRemoveTask();
    }

    @Override protected void onDestroy() {
        if (home != null) home.asBinder().unlinkToDeath(died, 0);
        worker.shutdownNow();
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
            view.setPadding(safe.left + dp(20), safe.top + dp(20), safe.right + dp(20), safe.bottom);
            return insets;
        });
        TextView title = new TextView(this);
        title.setText(R.string.shower_home_title);
        title.setTextSize(23);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setAccessibilityHeading(true);
        root.addView(title);
        TextView subtitle = new TextView(this);
        subtitle.setText(R.string.shower_home_subtitle);
        subtitle.setPadding(0, dp(4), 0, dp(12));
        root.addView(subtitle);

        search = new SearchView(this);
        search.setIconifiedByDefault(false);
        search.setQueryHint(getString(R.string.shower_home_search_hint));
        search.setOnQueryTextListener(new SearchView.OnQueryTextListener() {
            @Override public boolean onQueryTextSubmit(String query) { return false; }
            @Override public boolean onQueryTextChange(String query) { filter(query); return true; }
        });
        root.addView(search);
        status = new TextView(this);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setPadding(0, dp(12), 0, dp(12));
        status.setText(R.string.shower_home_loading);
        root.addView(status);
        list = new ListView(this);
        list.setDivider(null);
        list.setAdapter(new AppsAdapter());
        list.setOnItemClickListener((parent, row, position, id) -> launch(filtered.get(position)));
        root.addView(list, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setContentView(root);
        list.requestFocus();
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, () -> {
                    search.setQuery("", false);
                    search.clearFocus();
                });
    }

    private void loadApps() {
        try {
            if (!home.isActiveForDisplay(displayId)) {
                runOnUiThread(this::finishAndRemoveTask);
                return;
            }
            Set<String> launchable = new HashSet<>();
            Intent query = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            for (var item : getPackageManager().queryIntentActivities(query, PackageManager.ResolveInfoFlags.of(0))) {
                if (item.activityInfo != null && item.activityInfo.exported) launchable.add(item.activityInfo.packageName);
            }
            launchable.remove(getPackageName());
            JSONArray catalog = new AppCatalog(this).execute(new JSONObject().put("action", "list"));
            List<App> entries = new ArrayList<>();
            for (int i = 0; i < catalog.length(); i++) {
                JSONObject item = catalog.getJSONObject(i);
                String id = item.getString("packageName");
                if (launchable.contains(id)) entries.add(new App(item.getString("label"), id));
            }
            Collator order = Collator.getInstance();
            entries.sort((a, b) -> order.compare(a.label(), b.label()));
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing() || !onShowerDisplay()) return;
                apps = entries;
                filter(search.getQuery().toString());
            });
        } catch (Exception failure) {
            runOnUiThread(() -> status.setText(R.string.shower_home_load_failed));
        }
    }

    private void filter(String query) {
        if (apps == null) return;
        filtered.clear();
        for (App app : apps) {
            if (AppSearch.matches(app.label(), app.id(), query.trim())) filtered.add(app);
        }
        status.setVisibility(filtered.isEmpty() ? View.VISIBLE : View.GONE);
        status.setText(apps.isEmpty() ? R.string.shower_home_empty : R.string.shower_home_no_match);
        ((AppsAdapter) list.getAdapter()).notifyDataSetChanged();
    }

    private void launch(App app) {
        if (!onShowerDisplay() || !list.isEnabled()) return;
        search.clearFocus();
        list.setEnabled(false);
        status.setVisibility(View.GONE);
        worker.execute(() -> {
            boolean opened;
            try {
                opened = home.launchPackage(app.id());
            } catch (RemoteException | RuntimeException rejected) {
                opened = false;
            }
            boolean success = opened;
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing()) return;
                list.setEnabled(true);
                if (!success) {
                    status.setText(getString(R.string.shower_home_launch_failed, app.label()));
                    status.setVisibility(View.VISIBLE);
                }
            });
        });
    }

    private final class AppsAdapter extends BaseAdapter {
        @Override public int getCount() { return filtered.size(); }
        @Override public App getItem(int position) { return filtered.get(position); }
        @Override public long getItemId(int position) { return position; }

        @Override public View getView(int position, View recycled, ViewGroup parent) {
            TextView row = recycled instanceof TextView text ? text : new TextView(ShowerHomeActivity.this);
            App app = getItem(position);
            row.setMinHeight(dp(60));
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setCompoundDrawablePadding(dp(16));
            row.setTextSize(16);
            row.setText(app.label());
            Drawable icon = icons.get(app.id());
            if (icon == null) {
                try {
                    icon = getPackageManager().getApplicationIcon(app.id());
                    icon.setBounds(0, 0, dp(36), dp(36));
                    icons.put(app.id(), icon);
                } catch (PackageManager.NameNotFoundException ignored) { /* uninstalled */ }
            }
            row.setCompoundDrawablesRelative(icon, null, null, null);
            return row;
        }
    }
}
