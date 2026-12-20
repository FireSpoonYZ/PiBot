// RustDesk 1.5.5 (c8fcee54), Copyright © 2026 Purslane Tech Pte. Ltd.
// AGPL-3.0; see LICENSE and THIRD_PARTY_NOTICES.md. Adapted for PiBot 2026-12-20.
// libs/scrap/src/common/codec.rs + hwcodec.rs. Dimensions already use encoded pixels.
pub const BR_BEST: f32 = 1.5;
pub const BR_BALANCED: f32 = 0.67;
pub const BR_SPEED: f32 = 0.5;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Quality {
    Best,
    Balanced,
    Low,
    Custom(f32),
}

impl Default for Quality {
    fn default() -> Self {
        Self::Balanced
    }
}

impl Quality {
    pub fn is_custom(&self) -> bool {
        match self {
            Quality::Custom(_) => true,
            _ => false,
        }
    }

    pub fn ratio(&self) -> f32 {
        match self {
            Quality::Best => BR_BEST,
            Quality::Balanced => BR_BALANCED,
            Quality::Low => BR_SPEED,
            Quality::Custom(v) => *v,
        }
    }
}

pub fn base_bitrate(width: u32, height: u32) -> u32 {
    const RESOLUTION_PRESETS: &[(u32, u32, u32)] = &[
        (640, 480, 400),     // VGA, 307k pixels
        (800, 600, 500),     // SVGA, 480k pixels
        (1024, 768, 800),    // XGA, 786k pixels
        (1280, 720, 1000),   // 720p, 921k pixels
        (1366, 768, 1100),   // HD, 1049k pixels
        (1440, 900, 1300),   // WXGA+, 1296k pixels
        (1600, 900, 1500),   // HD+, 1440k pixels
        (1920, 1080, 2073),  // 1080p, 2073k pixels
        (2048, 1080, 2200),  // 2K DCI, 2211k pixels
        (2560, 1440, 3000),  // 2K QHD, 3686k pixels
        (3440, 1440, 4000),  // UWQHD, 4953k pixels
        (3840, 2160, 5000),  // 4K UHD, 8294k pixels
        (7680, 4320, 12000), // 8K UHD, 33177k pixels
    ];
    let pixels = width * height;

    let (preset_pixels, preset_bitrate) = RESOLUTION_PRESETS
        .iter()
        .map(|(w, h, bitrate)| (w * h, bitrate))
        .min_by_key(|(preset_pixels, _)| {
            if *preset_pixels >= pixels {
                preset_pixels - pixels
            } else {
                pixels - preset_pixels
            }
        })
        .unwrap_or(((1920 * 1080) as u32, &2073)); // default 1080p

    (*preset_bitrate as f32 * (pixels as f32 / preset_pixels as f32)).round() as u32
}

pub fn calc_bitrate(width: usize, height: usize, ratio: f32, android: bool) -> u32 {
    let base = base_bitrate(width as _, height as _) as f32 * ratio;
    let threshold = 2000.0;
    let decay_rate = 0.001; // 1000 * 0.001 = 1
    let factor: f32 = if android {
        // https://stackoverflow.com/questions/26110337/what-are-valid-bit-rates-to-set-for-mediacodec?rq=3
        if base > threshold {
            1.0 + 4.0 / (1.0 + (base - threshold) * decay_rate)
        } else {
            5.0
        }
    } else {
        if base > threshold {
            1.0 + 1.0 / (1.0 + (base - threshold) * decay_rate)
        } else {
            2.0
        }
    };
    (base * factor) as u32
}
