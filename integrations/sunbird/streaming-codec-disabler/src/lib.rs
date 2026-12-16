/* Midnightcord port of StreamingCodecDisabler by davidkra230. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#![cfg(any(test, target_arch = "wasm32"))]

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");

const VIDEO_CODECS: [&str; 5] = ["AV1", "H265", "H264", "VP8", "VP9"];

fn exclusion_name(disabled: [bool; VIDEO_CODECS.len()]) -> Option<String> {
    let codecs: Vec<_> = VIDEO_CODECS.into_iter().zip(disabled)
        .filter_map(|(codec, disabled)| disabled.then_some(codec))
        .collect();
    if codecs.is_empty() { return None; }
    Some(format!("stream-codecs:exclude:{}", codecs.join(",")))
}

fn refresh_hold<H, E>(held: &mut Option<H>, disabled: [bool; VIDEO_CODECS.len()],
    take: impl FnOnce(&str) -> Result<H, E>) -> Result<(), E>
{
    let next = exclusion_name(disabled).map(|name| take(&name)).transpose();
    match next {
        Ok(next) => { *held = next; Ok(()) },
        Err(error) => { *held = None; Err(error) },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_each_classic_switch_to_its_outgoing_video_codec() {
        let expected = ["AV1", "H265", "H264", "VP8", "VP9"];
        for (index, codec) in expected.iter().enumerate() {
            let mut selected = [false; 5];
            selected[index] = true;
            assert_eq!(exclusion_name(selected).unwrap(), format!("stream-codecs:exclude:{codec}"));
        }
        assert_eq!(exclusion_name([true, false, false, true, true]).as_deref(), Some("stream-codecs:exclude:AV1,VP8,VP9"));
        assert!(exclusion_name([false; 5]).is_none());
    }

    #[test]
    fn updates_the_held_policy_and_removes_it_when_cleared_or_unsupported() {
        let mut held = None;
        refresh_hold(&mut held, [true, false, false, false, false], |name| Ok::<_, ()>(name.to_owned())).unwrap();
        assert_eq!(held.as_deref(), Some("stream-codecs:exclude:AV1"));
        let unavailable = refresh_hold(&mut held, [false, true, false, false, false], |_| Err("unavailable"));
        assert_eq!(unavailable, Err("unavailable"));
        assert!(held.is_none());
        refresh_hold(&mut held, [true; 5], |name| Ok::<_, ()>(name.to_owned())).unwrap();
        refresh_hold::<_, ()>(&mut held, [false; 5], |_| panic!("empty policy must not call Sunbird")).unwrap();
        assert!(held.is_none());
    }
}
