/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::journal::Room;

const TAG_STEP: u32 = 2;

pub(crate) struct RoomFeed<Lease, const FIRST_TAG: u32> {
    scope: Option<(u64, Room)>,
    subscription: Option<(u32, Lease)>,
    next_tag: Option<u32>,
}

impl<Lease, const FIRST_TAG: u32> Default for RoomFeed<Lease, FIRST_TAG> {
    fn default() -> Self {
        Self { scope: None, subscription: None, next_tag: Some(FIRST_TAG) }
    }
}

impl<Lease, const FIRST_TAG: u32> RoomFeed<Lease, FIRST_TAG> {
    pub(crate) fn update(
        &mut self,
        owner_room: Option<(u64, Room)>,
        enabled: bool,
        subscribe: impl FnOnce(u32, Room) -> Option<Lease>,
    ) {
        let scope = owner_room.filter(|&(account, room)| {
            enabled && account != 0 && room.channel != 0 && room.guild.is_some_and(|guild| guild != 0)
        });
        if self.scope == scope {
            return;
        }

        self.subscription = None;
        self.scope = scope;
        if let Some((_, room)) = scope
            && let Some(tag) = self.next_tag
        {
            self.next_tag = tag.checked_add(TAG_STEP);
            self.subscription = subscribe(tag, room).map(|lease| (tag, lease));
        }
    }

    pub(crate) fn owns(&self, tag: u32, owner: u64, room: Room) -> bool {
        self.scope == Some((owner, room))
            && self.subscription.as_ref().is_some_and(|(active, _)| *active == tag)
    }
}
