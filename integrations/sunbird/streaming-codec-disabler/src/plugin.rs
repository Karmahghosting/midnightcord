/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use sunbird::plugin::{
    tweaks::{Held, take},
    ui::toast,
};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "disableAv1Codec", title = "Exclure AV1", default = false)]
    av1: bool,
    #[setting(key = "disableH265Codec", title = "Exclure H.265 (HEVC)", default = false)]
    h265: bool,
    #[setting(key = "disableH264Codec", title = "Exclure H.264 (AVC)", default = false)]
    h264: bool,
    #[setting(key = "disableVP8Codec", title = "Exclure VP8", default = false)]
    vp8: bool,
    #[setting(key = "disableVP9Codec", title = "Exclure VP9", default = false)]
    vp9: bool,
}

thread_local! {
    static HELD: RefCell<Option<Held>> = const { RefCell::new(None) };
}

fn refresh(options: Options) -> Result<(), String> {
    let disabled = [options.av1, options.h265, options.h264, options.vp8, options.vp9];
    HELD.with_borrow_mut(|held| refresh_hold(held, disabled, take))
        .map_err(|error| format!("Sunbird ne peut pas exclure des codecs vidéo sur ce client ({}).", error.name()))
}

struct MidnightcordStreamingCodecDisabler;

#[sunbird_sdk::plugin(
    platform: "desktop",
    settings: Options,
    grants: [],
    enabled: false,
    description: "Exclut des codecs d’émission à la prochaine négociation vidéo (caméra ou partage d’écran).",
    author: "Midnightcord, port de StreamingCodecDisabler par davidkra230",
    version: "0.1.0",
)]
impl Plugin for MidnightcordStreamingCodecDisabler {
    async fn init() -> Result<(), String> {
        refresh(Options::load())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(message) = refresh(options) {
            toast(&message);
        }
    }
}
