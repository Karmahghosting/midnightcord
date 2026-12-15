/* SPDX-License-Identifier: GPL-3.0-or-later */

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_arch = "wasm32", derive(sunbird_sdk::Choice))]
pub enum Mode {
    #[cfg_attr(target_arch = "wasm32", choice(value = "friends", label = "Amis en ligne"))]
    Friends,
    #[cfg_attr(target_arch = "wasm32", choice(value = "servers", label = "Serveurs"))]
    Servers,
    #[cfg_attr(target_arch = "wasm32", choice(value = "both", label = "Amis en ligne et serveurs"))]
    Both,
}

impl Mode {
    pub fn friends(self) -> bool {
        self != Self::Servers
    }

    pub fn servers(self) -> bool {
        self != Self::Friends
    }

    pub fn label(self, online: Option<u32>, servers: Option<u32>, compact: bool) -> String {
        let friends = || format!("{} en ligne", notation(online));
        let guilds = || format!("{} {}", notation(servers), if servers == Some(1) { "serveur" } else { "serveurs" });
        match self {
            Self::Friends => friends(),
            Self::Servers => guilds(),
            Self::Both => friends() + if compact { " · " } else { "\n" } + &guilds(),
        }
    }
}

fn notation(count: Option<u32>) -> String {
    count.map_or_else(|| "?".to_owned(), |value| value.to_string())
}

#[derive(Default)]
pub struct PresenceScope {
    ready: Option<u64>,
    supplemental: bool,
}

impl PresenceScope {
    pub fn ready(&mut self, announced: Option<u64>) {
        self.ready = announced.filter(|&account| account != 0);
        self.supplemental = false;
    }

    pub fn switch(&mut self, account: u64) {
        if self.ready != Some(account) {
            self.ready(None);
        } else {
            self.supplemental = false;
        }
    }

    pub fn supplement(&mut self, foreground: Option<u64>) {
        self.supplemental = self.ready.is_some() && self.ready == foreground;
    }

    pub fn witnessed(&self, account: u64) -> bool {
        self.ready == Some(account) && self.supplemental
    }
}

#[cfg(test)]
mod tests {
    use super::{Mode, PresenceScope};

    #[test]
    fn modes_request_only_the_counts_they_render() {
        assert!(Mode::Friends.friends());
        assert!(!Mode::Friends.servers());
        assert!(!Mode::Servers.friends());
        assert!(Mode::Servers.servers());
        assert!(Mode::Both.friends() && Mode::Both.servers());
    }

    #[test]
    fn pending_counts_are_distinct_from_verified_zero() {
        assert_eq!(Mode::Friends.label(None, Some(99), false), "? en ligne");
        assert_eq!(Mode::Servers.label(Some(99), Some(0), false), "0 serveurs");
        assert_eq!(Mode::Both.label(Some(0), Some(1), false), "0 en ligne\n1 serveur");
        assert_eq!(Mode::Both.label(Some(0), Some(1), true), "0 en ligne · 1 serveur");
    }

    #[test]
    fn presence_needs_ready_and_supplemental_for_the_current_account() {
        let mut presence = PresenceScope::default();
        presence.supplement(Some(1));
        assert!(!presence.witnessed(1));
        presence.ready(Some(1));
        presence.supplement(Some(2));
        assert!(!presence.witnessed(1));
        presence.supplement(Some(1));
        assert!(presence.witnessed(1));
        presence.switch(2);
        presence.supplement(Some(1));
        assert!(!presence.witnessed(1));
        presence.ready(Some(2));
        presence.switch(2);
        presence.supplement(Some(2));
        assert!(presence.witnessed(2));
        presence.ready(Some(2));
        assert!(!presence.witnessed(2));
    }
}
