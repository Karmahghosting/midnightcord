/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use super::*;

struct ArchiveOperation(u32);

impl ArchiveOperation {
    fn start() -> Option<Self> {
        if ARCHIVE_REQUEST.get().is_some() || CONSENT.get().is_some() { return None; }
        let ticket = next_tag()?;
        ARCHIVE_REQUEST.set(Some(ticket));
        Some(Self(ticket))
    }

    fn current(&self, origin: Option<u32>, scope: Scope) -> bool {
        if ARCHIVE_REQUEST.get() != Some(self.0) || !scope.current() { return false; }
        let Some(tag) = origin else { return true; };
        let pin = PANEL.with_borrow(|slot| slot.as_ref().filter(|panel| panel.tag == tag).map(|panel| panel.history.pin()));
        let same = match pin {
            Some(HistoryPin::Active(token)) => current(Some(token)) == Some((token, scope)),
            Some(HistoryPin::Saved(saved)) => saved == scope,
            None => false,
        };
        same && ARCHIVE_REQUEST.get() == Some(self.0) && scope.current()
    }
}

impl Drop for ArchiveOperation {
    fn drop(&mut self) {
        if ARCHIVE_REQUEST.get() == Some(self.0) { ARCHIVE_REQUEST.set(None); }
    }
}

async fn selected_room() -> Option<Scope> {
    let (owner, place) = foreground()?;
    verify_room(owner, place.channel?, place.guild).await
}

async fn archive_is_verified(scope: Scope, authors: &BTreeSet<u64>) -> bool {
    if scope.guild.is_some() { return room_is_verified(scope).await; }
    let quoted = authors.iter().map(|author| format!("\"{author}\"")).collect::<Vec<_>>().join(",");
    let mut args = scope.args();
    args.push(format!("[{quoted}]"));
    sql(VERIFY_ARCHIVE_SCOPE.to_owned(), args).await.is_ok_and(|proof| {
        matches!(proof.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)]))
    })
}

fn authors(rows: &[Entry]) -> BTreeSet<u64> {
    rows.iter().map(|entry| entry.author).collect()
}

fn retention() -> u64 {
    match get(ARCHIVE_DURATION) {
        Value::Text(value) if value == "1" => archive::RETENTIONS_MS[0],
        Value::Text(value) if value == "6" => archive::RETENTIONS_MS[1],
        _ => archive::RETENTIONS_MS[2],
    }
}

pub(super) fn retention_setting() -> Spec {
    setting(ARCHIVE_DURATION, "Conserver les copies locales pendant", SettingKind::Select(Select {
        options: [("1", "1 heure"), ("6", "6 heures"), ("24", "24 heures")].into_iter()
            .map(|(value, label)| SettingChoice { value: value.to_owned(), label: label.to_owned() }).collect(),
        default: "24".to_owned(),
    }))
}

fn live_rows(token: u32) -> Option<Vec<Entry>> {
    SESSION.with_borrow(|slot| {
        let session = slot.as_ref().filter(|session| session.token == token)?;
        Some(session.journal.entries.iter().filter(|entry| entry.kind != Kind::Followed).cloned().collect())
    })
}

