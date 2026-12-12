/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::expressions::Format;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Selection {
    account: u64,
    channel: u64,
    guild: Option<u64>,
    message: u64,
}

impl Selection {
    pub(crate) fn new(
        account: Option<u64>,
        channel: Option<u64>,
        guild: Option<u64>,
        message_channel: Option<u64>,
        message_guild: Option<u64>,
        message: Option<u64>,
    ) -> Option<Self> {
        let account = account.filter(|id| *id != 0)?;
        let channel = channel.filter(|id| *id != 0)?;
        let message = message.filter(|id| *id != 0)?;
        if message_channel != Some(channel) || guild == Some(0) || message_guild == Some(0)
            || guild.zip(message_guild).is_some_and(|(active, selected)| active != selected)
        {
            return None;
        }
        Some(Self { account, channel, guild: message_guild.or(guild), message })
    }
}

pub(crate) struct Preview {
    pub(crate) selected: Selection,
    pub(crate) output: Option<String>,
}

#[derive(Default)]
pub(crate) struct Menu {
    selected: Option<Selection>,
    custom: Option<String>,
    unicode: Option<String>,
}

impl Menu {
    fn output(&mut self, format: Format) -> &mut Option<String> {
        match format {
            Format::Custom => &mut self.custom,
            Format::Unicode => &mut self.unicode,
        }
    }

    pub(crate) fn show(&mut self, format: Format, preview: Option<Preview>) -> bool {
        let selected = preview.as_ref().map(|preview| preview.selected);
        if selected != self.selected {
            self.clear();
            self.selected = selected;
        }
        let output = self.output(format);
        *output = preview.and_then(|preview| preview.output);
        output.is_some()
    }

    pub(crate) fn take(&mut self, format: Format, observed: Option<Preview>) -> Option<(Selection, String)> {
        let selected = self.selected;
        let expected = self.output(format).take();
        self.clear();
        let Preview { selected: observed, output } = observed?;
        let output = output?;
        (selected == Some(observed) && expected.as_ref() == Some(&output)).then_some((observed, output))
    }

    pub(crate) fn clear(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::{Format, Menu, Preview, Selection};

    fn selected(account: u64, message: u64) -> Selection {
        Selection::new(Some(account), Some(2), Some(3), Some(2), Some(3), Some(message)).unwrap()
    }

    fn preview(selected: Selection, output: &str) -> Option<Preview> {
        Some(Preview { selected, output: Some(output.to_owned()) })
    }

    #[test]
    fn rejects_missing_or_conflicting_foreground_data() {
        for (account, channel, guild, message_channel, message_guild, message) in [
            (None, Some(2), Some(3), Some(2), Some(3), Some(4)),
            (Some(0), Some(2), Some(3), Some(2), Some(3), Some(4)),
            (Some(1), None, Some(3), Some(2), Some(3), Some(4)),
            (Some(1), Some(2), Some(3), Some(5), Some(3), Some(4)),
            (Some(1), Some(2), Some(3), Some(2), Some(6), Some(4)),
            (Some(1), Some(2), Some(0), Some(2), None, Some(4)),
            (Some(1), Some(2), None, Some(2), Some(0), Some(4)),
            (Some(1), Some(2), Some(3), Some(2), Some(3), Some(0)),
        ] {
            assert!(Selection::new(account, channel, guild, message_channel, message_guild, message).is_none());
        }
        assert!(Selection::new(Some(1), Some(2), None, Some(2), None, Some(4)).is_some());
        assert!(Selection::new(Some(1), Some(2), Some(3), Some(2), None, Some(4)).is_some());
    }

    #[test]
    fn a_matching_server_message_supplies_the_guild_when_desktop_omits_it() {
        let native = Selection::new(Some(1), Some(2), None, Some(2), Some(3), Some(4)).unwrap();
        assert!(native == selected(1, 4));
        let mut menu = Menu::default();
        assert!(menu.show(Format::Unicode, preview(native, "✨")));
        assert_eq!(menu.take(Format::Unicode, preview(selected(1, 4), "✨")).map(|(_, output)| output), Some("✨".to_owned()));
    }

    #[test]
    fn only_a_current_matching_rendered_action_can_copy_once() {
        let mut menu = Menu::default();
        let one = selected(1, 4);
        let other_message = selected(1, 7);
        let other_account = selected(6, 4);
        let glyph = "✨";
        assert!(!menu.show(Format::Custom, Some(Preview { selected: one, output: None })));
        assert!(menu.show(Format::Unicode, preview(one, glyph)));
        assert!(menu.take(Format::Custom, preview(one, glyph)).is_none());
        for changed in [preview(other_message, glyph), preview(other_account, glyph), preview(one, "😀"), None] {
            menu.show(Format::Unicode, preview(one, glyph));
            assert!(menu.take(Format::Unicode, changed).is_none());
        }
        menu.show(Format::Unicode, preview(one, glyph));
        menu.clear();
        assert!(menu.take(Format::Unicode, preview(one, glyph)).is_none());
        menu.show(Format::Custom, preview(one, "<:code:18446744073709551615>"));
        menu.show(Format::Unicode, preview(one, glyph));
        assert_eq!(menu.take(Format::Unicode, preview(one, glyph)).map(|(_, output)| output), Some(glyph.to_owned()));
        assert!(menu.take(Format::Unicode, preview(one, glyph)).is_none());
        assert!(menu.take(Format::Custom, preview(one, "<:code:18446744073709551615>")).is_none());
    }
}
