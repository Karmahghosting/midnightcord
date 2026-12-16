/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::timestamp::{CivilTime, current_civil_time, resolve_local};
use serde::{Deserialize, Serialize};

pub(crate) const HOUR: u64 = 3_600_000;
pub(crate) const POLL_INTERVAL: u64 = 15_000;
pub(crate) const MAX_BACKUP_BYTES: usize = 512 * 1024;
const MAX_DELAY: u64 = 366 * 24 * HOUR;
const MAX_TIMESTAMP: u64 = 8_640_000_000_000_000;
const MAX_REMINDERS: usize = 200;
const MAX_SNAPSHOT_BYTES: usize = 128 * 1024;
const DAY_SECONDS: i64 = 86_400;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum MessageMenuItem {
    InAnHour,
    Tomorrow,
    CustomDate,
    Manage,
}

impl MessageMenuItem {
    pub(crate) const OPTIONS: [(Self, &'static str); 4] = [
        (Self::InAnHour, "Dans 1 h"),
        (Self::Tomorrow, "Demain à 9 h"),
        (Self::CustomDate, "Choisir une date…"),
        (Self::Manage, "Mes rappels"),
    ];

    pub(crate) fn at(index: Option<u32>) -> Option<Self> {
        let (item, _) = Self::OPTIONS.get(index? as usize)?;
        Some(*item)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    channel_id: String,
    message_id: String,
    guild_id: Option<String>,
}

fn snowflake(value: &str) -> bool {
    value.parse::<u64>().is_ok_and(|id| id > 0 && id.to_string() == value)
}

impl Source {
    pub(crate) fn new(channel: u64, message: u64, guild: Option<u64>) -> Option<Self> {
        if channel == 0 || message == 0 || guild == Some(0) { return None; }
        Some(Self { channel_id: channel.to_string(), message_id: message.to_string(), guild_id: guild.map(|id| id.to_string()) })
    }

    fn valid(&self) -> bool {
        snowflake(&self.channel_id) && snowflake(&self.message_id) && self.guild_id.as_deref().is_none_or(snowflake)
    }

    pub(crate) fn message_id(&self) -> &str { &self.message_id }

    pub(crate) fn link(&self) -> String {
        format!("https://discord.com/channels/{}/{}/{}", self.guild_id.as_deref().unwrap_or("@me"), self.channel_id, self.message_id)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reminder {
    pub(crate) id: String,
    #[serde(flatten)]
    pub(crate) source: Source,
    // Keep the existing reminder envelope compatible without persisting message content.
    #[serde(skip_deserializing)]
    preview: String,
    #[serde(skip_deserializing)]
    author: String,
    pub(crate) created_at: u64,
    pub(crate) due_at: u64,
    pub(crate) notified_at: Option<u64>,
}

fn timestamp(value: u64) -> bool { (1..=MAX_TIMESTAMP).contains(&value) }

impl Reminder {
    fn valid(&self) -> bool {
        self.source.valid() && (1..=80).contains(&self.id.len())
            && self.id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            && timestamp(self.created_at) && timestamp(self.due_at) && self.notified_at.is_none_or(timestamp)
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct Reminders {
    entries: Vec<Reminder>,
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum Error { Storage, Date, Limit, Missing, Backup }

#[derive(Deserialize, Serialize)]
struct Envelope {
    version: u8,
    reminders: Vec<Reminder>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Backup {
    data_store: [(String, Envelope); 1],
}

pub(crate) struct ImportPlan {
    pub(crate) records: Reminders,
    pub(crate) added: usize,
    pub(crate) skipped: usize,
}

pub(crate) fn storage_key(account: u64) -> String { format!("MessageReminders:v1:{account}") }

pub(crate) fn selected_guild(displayed: Option<u64>, message: Option<u64>) -> Option<Option<u64>> {
    if displayed == Some(0) || message == Some(0) || displayed.zip(message).is_some_and(|(active, selected)| active != selected) {
        return None;
    }
    Some(message.or(displayed))
}

pub(crate) fn still_selected_guild(displayed: Option<u64>, expected: Option<u64>) -> bool {
    displayed.is_none_or(|guild| Some(guild) == expected)
}

impl Reminders {
    pub(crate) fn read(raw: Option<&str>) -> Result<Self, Error> {
        let Some(raw) = raw else { return Ok(Self::default()); };
        if raw.len() > MAX_SNAPSHOT_BYTES { return Err(Error::Storage); }
        let envelope: Envelope = serde_json::from_str(raw).map_err(|_| Error::Storage)?;
        Self::from_envelope(envelope)
    }

    fn from_envelope(mut envelope: Envelope) -> Result<Self, Error> {
        if envelope.version != 1 || envelope.reminders.len() > MAX_REMINDERS { return Err(Error::Storage); }
        let mut ids = std::collections::HashSet::new();
        let mut messages = std::collections::HashSet::new();
        for reminder in &envelope.reminders {
            if !reminder.valid() || !ids.insert(reminder.id.clone()) || !messages.insert(reminder.source.message_id.clone()) {
                return Err(Error::Storage);
            }
        }
        envelope.reminders.sort_by_key(|row| row.due_at);
        Ok(Self { entries: envelope.reminders })
    }

    pub(crate) fn encode(&self) -> Result<String, Error> {
        serde_json::to_string(&Envelope { version: 1, reminders: self.entries.clone() }).map_err(|_| Error::Storage)
    }

    pub(crate) fn encode_backup(&self, account: u64) -> Result<String, Error> {
        let items = Envelope { version: 1, reminders: self.entries.clone() };
        serde_json::to_string(&Backup { data_store: [(storage_key(account), items)] }).map_err(|_| Error::Storage)
    }

    pub(crate) fn read_backup(raw: &str, account: u64, now: u64) -> Result<Self, Error> {
        if account == 0 || !timestamp(now) || raw.len() > MAX_BACKUP_BYTES { return Err(Error::Backup); }
        let value: serde_json::Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| Error::Backup)?;
        let data = value.get("dataStore").and_then(serde_json::Value::as_array).ok_or(Error::Backup)?;
        let key = storage_key(account);
        let mut matches = data.iter().filter_map(serde_json::Value::as_array)
            .filter(|entry| entry.first().and_then(serde_json::Value::as_str) == Some(key.as_str()));
        let row = matches.next().filter(|row| row.len() == 2).ok_or(Error::Backup)?;
        if matches.next().is_some() { return Err(Error::Backup); }
        let envelope = Envelope::deserialize(&row[1]).map_err(|_| Error::Backup)?;
        let records = Self::from_envelope(envelope).map_err(|_| Error::Backup)?;
        if records.entries.iter().any(|entry| {
            entry.due_at > now.saturating_add(MAX_DELAY)
                || entry.source.channel_id.len() < 17 || entry.source.message_id.len() < 17
                || entry.source.guild_id.as_ref().is_some_and(|id| id.len() < 17)
        }) {
            return Err(Error::Backup);
        }
        Ok(records)
    }

    pub(crate) fn plan_import(&self, incoming: &Self, now: u64) -> Result<ImportPlan, Error> {
        if !timestamp(now) { return Err(Error::Date); }
        let existing_messages: std::collections::HashSet<&str> =
            self.entries.iter().map(|record| record.source.message_id.as_str()).collect();
        let incoming_new: Vec<&Reminder> = incoming.entries.iter()
            .filter(|record| !existing_messages.contains(record.source.message_id.as_str())).collect();
        let added = incoming_new.len();
        if self.entries.len() + added > MAX_REMINDERS { return Err(Error::Limit); }
        let mut records = self.clone();
        for record in incoming_new {
            let mut item = record.clone();
            item.id = records.free_id(item.id);
            if item.due_at <= now && item.notified_at.is_none() { item.notified_at = Some(now); }
            records.entries.push(item);
        }
        records.sort();
        Ok(ImportPlan { records, added, skipped: incoming.entries.len() - added })
    }

    pub(crate) fn list(&self) -> &[Reminder] { &self.entries }

    fn sort(&mut self) { self.entries.sort_by_key(|row| row.due_at); }

    fn free_id(&self, preferred: String) -> String {
        if self.entries.iter().all(|record| record.id != preferred) { return preferred; }
        (0..=self.entries.len()).map(|index| format!("wasm-import-{index}"))
            .find(|id| self.entries.iter().all(|record| record.id != *id))
            .expect("one more candidate ID than reminder records")
    }

    pub(crate) fn add(&mut self, source: Source, now: u64, due: u64) -> Result<(), Error> {
        check_due(now, due)?;
        if let Some(record) = self.entries.iter_mut().find(|row| row.source == source) {
            record.due_at = due;
            record.notified_at = None;
        } else {
            if self.entries.len() >= MAX_REMINDERS { return Err(Error::Limit); }
            if self.entries.iter().any(|row| row.source.message_id == source.message_id) { return Err(Error::Storage); }
            let id = self.free_id(format!("wasm-{}", source.message_id));
            self.entries.push(Reminder {
                id, source, preview: String::new(), author: String::new(), created_at: now, due_at: due, notified_at: None,
            });
        }
        self.sort();
        Ok(())
    }

    pub(crate) fn snooze(&mut self, id: &str, now: u64, due: u64) -> Result<(), Error> {
        check_due(now, due)?;
        let reminder = self.entries.iter_mut().find(|row| row.id == id).ok_or(Error::Missing)?;
        reminder.due_at = due;
        reminder.notified_at = None;
        self.sort();
        Ok(())
    }

    pub(crate) fn remove(&mut self, id: &str) -> Result<(), Error> {
        let index = self.entries.iter().position(|row| row.id == id).ok_or(Error::Missing)?;
        self.entries.remove(index);
        Ok(())
    }

    pub(crate) fn mark_due(&mut self, now: u64) -> usize {
        if !timestamp(now) { return 0; }
        self.entries.iter_mut().filter_map(|row| {
            if row.due_at > now || row.notified_at.is_some() { return None; }
            row.notified_at = Some(now);
            Some(())
        }).count()
    }

    pub(crate) fn next_poll(&self, now: u64) -> Option<u32> {
        self.entries.iter().find(|row| row.notified_at.is_none())
            .map(|row| row.due_at.saturating_sub(now).clamp(1_000, POLL_INTERVAL) as u32)
    }
}

pub(crate) fn check_due(now: u64, due: u64) -> Result<(), Error> {
    if timestamp(now) && timestamp(due) && due > now && due - now <= MAX_DELAY { Ok(()) } else { Err(Error::Date) }
}

pub(crate) fn date_text(epoch: u64, offset: impl Fn(u64) -> Option<i32>) -> Option<String> {
    Some(current_civil_time(epoch, offset(epoch)?)?.to_string())
}

pub(crate) fn custom_date(text: &str, now: u64, offset: impl Fn(u64) -> Option<i32>) -> Result<u64, Error> {
    let civil = CivilTime::parse(text.trim()).ok_or(Error::Date)?;
    let epoch = resolve_local(civil, offset).ok().and_then(|date| u64::try_from(date.seconds).ok()).ok_or(Error::Date)? * 1000;
    check_due(now, epoch)?;
    Ok(epoch)
}

pub(crate) fn tomorrow(now: u64, offset: impl Fn(u64) -> Option<i32>) -> Result<u64, Error> {
    let local_now = i64::try_from(now / 1000).map_err(|_| Error::Date)? + i64::from(offset(now).ok_or(Error::Date)?);
    let next_morning = (local_now.div_euclid(DAY_SECONDS) + 1) * DAY_SECONDS + 9 * 3600;
    let civil = CivilTime::from_local_epoch(next_morning).ok_or(Error::Date)?;
    let epoch = resolve_local(civil, offset).ok().and_then(|date| u64::try_from(date.seconds).ok()).ok_or(Error::Date)? * 1000;
    check_due(now, epoch)?;
    Ok(epoch)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(_: u64) -> Option<i32> { Some(0) }

    const NOW: u64 = 1_767_225_600_000;

    #[test]
    fn message_menu_adds_the_manager_after_the_existing_reminder_presets() {
        use MessageMenuItem::{CustomDate, InAnHour, Manage, Tomorrow};

        assert_eq!(MessageMenuItem::OPTIONS[3], (Manage, "Mes rappels"));
        assert_eq!((0..4).map(|index| MessageMenuItem::at(Some(index))).collect::<Vec<_>>(),
            [Some(InAnHour), Some(Tomorrow), Some(CustomDate), Some(Manage)]);
        assert_eq!(MessageMenuItem::at(Some(4)), None);
        assert_eq!(MessageMenuItem::at(None), None);
    }

    #[test]
    fn the_prefilled_custom_date_can_be_confirmed_without_editing() {
        let offset = |_| Some(-1_800);
        let form_value = date_text(NOW + HOUR, offset).unwrap();
        assert_eq!(form_value, "2026-01-01 00:30");
        assert_eq!(custom_date(&form_value, NOW, offset), Ok(NOW + HOUR));
        assert_eq!(date_text(NOW + HOUR, |_| None), None);
    }

    #[test]
    fn stores_and_reloads_one_reminder_per_visible_message_with_string_ids() {
        let message = Source::new(1_200_000_000_000_000_000, 1_200_000_000_000_000_001, None).unwrap();
        let mut records = Reminders::default();
        records.add(message.clone(), NOW, NOW + HOUR).unwrap();
        let same_record = records.list()[0].id.clone();
        records.add(message, NOW + 100, NOW + 2 * HOUR).unwrap();
        let json = records.encode().unwrap();
        assert!(json.contains(r#""messageId":"1200000000000000001""#));
        let loaded = Reminders::read(Some(&json)).unwrap();
        assert_eq!(loaded.list().len(), 1);
        assert_eq!(loaded.list()[0].source.message_id(), "1200000000000000001");
        assert_eq!(loaded.list()[0].id, same_record);
        assert_eq!(loaded.list()[0].created_at, NOW);
        assert_eq!(loaded.list()[0].due_at, NOW + 2 * HOUR);
        assert_eq!(loaded.list()[0].source.link(), "https://discord.com/channels/@me/1200000000000000000/1200000000000000001");
        assert_ne!(storage_key(1), storage_key(2));
    }

    #[test]
    fn resolves_stock_desktop_guilds_from_the_native_message_without_accepting_conflicts() {
        assert_eq!(selected_guild(None, Some(4)), Some(Some(4)));
        assert_eq!(selected_guild(Some(4), None), Some(Some(4)));
        assert_eq!(selected_guild(None, None), Some(None));
        assert_eq!(selected_guild(Some(4), Some(5)), None);
        assert_eq!(selected_guild(None, Some(0)), None);
        assert!(still_selected_guild(None, Some(4)));
        assert!(still_selected_guild(Some(4), Some(4)));
        assert!(!still_selected_guild(Some(5), Some(4)));
        assert!(!still_selected_guild(Some(4), None));
    }

    #[test]
    fn due_alert_survives_reload_without_repeating_and_can_be_snoozed_or_deleted() {
        let mut records = Reminders::default();
        let due = NOW + HOUR;
        records.add(Source::new(1, 2, Some(3)).unwrap(), NOW, due).unwrap();
        let id = records.list()[0].id.clone();
        assert_eq!(records.next_poll(NOW), Some(POLL_INTERVAL as u32));
        assert_eq!(records.mark_due(due - 1), 0);
        assert_eq!(records.mark_due(due), 1);
        let mut restored = Reminders::read(Some(&records.encode().unwrap())).unwrap();
        assert_eq!(restored.mark_due(due), 0);
        assert_eq!(restored.next_poll(due), None);
        restored.snooze(&id, due, due + HOUR).unwrap();
        assert_eq!(restored.mark_due(due + HOUR), 1);
        restored.remove(&id).unwrap();
        assert_eq!(restored.snooze(&id, due, due + HOUR), Err(Error::Missing));
        assert!(restored.list().is_empty());
    }

    #[test]
    fn keeps_an_unsupported_or_corrupt_snapshot_from_being_overwritten() {
        for raw in [
            "null",
            r#"{"version":2,"reminders":[]}"#,
            r#"{"version":1,"reminders":[{"id":"test","channelId":"001","messageId":"9","dueAt":1,"createdAt":1}]}"#,
        ] {
            assert!(matches!(Reminders::read(Some(raw)), Err(Error::Storage)));
        }
        assert!(matches!(Reminders::read(Some(&" ".repeat(MAX_SNAPSHOT_BYTES + 1))), Err(Error::Storage)));
        let older = r#"{"version":1,"reminders":[{"id":"sunbird-123","channelId":"1","messageId":"2","guildId":"3","author":"Private name","preview":"Private message","dueAt":3,"createdAt":1,"notifiedAt":null}]}"#;
        let rebuilt = Reminders::read(Some(older)).unwrap().encode().unwrap();
        assert!(!rebuilt.contains("Private"));
        assert!(rebuilt.contains("sunbird-123"));
    }

    #[test]
    fn enforces_the_classic_limit_and_rejects_out_of_range_dates() {
        let mut records = Reminders::default();
        for message in 1..=MAX_REMINDERS as u64 {
            records.add(Source::new(1, message, Some(3)).unwrap(), NOW, NOW + HOUR).unwrap();
        }
        assert_eq!(records.add(Source::new(1, 201, Some(3)).unwrap(), NOW, NOW + HOUR), Err(Error::Limit));
        assert!(records.add(Source::new(1, 200, Some(3)).unwrap(), NOW, NOW + HOUR).is_ok());
        assert_eq!(check_due(NOW, NOW), Err(Error::Date));
        assert_eq!(check_due(NOW, NOW + MAX_DELAY), Ok(()));
        assert_eq!(check_due(NOW, NOW + MAX_DELAY + 1), Err(Error::Date));
    }

    #[test]
    fn formats_and_resolves_custom_dates_and_tomorrow_in_local_time() {
        assert_eq!(custom_date("2026-01-01 09:00", NOW, utc), Ok(NOW + 9 * HOUR));
        assert_eq!(custom_date("2026-02-29 09:00", NOW, utc), Err(Error::Date));
        assert_eq!(date_text(NOW + 9 * HOUR, utc).as_deref(), Some("2026-01-01 09:00"));
        assert_eq!(tomorrow(NOW, utc), Ok(NOW + 33 * HOUR));
        let start = custom_date("2026-03-29 01:00", NOW, utc).unwrap();
        let europe = |instant| Some(if instant < start { 3_600 } else { 7_200 });
        let evening_before = custom_date("2026-03-28 22:00", NOW, europe).unwrap();
        assert_eq!(custom_date("2026-03-29 02:30", evening_before, europe), Err(Error::Date));
        assert_eq!(tomorrow(evening_before, europe), custom_date("2026-03-29 09:00", evening_before, europe));
        assert_eq!(date_text(tomorrow(evening_before, europe).unwrap(), europe).as_deref(), Some("2026-03-29 09:00"));
    }

    #[test]
    fn reads_classic_backups_for_the_exact_account_and_exports_only_reminder_coordinates() {
        let account = 1_200_000_000_000_000_000;
        let key = storage_key(account);
        let raw = serde_json::json!({
            "settings": { "plugins": { "other": "Unrelated" } },
            "dataStore": [
                ["OtherPlugin", "private data"],
                [key, { "version": 1, "reminders": [{
                    "id": "classic-one", "channelId": "1200000000000000001", "messageId": "1200000000000000002",
                    "guildId": null, "preview": "Sensitive message", "author": "Local name",
                    "createdAt": NOW - HOUR, "dueAt": NOW + HOUR, "notifiedAt": null
                }] }],
            ]
        });
        let records = Reminders::read_backup(&raw.to_string(), account, NOW).unwrap();
        let output = records.encode_backup(account).unwrap();
        assert_eq!(Reminders::read_backup(&output, account, NOW), Ok(records));
        assert!(!output.contains("Sensitive"));
        assert!(!output.contains("Local name"));
        assert!(!output.contains("OtherPlugin"));
        assert!(!output.contains("settings"));
        assert_eq!(Reminders::read_backup(&output, account + 1, NOW), Err(Error::Backup));

        let mut duplicate = raw.clone();
        duplicate["dataStore"].as_array_mut().unwrap().push(raw["dataStore"][1].clone());
        assert_eq!(Reminders::read_backup(&duplicate.to_string(), account, NOW), Err(Error::Backup));
        let mut invalid_id = raw.clone();
        invalid_id["dataStore"][1][1]["reminders"][0]["messageId"] = "900".into();
        assert_eq!(Reminders::read_backup(&invalid_id.to_string(), account, NOW), Err(Error::Backup));
        assert_eq!(Reminders::read_backup(&" ".repeat(MAX_BACKUP_BYTES + 1), account, NOW), Err(Error::Backup));
    }

    #[test]
    fn plans_a_nondestructive_merge_and_marks_only_imported_past_due_reminders() {
        let channel = 1_200_000_000_000_000_001;
        let message = 1_200_000_000_000_000_002;
        let mut local = Reminders::default();
        local.add(Source::new(channel, message, None).unwrap(), NOW - HOUR, NOW + HOUR).unwrap();
        let mut incoming = Reminders::default();
        incoming.add(Source::new(channel, message, None).unwrap(), NOW - HOUR, NOW + 2 * HOUR).unwrap();
        incoming.add(Source::new(channel, message + 1, None).unwrap(), NOW - 2 * HOUR, NOW - HOUR).unwrap();
        incoming.add(Source::new(channel, message + 2, None).unwrap(), NOW - HOUR, NOW + 2 * HOUR).unwrap();
        incoming.entries[0].id = local.entries[0].id.clone();
        let plan = local.plan_import(&incoming, NOW).unwrap();
        assert_eq!((plan.added, plan.skipped), (2, 1));
        assert_eq!(plan.records.list()[0].notified_at, Some(NOW));
        assert_ne!(plan.records.list()[0].id, local.entries[0].id);
        assert_eq!(plan.records.list()[1], local.entries[0]);
        assert_eq!(plan.records.list()[2].notified_at, None);
        assert_eq!(local.list().len(), 1);
        let mut merged = plan.records;
        assert_eq!(merged.mark_due(NOW), 0);
        assert_eq!(merged.mark_due(NOW + HOUR), 1);
        assert_eq!(merged.plan_import(&incoming, NOW).unwrap().added, 0);

        for id in (message + 3)..(message + MAX_REMINDERS as u64) {
            local.add(Source::new(channel, id, None).unwrap(), NOW, NOW + HOUR).unwrap();
        }
        local.add(Source::new(channel, message + MAX_REMINDERS as u64, None).unwrap(), NOW, NOW + HOUR).unwrap();
        assert!(matches!(local.plan_import(&incoming, NOW), Err(Error::Limit)));
    }
}
