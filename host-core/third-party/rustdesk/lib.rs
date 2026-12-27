// PiBot's per-encoder WASM adapter for RustDesk VideoQoS. No Cargo dependencies.
#![allow(dead_code)]

mod codec;
mod video_qos;

#[cfg(target_arch = "wasm32")]
use std::time::Duration;

#[cfg(target_arch = "wasm32")]
#[derive(Debug, Clone, Copy)]
struct Instant(Duration);

#[cfg(target_arch = "wasm32")]
impl Instant {
    fn now() -> Self {
        #[link(wasm_import_module = "env")]
        extern "C" {
            fn monotonic_ms() -> f64;
        }
        Self(Duration::from_secs_f64(unsafe { monotonic_ms() } / 1000.0))
    }

    fn saturating_duration_since(self, earlier: Self) -> Duration {
        self.0.saturating_sub(earlier.0)
    }
}

use std::cell::RefCell;
use video_qos::VideoQoS;

// One instance per encoder. Android viewers share the same MediaCodec.
thread_local! {
    static QOS: RefCell<VideoQoS> = RefCell::default();
}

#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn open(id: i32, fps: u32, linux: bool) {
    QOS.with_borrow_mut(|q| {
        if id == 1 {
            q.first_reply_adjusts_ratio = !linux;
            q.new_display("shower".into());
            q.set_support_changing_quality("shower", true);
        }
        q.on_connection_open(id);
        q.user_custom_fps(id, fps);
        q.update_display_data("shower", 0);
    });
}

#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn disconnect(id: i32) {
    QOS.with_borrow_mut(|q| q.on_connection_close(id));
}

#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn reply(id: i32, ms: u32) {
    QOS.with_borrow_mut(|q| q.user_network_delay(id, ms));
}

#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn tick(id: i32, elapsed: u32, encoded: usize) {
    QOS.with_borrow_mut(|q| {
        q.user_delay_response_elapsed(id, elapsed.into());
        q.update_display_data("shower", encoded);
    });
}

#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn decoder_fps(id: i32, fps: u32) {
    QOS.with_borrow_mut(|q| q.user_custom_fps(id, fps));
}

#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn fps() -> u32 {
    QOS.with_borrow(VideoQoS::fps)
}

#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn bitrate(width: usize, height: usize, android: bool) -> u32 {
    QOS.with_borrow_mut(|q| {
        let kbps = codec::calc_bitrate(width, height, q.ratio(), android);
        q.store_bitrate(kbps);
        kbps
    })
}