pub(super) async fn save_archive(origin: Option<u32>) {
    let Some((token, scope)) = current(None) else {
        return toast("Démarre le journal dans la conversation à sauvegarder.");
    };
    let Some(operation) = ArchiveOperation::start() else { return; };
    let Some(rows) = live_rows(token).filter(|rows| !rows.is_empty()) else {
        return toast("Aucune modification ou suppression à sauvegarder.");
    };
    let selected_authors = authors(&rows);
    if !archive_is_verified(scope, &selected_authors).await || !operation.current(origin, scope)
        || current(Some(token)) != Some((token, scope))
    {
        return;
    }
    let duration = retention();
    let key = archive::storage_key(scope.archive_key());
    let previous = storage::get(&key);
    let replace = if previous.is_some() { " La copie précédente sera remplacée." } else { "" };
    let notice = format!(
        "Enregistrer {} événements dans une copie locale en clair pendant {} h ?{}",
        rows.len(), duration / 3_600_000, replace
    );
    let answer = choose(Some("Enregistrer le journal".to_owned()), Some(notice),
        vec![choice("Enregistrer la copie"), choice("Annuler")]).await;
    if answer != Some(0) || !operation.current(origin, scope) { return; }
    if !archive_is_verified(scope, &selected_authors).await || !operation.current(origin, scope)
        || current(Some(token)) != Some((token, scope))
    {
        return;
    }
    if retention() != duration || live_rows(token).as_ref() != Some(&rows) || storage::get(&key) != previous {
        return toast("Le journal ou la copie a changé. Relance l’enregistrement.");
    }
    let at = now();
    let encoded = FILTER.with_borrow(|filter| archive::encode(scope.archive_key(), &rows, at, duration, filter.as_ref()?));
    let Some(encoded) = encoded else { return toast("Impossible de préparer cette copie du journal."); };
    if storage::get(&key) != previous { return toast("La copie a changé. Relance l’enregistrement."); }
    if !operation.current(origin, scope) || current(Some(token)) != Some((token, scope)) { return; }
    if storage::set(&key, &encoded).is_err() || storage::get(&key).as_deref() != Some(encoded.as_str()) {
        return toast("Impossible d’enregistrer la copie du journal.");
    }
    toast("Copie du journal enregistrée sur cet appareil.");
}

pub(super) async fn open_archive() {
    let _ = current(None);
    let Some(operation) = ArchiveOperation::start() else { return; };
    let Some(scope) = selected_room().await else {
        return toast("Ouvre la conversation à laquelle appartient la copie du journal.");
    };
    if !operation.current(None, scope) || !room_is_verified(scope).await || !operation.current(None, scope) { return; }
    let identity = scope.archive_key();
    let key = archive::storage_key(identity);
    let Some(raw) = storage::get(&key) else { return toast("Aucune copie dans cette conversation."); };
    let at = now();
    if archive::expired(identity, &raw, at) {
        if storage::get(&key).as_deref() == Some(raw.as_str()) && operation.current(None, scope) {
            storage::delete(&key);
        }
        return toast("La copie du journal a expiré.");
    }
    let saved = FILTER.with_borrow(|filter| archive::decode(identity, &raw, at, filter.as_ref()?));
    let Some(saved) = saved else { return toast("Impossible de lire la copie de cette conversation."); };
    if !archive_is_verified(scope, &authors(&saved.entries)).await || !operation.current(None, scope)
        || storage::get(&key).as_deref() != Some(raw.as_str())
    {
        return;
    }
    let at = now();
    let (saved_at, expires_at) = (saved.saved_at, saved.expires_at);
    if at < saved_at || at >= expires_at || !operation.current(None, scope) { return; }
    let Some(tag) = next_tag() else { return; };
    VIEW_REQUEST.set(Some(tag));
    PANEL.take();
    let history = History::Saved(SavedJournal { scope, raw, archive: saved, checked_at: now() });
    let mounted = mount_panel(tag, history, View::new(None));
    match mounted {
        Ok(panel) if matches!(&panel.history, History::Saved(saved)
                if storage::get(&key).as_deref() == Some(saved.raw.as_str()))
            && VIEW_REQUEST.get() == Some(tag) && operation.current(None, scope)
            && (saved_at..expires_at).contains(&now()) => {
            PANEL.set(Some(panel));
            defer(ARCHIVE_WATCH, u64::from(tag));
        }
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher l’historique sauvegardé."),
    }
}

