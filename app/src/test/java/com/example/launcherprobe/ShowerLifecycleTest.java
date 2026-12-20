package com.example.launcherprobe;

import static org.junit.Assert.*;

import android.os.Binder;
import android.view.Display;
import android.view.MotionEvent;
import com.ai.assistance.shower.IShowerService;
import java.lang.reflect.Field;
import java.lang.reflect.Proxy;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowDisplayManager;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
public class ShowerLifecycleTest {
    @Test public void appPickerWillNotRunOnTheDefaultDisplay() {
        android.os.Bundle extra = new android.os.Bundle();
        extra.putBinder("shower_home_capability", new Binder());
        var intent = new android.content.Intent().putExtra("shower_display_id", Display.DEFAULT_DISPLAY)
                .putExtra("shower_home_capability_bundle", extra);
        try (var activity = org.robolectric.Robolectric.buildActivity(ShowerHomeActivity.class, intent)) {
            activity.create();
            assertTrue(activity.get().isFinishing());
        }
    }

    @Test public void remotePointerIsScopedToCurrentDisplayGestureAndGeometry() throws Exception {
        var context = RuntimeEnvironment.getApplication();
        ShowerManager manager = new ShowerManager(context);
        ShowerController controller = new ShowerController(context, manager);
        Binder binder = new Binder();
        int[] size = {720, 1280};
        var actions = new java.util.ArrayList<Integer>();
        var secondary = new java.util.ArrayList<Integer>();
        var longPresses = new AtomicInteger();
        IShowerService service = (IShowerService) Proxy.newProxyInstance(
                IShowerService.class.getClassLoader(), new Class<?>[]{IShowerService.class},
                (proxy, method, args) -> {
                    if (method.getName().equals("asBinder")) return binder;
                    if (method.getName().equals("ensureDisplay")) return 21;
                    assertEquals(21, args[0]);
                    return switch (method.getName()) {
                        case "hasDisplay", "touchDisplay", "attachClient", "destroyDisplay" -> true;
                        case "getDisplaySize" -> size;
                        case "nextVideo" -> {
                            assertArrayEquals(new Object[]{21, 12, 17, 2050, true}, args);
                            yield null;
                        }
                        case "swipe" -> {
                            assertEquals(args[1], args[3]);
                            assertEquals(args[2], args[4]);
                            assertEquals((long) android.view.ViewConfiguration.getTapTimeout()
                                    + android.view.ViewConfiguration.getLongPressTimeout(), args[5]);
                            longPresses.incrementAndGet();
                            yield true;
                        }
                        case "injectKeyWithMeta" -> {
                            secondary.add((Integer) args[1]);
                            yield true;
                        }
                        case "injectTouch" -> {
                            assertEquals(false, args[2]);
                            MotionEvent event = (MotionEvent) args[1];
                            assertTrue(event.getX() >= 0 && event.getX() < size[0]);
                            actions.add(event.getActionMasked());
                            yield true;
                        }
                        default -> throw new AssertionError(method.getName());
                    };
                });
        Field serviceField = ShowerManager.class.getDeclaredField("service");
        serviceField.setAccessible(true);
        serviceField.set(manager, service);
        controller.create(720, 1280, 320, 500);
        controller.adoptSurfaceSession("screen");
        JSONObject event = new JSONObject().put("button", "left").put("width", 720).put("height", 1280)
                .put("x", 700).put("y", 20).put("gestureId", "a");
        assertTrue(controller.nextVideo("screen", 12, 17, 2050, true).getBoolean("pending"));
        for (String button : new String[]{"right", "middle", "back"}) {
            controller.pointer(event.put("button", button).put("phase", "down"));
            controller.pointer(event.put("phase", "cancel"));
            controller.pointer(event.put("phase", "down"));
            controller.pointer(event.put("phase", "up"));
        }
        assertEquals(1, longPresses.get());
        assertEquals(java.util.List.of(android.view.KeyEvent.KEYCODE_HOME, android.view.KeyEvent.KEYCODE_BACK), secondary);
        controller.pointer(event.put("button", "left").put("phase", "down"));
        controller.pointer(event.put("phase", "move"));
        assertThrows(ShowerSurfaceBridge.Failure.class, () -> controller.pointer(event.put("gestureId", "b")));
        size[0] = 640;
        assertThrows(ShowerSurfaceBridge.Failure.class, () -> controller.pointer(event.put("gestureId", "a").put("phase", "up")));
        controller.pointer(event.put("phase", "cancel"));
        assertEquals(java.util.List.of(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE, MotionEvent.ACTION_CANCEL), actions);
        controller.release();
    }

