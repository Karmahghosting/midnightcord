/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, btree_map::Entry};

use crate::timer::{CallScope, VoiceUpdate};

const MAX_PARTICIPANTS: usize = 64;
const MAX_NAME_CHARS: usize = 40;

struct Participant {
    session: u64,
    observed_at: u64,
    name: Option<String>,
}

#[derive(Default)]
pub(crate) struct Participants {
    scope: Option<CallScope>,
    seen: BTreeMap<u64, Participant>,
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Row {
    pub(crate) name: String,
    pub(crate) elapsed_ms: u64,
}

pub(crate) fn participant_name(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() || value.len() > 400
        || value.chars().any(|c| c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}'
            | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{206f}'))
    {
        return None;
    }
    let mut chars = value.chars();
    let mut name: String = chars.by_ref().take(MAX_NAME_CHARS).collect();
    if chars.next().is_some() {
        name.push('…');
    }
    Some(name)
}

impl Participants {
    pub(crate) fn follow(&mut self, scope: Option<CallScope>) {
        let scope = scope.filter(|scope| scope.location.guild.is_some());
        if self.scope != scope {
            self.scope = scope;
            self.seen.clear();
        }
    }

    pub(crate) fn observe(
        &mut self, scope: CallScope, user: u64, session: u64, update: VoiceUpdate, name: Option<String>, now: u64,
    ) {
        if self.scope != Some(scope) || user == 0 || user == scope.account || now < scope.started {
            return;
        }

        match update {
            VoiceUpdate::Joined(location) if location == scope.location => {
                let can_add = self.seen.len() < MAX_PARTICIPANTS;
                match self.seen.entry(user) {
                    Entry::Occupied(mut occupant) => {
                        let participant = occupant.get_mut();
                        if session != participant.session {
                            *participant = Participant { session, observed_at: now, name };
                        } else if name.is_some() {
                            participant.name = name;
                        }
                    }
                    Entry::Vacant(slot) if can_add => {
                        slot.insert(Participant { session, observed_at: now, name });
                    }
                    Entry::Vacant(_) => {}
                }
            }
            VoiceUpdate::Joined(location) if location.guild == scope.location.guild => {
                self.remove_session(user, session);
            }
            VoiceUpdate::Left { guild } if guild == scope.location.guild => {
                self.remove_session(user, session);
            }
            _ => {}
        }
    }

    fn remove_session(&mut self, user: u64, session: u64) {
        if self.seen.get(&user).is_some_and(|participant| participant.session == session) {
            self.seen.remove(&user);
        }
    }

    pub(crate) fn rows(&self, scope: CallScope, now: u64, track_self: bool) -> Option<Vec<Row>> {
        if self.scope != Some(scope) || now < scope.started {
            return None;
        }
        let mut rows = Vec::new();
        if track_self {
            rows.push(Row { name: "Toi".to_owned(), elapsed_ms: now - scope.started });
        }
        let mut observed: Vec<_> = self.seen.iter().collect();
        observed.sort_by_key(|(id, participant)| (participant.observed_at, *id));
        rows.extend(observed.into_iter().filter_map(|(id, participant)| Some(Row {
            name: participant.name.clone().unwrap_or_else(|| format!("Membre {:04}", id % 10_000)),
            elapsed_ms: now.checked_sub(participant.observed_at)?,
        })));
        Some(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timer::{CallTimer, Location};

    const ROOM: Location = Location { channel: 4, guild: Some(9) };
    const OTHER_ROOM: Location = Location { channel: 5, ..ROOM };
    const OTHER_GUILD: Location = Location { channel: 6, guild: Some(10) };

    fn call() -> CallTimer {
        let mut timer = CallTimer::default();
        timer.set_account(Some(1));
        timer.set_enabled(true);
        timer.ready(1, 21);
        timer.observe(1, 21, VoiceUpdate::Joined(ROOM), 100);
        timer
    }

    #[test]
    fn keeps_only_observed_participants_and_tracks_the_current_session() {
        let scope = call().scope().unwrap();
        let mut members = Participants::default();
        members.follow(Some(scope));
        members.observe(scope, 2, 22, VoiceUpdate::Joined(OTHER_ROOM), None, 110);
        members.observe(scope, 3, 32, VoiceUpdate::Joined(OTHER_GUILD), None, 110);
        members.observe(scope, 1, 21, VoiceUpdate::Joined(ROOM), None, 120);
        members.observe(scope, 2, 22, VoiceUpdate::Joined(ROOM), participant_name("Alyse"), 150);
        members.observe(scope, 2, 22, VoiceUpdate::Joined(ROOM), None, 200);
        assert_eq!(members.rows(scope, 250, false).unwrap(), [Row { name: "Alyse".to_owned(), elapsed_ms: 100 }]);
        assert_eq!(members.rows(scope, 250, true).unwrap()[0], Row { name: "Toi".to_owned(), elapsed_ms: 150 });

        members.observe(scope, 2, 23, VoiceUpdate::Joined(ROOM), participant_name("Alyse"), 270);
        members.observe(scope, 2, 22, VoiceUpdate::Left { guild: ROOM.guild }, None, 280);
        members.observe(scope, 2, 23, VoiceUpdate::Joined(OTHER_GUILD), None, 285);
        assert_eq!(members.rows(scope, 300, false).unwrap()[0].elapsed_ms, 30);
        members.observe(scope, 2, 23, VoiceUpdate::Joined(OTHER_ROOM), None, 305);
        assert!(members.rows(scope, 310, false).unwrap().is_empty());
    }

    #[test]
    fn scopes_are_revoked_through_a_leave_rejoin_account_change_or_dm() {
        let mut call = call();
        let initial = call.scope().unwrap();
        let mut members = Participants::default();
        members.follow(Some(initial));
        members.observe(initial, 2, 22, VoiceUpdate::Joined(ROOM), None, 100);
        call.observe(1, 21, VoiceUpdate::Left { guild: ROOM.guild }, 100);
        call.observe(1, 21, VoiceUpdate::Joined(ROOM), 100);
        let reopened = call.scope().unwrap();
        assert_eq!(initial.started, reopened.started);
        assert_ne!(initial, reopened);
        members.follow(Some(reopened));
        assert!(members.rows(initial, 120, true).is_none());
        assert!(members.rows(reopened, 120, false).unwrap().is_empty());
        call.observe(1, 21, VoiceUpdate::Joined(Location { guild: None, channel: 5 }), 121);
        let dm = call.scope().unwrap();
        members.follow(Some(dm));
        assert!(members.rows(dm, 130, true).is_none());
        call.set_account(Some(2));
        members.follow(call.scope());
        assert!(members.rows(reopened, 140, true).is_none());
    }

    #[test]
    fn bounds_participants_and_rejects_control_names() {
        let scope = call().scope().unwrap();
        let mut members = Participants::default();
        members.follow(Some(scope));
        for id in 2..300 {
            members.observe(scope, id, id, VoiceUpdate::Joined(ROOM), None, 200);
        }
        assert_eq!(members.rows(scope, 201, false).unwrap().len(), MAX_PARTICIPANTS);
        assert_eq!(participant_name(" Élodie "), Some("Élodie".to_owned()));
        assert_eq!(participant_name("Nom\u{202e}caché"), None);
        assert_eq!(participant_name("Nom\nstatus"), None);
        assert!(participant_name(&"a".repeat(41)).unwrap().ends_with('…'));
    }
}