pub(super) async fn erase_archive(origin: Option<u32>) {
    let _ = current(None);
    let Some(operation) = ArchiveOperation::start() else { return; };
    let Some(scope) = selected_room().await else {
        return toast("Ouvre la conversation à laquelle appartient la copie du journal.");
    };
    if !operation.current(origin, scope) || !room_is_verified(scope).await || !operation.current(origin, scope) { return; }
    let key = archive::storage_key(scope.archive_key());
    let Some(raw) = storage::get(&key) else { return toast("Aucune copie à effacer dans cette conversation."); };
    if let Some(tag) = origin {
        let displayed = PANEL.with_borrow(|slot| {
            let Some(panel) = slot.as_ref().filter(|panel| panel.tag == tag) else { return false; };
            matches!(&panel.history, History::Saved(saved) if saved.scope == scope && saved.raw == raw)
        });
        if !displayed {
            close_view();
            return toast("La copie affichée a changé. Rouvre-la avant de l’effacer.");
        }
    }
    let answer = choose(Some("Effacer la copie du journal".to_owned()),
        Some("Effacer définitivement la copie locale de cette conversation ?".to_owned()),
        vec![Choice { label: "Effacer la copie".to_owned(), danger: true, icon: None }, choice("Annuler")]).await;
    if answer != Some(0) || !operation.current(origin, scope) { return; }
    if !room_is_verified(scope).await || !operation.current(origin, scope) { return; }
    if storage::get(&key).as_deref() != Some(raw.as_str()) {
        return toast("La copie a changé. Relance l’effacement.");
    }
    if !operation.current(origin, scope) { return; }
    storage::delete(&key);
    if storage::get(&key).is_some() { return toast("Impossible d’effacer cette copie du journal."); }
    let showing = PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|panel| panel.history.pin() == HistoryPin::Saved(scope)));
    if showing { close_view(); }
    toast("Copie du journal effacée.");
}

pub(super) fn panel_current(tag: u32, pin: HistoryPin) -> bool {
    let at = now();
    let Some((same, within_retention)) = PANEL.with_borrow(|slot| {
        let panel = slot.as_ref()?;
        let kept = match &panel.history {
            History::Active(_) => true,
            History::Saved(saved) => at >= saved.archive.saved_at && at < saved.archive.expires_at,
        };
        Some((panel.tag == tag && panel.history.pin() == pin, kept))
    }) else { return false; };
    if !same { return false; }
    let room = match pin {
        HistoryPin::Active(token) => current(Some(token)).is_some(),
        HistoryPin::Saved(scope) => scope.current(),
    };
    if !within_retention || !room { close_view(); return false; }
    true
}

pub(super) async fn verify_panel(tag: u32, pin: HistoryPin, force: bool) -> bool {
    if !panel_current(tag, pin) { return false; }
    let at = now();
    match pin {
        HistoryPin::Active(token) => {
            let Some((_, scope)) = current(Some(token)) else { return false; };
            let fresh = SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| {
                at >= session.verified_at && at - session.verified_at < VERIFY_INTERVAL
            }));
            if !force && fresh { return true; }
            let verified = room_is_verified(scope).await;
            if !panel_current(tag, pin) || current(Some(token)) != Some((token, scope)) { return false; }
            if !verified { stop(); return false; }
            mark_verified(token);
        }
        HistoryPin::Saved(scope) => {
            let proof = PANEL.with_borrow(|slot| {
                let History::Saved(saved) = &slot.as_ref()?.history else { return None; };
                let fresh = at >= saved.checked_at && at - saved.checked_at < VERIFY_INTERVAL;
                if !force && fresh { return None; }
                Some((saved.raw.clone(), authors(&saved.archive.entries)))
            });
            let Some((raw, selected_authors)) = proof else { return true; };
            let verified = archive_is_verified(scope, &selected_authors).await;
            if !panel_current(tag, pin) { return false; }
            if !verified || storage::get(&archive::storage_key(scope.archive_key())).as_deref() != Some(raw.as_str()) {
                close_view();
                return false;
            }
            let at = now();
            PANEL.with_borrow_mut(|slot| {
                if let Some(Panel { history: History::Saved(saved), .. }) = slot.as_mut().filter(|panel| panel.tag == tag) {
                    saved.checked_at = at;
                }
            });
        }
    }
    panel_current(tag, pin)
}

pub(super) async fn watch_archive(tag: u32) {
    sleep(1_000).await;
    let pin = PANEL.with_borrow(|slot| {
        let panel = slot.as_ref().filter(|panel| panel.tag == tag && matches!(panel.history, History::Saved(_)))?;
        Some(panel.history.pin())
    });
    let Some(pin) = pin else { return; };
    if !verify_panel(tag, pin, false).await { return; }
    let queued = PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|panel| {
        panel.tag == tag && panel.pending && !panel.refreshing
    }));
    if queued { refresh_view(tag).await; }
    if panel_current(tag, pin) { defer(ARCHIVE_WATCH, u64::from(tag)); }
}
