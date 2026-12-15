/* Midnightcord port of SaveFavoriteGIFs by thororen. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::{Ticket, links::Plan};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    discord::favorite_gifs,
    host::{current_user, now},
    http::{Method, Request, fetch},
    settings::{Kind, Spec, define},
    types::Place,
    ui::{
        Align, Button, ButtonStyle, Choice, Component, Mounted, Node, Space, Stack, Text,
        TextStyle, UiError, choose, copy, open_page, toast,
    },
};

const TITLE: &str = "Vérifier mes GIF favoris";
const OPEN: &str = "favoriteGifLinkCheckOpen";
const CLOSE: u32 = 1;
const COPY: u32 = 2;
const CONTINUE: u32 = 3;
const BATCH_TIME_MS: u64 = 30_000;

struct Review {
    plan: Plan,
    tested: usize,
    verified: Vec<String>,
}

struct ResultView {
    review: Review,
    can_continue: bool,
}

struct Panel {
    _mount: Mounted,
    root: Node,
    status: Node,
    close: Node,
}

struct Active {
    ticket: Ticket,
    panel: Option<Panel>,
    result: Option<ResultView>,
}

thread_local! {
    static NEXT: Cell<u32> = const { Cell::new(8) };
    static ACTIVE: RefCell<Option<Active>> = const { RefCell::new(None) };
}

fn account() -> Option<u64> { current_user().filter(|&id| id != 0) }

fn begin(owner: u64) -> Option<Ticket> {
    if account() != Some(owner) { return None; }
    let tag = NEXT.get();
    NEXT.set(tag.checked_add(8)?);
    let ticket = Ticket { tag, owner };
    ACTIVE.set(Some(Active { ticket, panel: None, result: None }));
    Some(ticket)
}

fn current(ticket: Ticket) -> bool {
    let active = ACTIVE.with_borrow(|slot| slot.as_ref().map(|active| active.ticket));
    ticket.is_current(active, account())
}

fn close(ticket: Ticket) {
    ACTIVE.with_borrow_mut(|slot| {
        if slot.as_ref().is_some_and(|active| active.ticket == ticket) { slot.take(); }
    });
}

fn text(value: String) -> Component {
    Component::Text(Text { value, style: TextStyle::Body, color: None })
}

fn button(label: &str) -> Component {
    Component::Button(Button {
        label: label.to_owned(), icon: None, style: ButtonStyle::Secondary, active: false, disabled: false,
    })
}

fn choice(label: &str) -> Choice {
    Choice { label: label.to_owned(), icon: None, danger: false }
}

fn show_progress(ticket: Ticket, count: usize) -> Result<(), UiError> {
    let root = Node::create(ticket.tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    let status = Node::create(0, &text(format!("Liens testés sur ce lot · 0 / {count}")))?;
    let close = Node::create(ticket.tag + CLOSE, &button("Annuler"))?;
    root.insert(&status, None);
    root.insert(&close, None);
    let mounted = open_page(TITLE, &root)?;
    if current(ticket) {
        ACTIVE.with_borrow_mut(|slot| {
            if let Some(active) = &mut *slot {
                active.panel = Some(Panel { _mount: mounted, root, status, close });
            }
        });
    }
    Ok(())
}

fn show_result(ticket: Ticket, review: Review, limited: bool) -> Result<(), UiError> {
    let can_continue = !limited && !review.plan.batch(review.tested).is_empty();
    let mut summary = format!(
        "Médias confirmés · {}\nLiens testés · {} / {}\nLiens exclus ou en double · {}",
        review.verified.len(), review.tested, review.plan.links.len(), review.plan.skipped,
    );
    if limited { summary.push_str("\nUn hébergeur limite les requêtes. La vérification s’est arrêtée."); }
    ACTIVE.with_borrow_mut(|slot| {
        let Some(active) = slot.as_mut().filter(|active| active.ticket == ticket) else { return Ok(()); };
        let Some(panel) = &active.panel else { return Ok(()); };
        panel.status.update(&text(summary))?;
        panel.close.update(&button("Fermer"))?;
        if !review.verified.is_empty() {
            panel.root.insert(&Node::create(ticket.tag + COPY, &button("Copier les liens vérifiés"))?, Some(&panel.close));
        }
        if can_continue {
            panel.root.insert(&Node::create(ticket.tag + CONTINUE, &button("Vérifier le lot suivant"))?, Some(&panel.close));
        }
        active.result = Some(ResultView { review, can_continue });
        Ok(())
    })
}

async fn review_batch(ticket: Ticket, mut review: Review) {
    let links = review.plan.batch(review.tested);
    if links.is_empty() { close(ticket); return; }
    let count = links.len();
    let consent = format!(
        "Vérifier {count} liens directs vers les médias de tes GIF favoris ? Ces requêtes HEAD sont envoyées à Tenor, Giphy, Imgur ou FxTwitter selon les liens trouvés.",
    );
    let answer = choose(Some(TITLE.to_owned()), Some(consent), vec![choice("Vérifier les liens"), choice("Annuler")]).await;
    if !current(ticket) { close(ticket); return; }
    if answer != Some(0) && review.tested == 0 { close(ticket); return; }
    if show_progress(ticket, count).is_err() {
        close(ticket);
        return toast("Impossible d’afficher la vérification des GIF.");
    }
    if answer != Some(0) {
        if show_result(ticket, review, false).is_err() { close(ticket); }
        return;
    }

    let started = now();
    let mut limited = false;
    for (index, link) in links.iter().enumerate() {
        if !current(ticket) { close(ticket); return; }
        if index != 0 && now().checked_sub(started).is_none_or(|elapsed| elapsed >= BATCH_TIME_MS) { break; }
        let reply = fetch(Request { method: Method::Head, url: link.url.clone(), headers: Vec::new(), body: None }).await;
        if !current(ticket) { close(ticket); return; }
        review.tested += 1;
        if let Ok(reply) = reply {
            if link.verified(reply.status, &reply.headers) { review.verified.push(link.url.clone()); }
            limited = reply.status == 429;
        }
        ACTIVE.with_borrow(|slot| {
            if let Some(panel) = slot.as_ref().and_then(|active| active.panel.as_ref()) {
                let _ = panel.status.update(&text(format!("Liens testés sur ce lot · {} / {count}", index + 1)));
            }
        });
        if limited { break; }
    }
    if !current(ticket) { close(ticket); return; }
    if show_result(ticket, review, limited).is_err() {
        close(ticket);
        toast("Impossible d’afficher le résultat du test des GIF.");
    }
}

async fn check_favorites() {
    let Some(owner) = account() else { return toast("Compte Discord actif indisponible."); };
    let Some(ticket) = begin(owner) else { return; };
    let result = favorite_gifs().await;
    if !current(ticket) { close(ticket); return; }
    let Ok(favorites) = result else {
        close(ticket);
        return toast("Impossible de lire les GIF favoris Discord.");
    };
    let Some(plan) = Plan::from_favorites(favorites.iter().map(|gif| (gif.url.as_str(), gif.src.as_str()))) else {
        close(ticket);
        return toast("La liste dépasse la limite de 5 000 GIF.");
    };
    drop(favorites);
    if plan.links.is_empty() {
        close(ticket);
        return toast("Aucun lien direct compatible trouvé parmi tes GIF favoris.");
    }
    review_batch(ticket, Review { plan, tested: 0, verified: Vec::new() }).await;
}

struct MidnightcordFavoriteGifLinkCheck;

#[sunbird_sdk::plugin(
    grants: [discord_read, http],
    platform: "desktop",
    description: "Vérifie des liens directs de GIF favoris et copie les médias qui répondent.",
    version: "0.1.0",
    author: "Midnightcord",
    warning: "Après confirmation, envoie des requêtes HEAD à Tenor, Giphy, Imgur ou FxTwitter pour vérifier les liens directs.",
    enabled: false,
    min_sunbird: "2026.12.11.0121",
)]
impl Plugin for MidnightcordFavoriteGifLinkCheck {
    async fn init() -> Result<(), String> {
        define(&[Spec {
            key: OPEN.to_owned(), title: TITLE.to_owned(), description: None, kind: Kind::Button(None),
        }]);
        Ok(())
    }

    async fn setting_pressed(key: String) {
        if key == OPEN { check_favorites().await; }
    }

    async fn account_switched(_user: u64) { ACTIVE.take(); }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        let Some(ticket) = ACTIVE.with_borrow(|slot| slot.as_ref().map(|active| active.ticket)) else { return; };
        if !current(ticket) { return close(ticket); }
        match (tag.checked_sub(ticket.tag), event) {
            (Some(0), Event::Dismissed) | (Some(CLOSE), Event::Press) => close(ticket),
            (Some(COPY), Event::Press) => {
                let links = ACTIVE.with_borrow(|slot| {
                    let result = slot.as_ref()?.result.as_ref()?;
                    (!result.review.verified.is_empty()).then(|| result.review.verified.join("\n"))
                });
                if let Some(links) = links && current(ticket) {
                    copy(&links);
                    toast("Liens vérifiés copiés.");
                }
            }
            (Some(CONTINUE), Event::Press) => {
                let result = ACTIVE.with_borrow_mut(|slot| {
                    slot.as_mut()?.result.take_if(|result| result.can_continue)
                });
                if let Some(result) = result && let Some(next) = begin(ticket.owner) {
                    review_batch(next, result.review).await;
                }
            }
            _ => {}
        }
    }
}
