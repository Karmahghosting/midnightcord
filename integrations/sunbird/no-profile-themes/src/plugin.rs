/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::Body,
    host::current_user,
    json::Value,
};
use sunbird_sdk::Api;

const PROFILE: u32 = 1;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "enabled", title = "Masquer les thèmes des autres profils", default = true)]
    hide_themes: bool,
}

thread_local! {
    static RESPONSE: RefCell<Option<Interceptor>> = const { RefCell::new(None) };
}

fn switch(enabled: bool) {
    RESPONSE.with_borrow_mut(|current| {
        if enabled && current.is_none() {
            *current = Some(intercept_responses(PROFILE, &Route {
                method: Some(Method::Get),
                endpoint: Api::Profile.into(),
            }));
        } else if !enabled {
            *current = None;
        }
    });
}

fn numeric_id(value: &Value, key: &str) -> Option<u64> {
    let value = value.get(key)?.text()?;
    let id = value.parse::<u64>().ok()?;
    (id != 0 && value == id.to_string()).then_some(id)
}

fn filter_theme(profile: Option<Value>, expected: u64) {
    let Some(profile) = profile else { return };
    if profile.get("user_id").is_some() && numeric_id(&profile, "user_id") != Some(expected) { return; }
    profile.remove("theme_colors");
    profile.remove("profile_effect");
}

struct MidnightcordNoProfileThemes;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [discord_write],
    enabled: false,
    description: "Masque les couleurs et les effets des profils Discord consultés.",
    author: "Midnightcord, port de NoProfileThemes par TheKodeToad",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordNoProfileThemes {
    async fn init() -> Result<(), String> {
        switch(Options::load().hide_themes);
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        switch(options.hide_themes);
    }

    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if tag != PROFILE || request.method != Method::Get || status != 200 || !Options::load().hide_themes { return None; }
        let acting = current_user()?;
        let requested = request.user?;
        if requested == acting { return None; }
        let json = body.json()?;
        let returned = numeric_id(&json.get("user")?, "id")?;
        if !visible_profile(acting, requested, returned) || current_user() != Some(acting) { return None; }
        filter_theme(json.get("user_profile"), returned);
        filter_theme(json.get("guild_member_profile"), returned);
        None
    }
}