    @Test public void defaultCreateUsesCurrentFullDefaultDisplayMetricsInLandscape() throws Exception {
        ShadowDisplayManager.changeDisplay(Display.DEFAULT_DISPLAY,
                "w1920dp-h822dp-land-xhdpi");
        ShowerToolBridge tools = new ShowerToolBridge(RuntimeEnvironment.getApplication());
        int[] requested = new int[4];
        Binder binder = new Binder();
        IShowerService service = (IShowerService) Proxy.newProxyInstance(
                IShowerService.class.getClassLoader(), new Class<?>[]{IShowerService.class},
                (proxy, method, args) -> {
                    switch (method.getName()) {
                        case "asBinder": return binder;
                        case "ensureDisplay":
                            for (int index = 0; index < requested.length; index++) {
                                requested[index] = (Integer) args[index];
                            }
                            return 7;
                        case "hasDisplay": return (Integer) args[0] == 7;
                        case "getDisplaySize":
                            return (Integer) args[0] == 7 ? new int[]{requested[0], requested[1]} : null;
                        case "attachClient":
                        case "touchDisplay":
                        case "tap": return true;
                        default: throw new AssertionError("Unexpected Binder call: " + method.getName());
                    }
                });
        Field managerField = ShowerToolBridge.class.getDeclaredField("manager");
        managerField.setAccessible(true);
        Field serviceField = ShowerManager.class.getDeclaredField("service");
        serviceField.setAccessible(true);
        serviceField.set(managerField.get(tools), service);

        JSONObject created = tools.executeOwner("chat", new JSONObject().put("action", "create"));
        assertArrayEquals(new int[]{3840, 1648, 320, 500}, requested);
        assertEquals(3840, created.getInt("width"));
        assertEquals(1648, created.getInt("height"));
        assertEquals(320, created.getInt("dpi"));
        JSONObject tapped = tools.executeOwner("chat", new JSONObject().put("action", "tap")
                .put("x", 3839).put("y", 1647));
        assertEquals(3839, tapped.getInt("x"));
        assertEquals(1647, tapped.getInt("y"));
    }

    @Test public void chatOwnershipReuseReleaseAndExpiredDisplayRecovery() throws Exception {
        ShowerToolBridge tools = new ShowerToolBridge(RuntimeEnvironment.getApplication());
        Set<Integer> active = new HashSet<>();
        AtomicInteger nextId = new AtomicInteger(10);
        Binder binder = new Binder();
        IShowerService service = (IShowerService) Proxy.newProxyInstance(
                IShowerService.class.getClassLoader(), new Class<?>[]{IShowerService.class},
                (proxy, method, args) -> {
                    switch (method.getName()) {
                        case "asBinder": return binder;
                        case "ensureDisplay":
                            int id = nextId.incrementAndGet();
                            active.add(id);
                            return id;
                        case "attachClient":
                        case "hasDisplay":
                        case "touchDisplay": return active.contains((Integer) args[0]);
                        case "getDisplaySize":
                            return active.contains((Integer) args[0]) ? new int[]{1088, 1920} : null;
                        case "destroyDisplay": return active.remove((Integer) args[0]);
                        case "injectKeyWithMeta":
                            assertTrue("Input must target an existing nonzero display", active.contains((Integer) args[0]));
                            return true;
                        default: throw new AssertionError("Unexpected Binder call: " + method.getName());
                    }
                });
        Field managerField = ShowerToolBridge.class.getDeclaredField("manager");
        managerField.setAccessible(true);
        Object manager = managerField.get(tools);
        Field serviceField = ShowerManager.class.getDeclaredField("service");
        serviceField.setAccessible(true);
        serviceField.set(manager, service);

        JSONObject create = new JSONObject().put("action", "create");
        assertThrows(IllegalArgumentException.class, () -> tools.executeOwner(null, create));
        int a = tools.executeOwner("chat-a", create).getInt("displayId");
        int b = tools.executeOwner("chat-b", create).getInt("displayId");
        assertNotEquals(a, b);
        assertEquals(Set.of(a, b), active);
        assertTrue(tools.executeOwner("chat-a", create).getBoolean("reused"));
        assertEquals(300_000, tools.executeOwner("chat-b", create).getInt("idleTimeoutMs"));

        // Model-supplied IDs cannot redirect release to another conversation.
        tools.executeOwner("chat-a", new JSONObject().put("action", "release")
                .put("conversationId", "chat-b").put("displayId", b));
        assertEquals(Set.of(b), active);
        assertSame("Releasing one screen must not stop the shared service", service, serviceField.get(manager));
        JSONObject key = new JSONObject().put("action", "key").put("key", "BACK");
        assertEquals(b, tools.executeOwner("chat-b", key).getInt("displayId"));

        a = tools.executeOwner("chat-a", create).getInt("displayId");
        active.remove(a); // Server reclaimed this chat's idle display while another chat stayed active.
        assertThrows(IllegalStateException.class, () -> tools.executeOwner("chat-a", key));
        assertEquals(b, tools.executeOwner("chat-b", key).getInt("displayId"));
        JSONObject recreated = tools.executeOwner("chat-a", create);
        assertFalse(recreated.getBoolean("reused"));
        assertNotEquals(a, recreated.getInt("displayId"));

        active.remove(recreated.getInt("displayId"));
        assertFalse("create must also recover expiry without a preceding failed input",
                tools.executeOwner("chat-a", create).getBoolean("reused"));
        tools.executeOwner("chat-a", new JSONObject().put("action", "release"));
        assertEquals(Set.of(b), active);
        tools.shutdown();
        assertTrue(active.isEmpty());
    }
}
