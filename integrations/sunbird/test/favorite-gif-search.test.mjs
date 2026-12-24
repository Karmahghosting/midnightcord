/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerFavoriteGifSearch } from "../favorite-gif-search.mts";

const userId = "123456789012345678";
const otherUser = "223456789012345678";
const channelId = "323456789012345678";
const publicUrl = "https://tenor.com/view/Sunset_Cat-7.gif?campaign=summer";
const cdnPreview = "https://media.tenor.com/abc/sunset-cat.gif";
const signedUrl = "https://cdn.discordapp.com/attachments/123/456/private.gif?ex=deadbeef&is=abc&hm=secret";

const row = (url, src = url) => ({ url, src, width: 120, height: 68, session_id: "unrelated" });
const rows = [
    row(publicUrl, cdnPreview),
    row("https://giphy.com/media/sunshine_cat.gif"),
    row("https://media.discordapp.net/external/kh/folder/Kitten%20At%20Dusk.webp?format=webp"),
    row("https://static.media-demo.com/cat-run.gif", "https://unapproved-domain.com/cat.gif"),
    row(publicUrl, cdnPreview),
    row(signedUrl),
    row("https://127.0.0.1/private.gif"),
    row("https://name:pass@media.tenor.com/private.gif")
];

function fixture(defaults, options = {}) {
    let activeAccount = userId;
    let cachedAccount = userId;
    let activeChannel = channelId;
    let foregroundAccount = userId;
    let command, schema, switchAccount, unload;
    let read = async () => rows;
    let write = async () => true;
    const calls = { favorites: 0, scopedReads: [], me: 0, replies: [], toast: [], pages: [], panels: [], copies: [], opened: [], drafts: [] };
    const settings = {};
    const host = {
        settings: { define(spec) {
            schema = spec;
            for (const [key, option] of Object.entries(spec)) settings[key] = option.default;
            return settings;
        } },
        commands: { register(spec) { command = spec; return () => { command = undefined; }; } },
        discord: {
            async me() {
                calls.me++;
                return cachedAccount ? { id: cachedAccount } : null;
            },
            async favoriteGifs() {
                calls.favorites++;
                return read();
            },
            ...(options.foreground && { foregroundUser: () => foregroundAccount }),
            ...(options.scopedReader && {
                async favoriteGifsForAccount(accountId) {
                    calls.scopedReads.push(accountId);
                    return read();
                }
            })
        },
        ui: {
            ...(options.nativePicker && { addGifAction(spec) {
                (calls.nativePicker ??= []).push(spec);
                return () => { spec.removed = true; };
            } }),
            ...(options.composer && {
                addComposerButton(button) {
                    (calls.composer ??= []).push(button);
                    return () => { button.removed = true; };
                }
            }),
            ...(options.input && { supportsRevocablePageInput: true }),
            ...(options.images && { supportsPageImages: true, supportsRevocablePageOnClose: true }),
            ...(options.close && { supportsRevocablePageOnClose: true }),
            currentPlace: () => ({ currentUserId: activeAccount, channelId: activeChannel }),
            openRevocablePage(data) {
                const page = { ...data, revoked: false, revoke() { this.revoked = true; data.onClose?.(); } };
                calls.pages.push(page);
                options.onOpen?.(() => { activeAccount = otherUser; switchAccount(otherUser); });
                return page;
            },
            ...(options.floating && {
                showFloatingPanel(data) {
                    const panel = {
                        ...data, closed: false,
                        update(content) {
                            if (this.closed || options.closedFloating) return false;
                            Object.assign(this, content);
                            return true;
                        },
                        close() { this.closed = true; return true; },
                        dismiss() { this.close(); data.onClose(); }
                    };
                    calls.panels.push(panel);
                    return panel;
                }
            }),
            ...(options.insert && {
                insertComposerForForeground(draft) {
                    calls.drafts.push(draft);
                    return write(draft);
                }
            }),
            openUrl(url) { calls.opened.push(url); },
            copy(url) { calls.copies.push(url); },
            toast(text) { calls.toast.push(text); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    if (options.omit === "favoriteGifs") delete host.discord.favoriteGifs;
    if (options.omit === "revoke") delete host.ui.openRevocablePage;
    if (options.omit === "commands") delete host.commands;
    const module = registerFavoriteGifSearch(host, defaults, options.picker);
    return {
        calls, settings, module,
        get schema() { return schema; },
        get command() { return command; },
        search(term, context = {}) {
            command.execute("", {
                currentUserId: null, channelId, options: { recherche: term },
                reply(text) { calls.replies.push(text); },
                ...context
            });
        },
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        read(fn) { read = fn; },
        write(fn) { write = fn; },
        account(id) { activeAccount = id; },
        cache(id) { cachedAccount = id; },
        foreground(id) { foregroundAccount = id; },
        channel(id) { activeChannel = id; },
        switch(id) { activeAccount = id; switchAccount(id); },
        signalSwitch(id) { switchAccount(id); },
        unload() { unload(); }
    };
}

test("native settings use the account-scoped reader without a cached account or channel", async () => {
    const f = fixture({ enabled: true }, { input: true, omit: "commands", foreground: true, scopedReader: true });
    f.account(otherUser);
    f.cache(otherUser);
    f.channel(null);
    f.module.buttons[0].onPress();
    await setImmediate();
    assert.deepEqual(f.calls.scopedReads, [userId]);
    assert.equal(f.calls.me, 0);
    assert.equal(f.calls.favorites, 0);
    assert.equal(f.calls.pages.length, 1);
    assert.match(buttons(f.calls.pages[0])[0].label, /Sunset Cat 7\.gif/);

    const pending = Promise.withResolvers();
    f.read(() => pending.promise);
    f.module.buttons[0].onPress();
    await setImmediate();
    f.foreground(otherUser);
    pending.resolve(rows);
    await setImmediate();
    assert.equal(f.calls.pages.length, 1, "a read from the previous account does not reopen the results");
});

test("a current account API never enables the search with the historical unscoped reader", () => {
    const f = fixture({ enabled: true }, { input: true, foreground: true });
    assert.equal(f.module, undefined);
    assert.equal(f.calls.favorites, 0);
});

function buttons(page) {
    return page.sections.flatMap(section => section.buttons ?? []);
}

function action(page, label) {
    const target = buttons(page).find(button => button.label === label);
    assert.ok(target, `Missing ${label}`);
    return target;
}

const scopedDraftHost = { input: true, close: true, foreground: true, scopedReader: true, insert: true, floating: true };

test("BetterGifPicker opens the active account's favorites independently of FavoriteGifSearch and keeps the draft panel open", async () => {
    const f = fixture({}, { ...scopedDraftHost, composer: true, picker: { enabled: true, keepOpen: true } });
    assert.equal(f.module.picker.title, "BetterGifPicker");
    assert.equal(f.settings.favoriteGifSearchEnabled, false);
    assert.deepEqual(f.module.buttons, []);
    f.module.picker.refresh();
    assert.equal(f.calls.composer.length, 1);
    const button = f.calls.composer[0];
    assert.equal(button.backpackId, "BetterGifPicker");
    assert.match(button.icon, /^<svg/);
    button.onPress({ currentUserId: otherUser });
    button.onPress({ currentUserId: userId, channelId: otherUser });
    assert.deepEqual(f.calls.scopedReads, []);
    button.onPress({ currentUserId: userId, channelId });
    await setImmediate();
    const panel = f.calls.panels[0];
    action(panel, "Ajouter au brouillon").onPress();
    await setImmediate();
    assert.deepEqual(f.calls.scopedReads, [userId, userId]);
    assert.equal(f.calls.drafts[0].text.trim(), publicUrl);
    assert.equal(panel.closed, false);
    f.set("betterGifPickerEnabled", false);
    assert.equal(panel.closed, true);
    assert.equal(button.removed, true);
    f.set("betterGifPickerEnabled", true);
    button.onPress();
    assert.equal(f.calls.scopedReads.length, 2);
    f.unload();
    assert.equal(f.calls.composer[1].removed, true);
});

test("BetterGifPicker opens verified favorites directly from a native GIF menu and ignores the clicked GIF", async () => {
    const f = fixture({}, { ...scopedDraftHost, composer: true, nativePicker: true, picker: { enabled: true } });
    const native = f.calls.nativePicker[0];
    assert.equal(native.label, "Mes GIF favoris");
    native.onPress({ url: "https://example.invalid/untrusted.gif" });
    await setImmediate();
    assert.deepEqual(f.calls.scopedReads, [userId]);
    assert.equal(f.calls.drafts.length, 0);
    const add = action(f.calls.pages[0], "Ajouter au brouillon");
    add.onPress();
    add.onPress();
    await setImmediate();
    assert.deepEqual(f.calls.drafts, [{ accountId: userId, channelId, text: publicUrl + " " }]);
    assert.equal(f.calls.pages[0].revoked, true);
    f.set("betterGifPickerEnabled", false);
    assert.equal(native.removed, true);
    f.set("betterGifPickerEnabled", true);
    native.onPress();
    assert.equal(f.calls.scopedReads.length, 2);
    f.unload();
    assert.equal(f.calls.nativePicker[1].removed, true);
});

test("BetterGifPicker native context actions cannot insert a removed favorite or follow a switched account", async () => {
    const f = fixture({}, { ...scopedDraftHost, composer: true, nativePicker: true, picker: { enabled: true, keepOpen: true } });
    f.calls.nativePicker[0].onPress();
    await setImmediate();
    const panel = f.calls.panels[0];
    f.read(async () => []);
    const add = action(panel, "Ajouter au brouillon");
    add.onPress();
    await setImmediate();
    assert.equal(panel.closed, false);
    assert.equal(f.calls.drafts.length, 0);
    f.switch(otherUser);
    add.onPress();
    await setImmediate();
    assert.equal(panel.closed, true);
    assert.equal(f.calls.drafts.length, 0);
});

test("BetterGifPicker only offers a scoped composer, closes by default and drops results after navigation", async () => {
    assert.equal(fixture({}, { ...scopedDraftHost, composer: true, insert: false }).schema.betterGifPickerEnabled, undefined);
    const f = fixture({}, { ...scopedDraftHost, composer: true });
    assert.equal(f.calls.composer, undefined);
    f.set("betterGifPickerEnabled", true);
    const button = f.calls.composer[0];
    button.onPress();
    f.channel(otherUser);
    await setImmediate();
    assert.equal(f.calls.pages.length, 0);
    f.channel(channelId);
    button.onPress();
    await setImmediate();
    buttons(f.calls.pages[0])[0].onPress();
    action(f.calls.pages[1], "Ajouter au brouillon").onPress();
    await setImmediate();
    assert.equal(f.calls.pages[1].revoked, true);
    assert.equal(f.calls.drafts.length, 1);
    assert.equal(f.calls.panels.length, 0);
});

test("the opt-in Midnightcord panel keeps its exact search page after one verified draft insert", async () => {
    const f = fixture({ enabled: true }, scopedDraftHost);
    const favorites = Array.from({ length: 10 }, (_, index) => row(`https://tenor.com/view/cat-${index}.gif`));
    f.read(async () => favorites);
    assert.equal(f.settings.favoriteGifSearchKeepOpen, false);
    f.set("favoriteGifSearchKeepOpen", true);
    f.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    assert.equal(f.calls.pages.length, 0);
    assert.equal(f.calls.panels.length, 1);
    const panel = f.calls.panels[0];
    const field = panel.sections.find(section => section.type === "field");
    field.onInput("cat");
    action(panel, "Rechercher").onPress();
    action(panel, "Suivante").onPress();
    const currentSections = panel.sections;
    assert.match(currentSections.find(section => section.type === "text").text, /page 2\/2/);
    assert.equal(currentSections.find(section => section.type === "field").value, "cat");
    assert.deepEqual(f.calls.drafts, []);
    const proof = Promise.withResolvers();
    f.read(() => proof.promise);
    const insert = action(panel, "Ajouter au brouillon");
    insert.onPress();
    insert.onPress();
    await setImmediate();
    assert.deepEqual(f.calls.drafts, []);
    proof.resolve(favorites);
    await setImmediate();
    assert.deepEqual(f.calls.drafts, [{ accountId: userId, channelId, text: favorites[6].url + " " }]);
    assert.deepEqual(f.calls.scopedReads, [userId, userId]);
    assert.equal(panel.closed, false);
    assert.equal(panel.sections, currentSections);
    assert.match(f.calls.toast.at(-1), /ajouté au brouillon/);
    assert.deepEqual(f.calls.copies, []);
    assert.deepEqual(f.calls.opened, []);
});

test("explicit insertion from the default modal closes it before reaching the scoped native draft", async () => {
    const f = fixture({ enabled: true }, scopedDraftHost);
    f.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    buttons(f.calls.pages[0])[0].onPress();
    const detail = f.calls.pages.at(-1);
    f.write(async () => { assert.equal(detail.revoked, true); return true; });
    const insert = action(detail, "Ajouter au brouillon");
    insert.onPress();
    insert.onPress();
    await setImmediate();
    assert.deepEqual(f.calls.drafts, [{ accountId: userId, channelId, text: publicUrl + " " }]);
    assert.equal(f.calls.panels.length, 0);
    assert.equal(detail.revoked, true);
    assert.equal(f.calls.pages.length, 2);
});

test("floating draft actions are revoked by close, view replacement, settings, and account or channel changes", async t => {
    for (const change of ["close", "new view", "setting", "account", "channel", "unload"]) {
        await t.test(change, async () => {
            const f = fixture({ enabled: true, keepOpen: true }, scopedDraftHost);
            f.schema.favoriteGifSearchOpen.onPress();
            await setImmediate();
            const panel = f.calls.panels[0];
            const pending = Promise.withResolvers();
            f.read(() => pending.promise);
            const insert = action(panel, "Ajouter au brouillon");
            insert.onPress();
            await setImmediate();
            if (change === "close") panel.dismiss();
            if (change === "new view") action(panel, "Rechercher").onPress();
            if (change === "setting") f.set("favoriteGifSearchKeepOpen", false);
            if (change === "account") f.switch(otherUser);
            if (change === "channel") f.channel("423456789012345678");
            if (change === "unload") f.unload();
            pending.resolve(rows);
            await setImmediate();
            insert.onPress();
            assert.deepEqual(f.calls.drafts, []);
            if (change !== "new view") assert.equal(panel.closed, true);
        });
    }
});

test("a missing favorite and unsupported surfaces never use a fallback to write to the draft", async () => {
    const unsupported = fixture({ enabled: true, keepOpen: true }, { input: true, close: true, insert: true, floating: true });
    assert.equal(unsupported.schema.favoriteGifSearchKeepOpen, undefined);
    unsupported.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    buttons(unsupported.calls.pages[0])[0].onPress();
    assert.ok(!buttons(unsupported.calls.pages.at(-1)).some(button => button.label === "Ajouter au brouillon"));

    const closed = fixture({ enabled: true, keepOpen: true }, { ...scopedDraftHost, closedFloating: true });
    closed.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    assert.equal(closed.calls.panels[0].closed, true);
    assert.equal(closed.calls.pages.length, 0);
    assert.match(closed.calls.toast.at(-1), /Impossible d’ouvrir la liste flottante/);

    const f = fixture({ enabled: true, keepOpen: true }, scopedDraftHost);
    f.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    const panel = f.calls.panels[0];
    f.read(async () => []);
    action(panel, "Ajouter au brouillon").onPress();
    await setImmediate();
    assert.deepEqual(f.calls.drafts, []);
    assert.equal(panel.closed, false);
    assert.match(f.calls.toast.at(-1), /plus dans tes favoris/);
});

test("closing the active floating list suppresses late native draft feedback and cannot reopen it", async () => {
    const f = fixture({ enabled: true, keepOpen: true }, scopedDraftHost);
    f.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    const panel = f.calls.panels[0];
    const result = Promise.withResolvers();
    f.write(() => result.promise);
    action(panel, "Ajouter au brouillon").onPress();
    await setImmediate();
    assert.equal(f.calls.drafts.length, 1);
    panel.dismiss();
    result.resolve(true);
    await setImmediate();
    assert.equal(panel.closed, true);
    assert.equal(f.calls.panels.length, 1);
    assert.deepEqual(f.calls.toast, []);
});

test("native search is opt-in and uses the original URL, path, and host/path filters", async () => {
    const f = fixture();
    assert.equal(f.module.title, "FavoriteGifSearch");
    assert.equal(f.command.name, "midnightcord-chercher-gif");
    assert.equal(f.settings.favoriteGifSearchEnabled, false);
    assert.equal(f.settings.favoriteGifSearchOption, "hostandpath");
    assert.deepEqual(f.schema.favoriteGifSearchOption.options.map(option => option.value), ["url", "path", "hostandpath"]);
    assert.deepEqual(f.module.buttons, []);
    f.search("sunset cat");
    assert.equal(f.calls.favorites, 0);

    f.set("favoriteGifSearchEnabled", true);
    f.search("TENOR sunset cat");
    await setImmediate();
    assert.equal(f.calls.me, 2);
    assert.match(buttons(f.calls.pages.at(-1))[0].label, /Sunset Cat 7\.gif · tenor\.com/);
    assert.equal(buttons(f.calls.pages.at(-1)).length, 1);
    f.set("favoriteGifSearchOption", "path");
    f.search("view sunset");
    await setImmediate();
    assert.deepEqual(buttons(f.calls.pages.at(-1)), []);
    f.search("suncat");
    await setImmediate();
    assert.ok(buttons(f.calls.pages.at(-1)).length >= 1);
    assert.match(buttons(f.calls.pages.at(-1))[0].label, /Sunset Cat 7\.gif/);
    f.search("campaign=summer");
    await setImmediate();
    assert.deepEqual(buttons(f.calls.pages.at(-1)), []);
    f.set("favoriteGifSearchOption", "url");
    f.search("campaign=summer");
    await setImmediate();
    assert.equal(buttons(f.calls.pages.at(-1)).length, 1);
    assert.match(buttons(f.calls.pages.at(-1))[0].label, /Sunset Cat 7\.gif/);
    assert.deepEqual(f.calls.copies, []);
    assert.deepEqual(f.calls.opened, []);
});

test("the optional native input filters the active account's results in place and revokes older callbacks", async () => {
    const f = fixture({ enabled: true }, { input: true });
    f.module.buttons[0].onPress();
    await setImmediate();
    const first = f.calls.pages.at(-1);
    const input = first.sections.find(section => section.type === "input");
    assert.equal(input.initial, "");
    assert.equal(input.maxLength, 120);
    input.onSubmit("sunset cat");
    const result = f.calls.pages.at(-1);
    assert.equal(first.revoked, true);
    assert.equal(f.calls.favorites, 1);
    assert.equal(result.sections[0].initial, "sunset cat");
    assert.match(buttons(result)[0].label, /Sunset Cat 7\.gif/);
    input.onSubmit("other search");
    assert.equal(f.calls.pages.at(-1), result);
    f.switch(otherUser);
    result.sections[0].onSubmit("kitten");
    assert.equal(result.revoked, true);
    assert.equal(f.calls.pages.length, 2);
});

test("settings and Backpack share native GIF search on a host without commands", async () => {
    const f = fixture({ enabled: false }, { input: true, omit: "commands" });
    const launcher = f.schema.favoriteGifSearchOpen;
    assert.equal(f.command, undefined);
    assert.equal(launcher.type, "button");
    launcher.onPress();
    assert.equal(f.calls.me, 0);
    assert.deepEqual(f.module.buttons, []);
    assert.match(f.calls.toast.at(-1), /Active la recherche/);

    f.set("favoriteGifSearchEnabled", true);
    assert.equal(f.module.buttons[0].onPress, launcher.onPress);
    launcher.onPress();
    f.module.buttons[0].onPress();
    await setImmediate();
    assert.equal(f.calls.favorites, 1);
    const before = f.calls.pages.at(-1);
    before.sections[0].onSubmit("kitten");
    const result = f.calls.pages.at(-1);
    assert.equal(before.revoked, true);
    assert.equal(f.calls.favorites, 1);
    assert.equal(buttons(result).length, 1);
    assert.match(buttons(result)[0].label, /Kitten At Dusk/);
    buttons(result)[0].onPress();
    const detail = f.calls.pages.at(-1);
    const copy = action(detail, "Copier le lien");

    f.signalSwitch(otherUser);
    assert.equal(detail.revoked, true);
    copy.onPress();
    launcher.onPress();
    await setImmediate();
    assert.deepEqual(f.calls.copies, []);
    assert.equal(f.calls.favorites, 1);
    assert.match(f.calls.toast.at(-1), /Compte Discord actif indisponible/);

    f.account(otherUser);
    launcher.onPress();
    await setImmediate();
    assert.equal(f.calls.favorites, 1);
    assert.match(f.calls.toast.at(-1), /Impossible de vérifier/);
    f.cache(otherUser);
    launcher.onPress();
    await setImmediate();
    assert.equal(f.calls.favorites, 2);
    assert.equal(f.calls.pages.at(-1).title, "GIF favoris Discord");
    f.unload();
    assert.equal(f.calls.pages.at(-1).revoked, true);
});

test("results stage the cleared favorite link and only offer a validated preview on a separate click", async () => {
    const f = fixture({ enabled: true });
    f.module.buttons[0].onPress();
    await setImmediate();
    const page = f.calls.pages[0];
    assert.match(page.sections[0].text, /^4 GIF /);
    assert.doesNotMatch(JSON.stringify(page), /hm=|secret|unrelated|name:pass|127\.0\.0\.1/);
    buttons(page)[0].onPress();
    const detail = f.calls.pages.at(-1);
    assert.equal(page.revoked, true);
    assert.equal(detail.sections[0].text, publicUrl + "\n120 × 68");
    assert.deepEqual(f.calls.opened, []);
    assert.deepEqual(f.calls.copies, []);
    action(detail, "Copier le lien").onPress();
    action(detail, "Ouvrir l’aperçu public").onPress();
    assert.deepEqual(f.calls.copies, [publicUrl]);
    assert.deepEqual(f.calls.opened, [cdnPreview]);
    action(detail, "Retour aux résultats").onPress();
    const back = f.calls.pages.at(-1);
    assert.equal(detail.revoked, true);
    buttons(back)[3].onPress();
    assert.deepEqual(buttons(f.calls.pages.at(-1)).map(button => button.label), ["Copier le lien", "Retour aux résultats"]);
    assert.equal(f.calls.favorites, 1);
});

test("renders bounded thumbnails for real native favorites and hides them on request", async () => {
    const f = fixture({ enabled: true }, { input: true, images: true });
    const direct = "https://gif.fxtwitter.com/tweet_video/HQoRP4IbwAAzfCG.webp";
    const video = "https://media.tenor.com/preview/alternate.mp4";
    const foreign = "https://unapproved-domain.com/other.gif";
    const values = [
        { ...row(direct, video), width: 960, height: 540 }, row(publicUrl, cdnPreview),
        row("https://tenor.com/view/external-preview", foreign), row("https://tenor.com/view/video-preview", video),
        row("https://giphy.com/media/later.gif"), row(signedUrl)
    ];
    f.read(async () => values);
    f.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    const first = f.calls.pages.at(-1);
    const images = page => page.sections.filter(section => section.type === "image");
    assert.equal(f.schema.favoriteGifSearchPreviewResults.default, true);
    assert.deepEqual(images(first), [
        { type: "image", url: direct, width: 144, height: 81 },
        { type: "image", url: cdnPreview, width: 120, height: 68 }
    ]);
    assert.doesNotMatch(JSON.stringify(first), /signedUrl|hm=|unapproved-domain/);
    action(first, "Suivante").onPress();
    assert.deepEqual(images(f.calls.pages.at(-1)).map(image => image.url), ["https://giphy.com/media/later.gif"]);
    f.set("favoriteGifSearchPreviewResults", false);
    f.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    const textPage = f.calls.pages.at(-1);
    assert.deepEqual(images(textPage), []);
    buttons(textPage)[0].onPress();
    const detail = f.calls.pages.at(-1);
    assert.deepEqual(images(detail), [{ type: "image", url: direct, width: 320, height: 180 }]);
    const stale = action(detail, "Copier le lien");
    detail.onClose();
    stale.onPress();
    assert.deepEqual(f.calls.copies, []);
    assert.deepEqual(f.calls.opened, []);
});

test("shows a supported direct WebP in the favorites list when Discord has no saved dimensions", async () => {
    const f = fixture({ enabled: true }, { input: true, images: true, foreground: true, scopedReader: true });
    const direct = "https://gif.fxtwitter.com/tweet_video/HQoRP4IbwAAzfCG.webp";
    f.read(async () => [{ url: direct, src: "", width: 0, height: 0 }]);
    f.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();

    const results = f.calls.pages.at(-1);
    assert.deepEqual(f.calls.scopedReads, [userId]);
    assert.deepEqual(results.sections.filter(section => section.type === "image"), [
        { type: "image", url: direct, width: 144, height: 81 }
    ]);
    assert.deepEqual(f.calls.opened, []);
    assert.deepEqual(f.calls.copies, []);
});

test("revokes a thumbnail page if the SDK switches accounts while mounting it", async () => {
    const f = fixture({ enabled: true }, { input: true, images: true, onOpen: switchAccount => switchAccount() });
    f.schema.favoriteGifSearchOpen.onPress();
    await setImmediate();
    const page = f.calls.pages.at(-1);
    assert.equal(page.revoked, true);
    buttons(page)[0].onPress();
    assert.equal(f.calls.pages.length, 1);
    assert.deepEqual(f.calls.copies, []);
});

test("pagination preserves provider order and revokes older page actions", async () => {
    const f = fixture({ enabled: true });
    const values = Array.from({ length: 14 }, (_, index) => row(`https://media.tenor.com/xyz/gif-${index}.gif`));
    f.read(async () => values);
    f.module.buttons[0].onPress();
    await setImmediate();
    const first = f.calls.pages.at(-1);
    assert.match(first.sections[0].text, /page 1\/3/);
    const stale = buttons(first)[0];
    action(first, "Suivante").onPress();
    const second = f.calls.pages.at(-1);
    assert.equal(first.revoked, true);
    const count = f.calls.pages.length;
    stale.onPress();
    assert.equal(f.calls.pages.length, count);
    assert.match(second.sections[0].text, /page 2\/3/);
    assert.match(buttons(second)[0].label, /gif 6\.gif/);
    action(second, "Suivante").onPress();
    const last = f.calls.pages.at(-1);
    assert.match(last.sections[0].text, /page 3\/3/);
    assert.match(buttons(last)[0].label, /gif 12\.gif/);
    assert.equal(buttons(last).length, 3);
    action(last, "Précédente").onPress();
    assert.match(f.calls.pages.at(-1).sections[0].text, /page 2\/3/);
    assert.equal(f.calls.favorites, 1);
});

test("invalid inputs or missing positive account attribution never read native favorites", async () => {
    const f = fixture({ enabled: true });
    for (const value of ["a".repeat(121), "a\nb", "\u202Ecat", 123]) f.search(value);
    f.search("cat", { currentUserId: otherUser });
    f.search("cat", { channelId: otherUser });
    f.account(null);
    f.search("cat");
    await setImmediate();
    assert.equal(f.calls.favorites, 0);
    assert.equal(f.calls.me, 0);
    f.account(userId);
    f.cache(otherUser);
    f.search("cat");
    await setImmediate();
    assert.equal(f.calls.favorites, 0);
    assert.equal(f.calls.me, 1);
    assert.deepEqual(f.calls.pages, []);
});

test("reading is bound to the account, and a switch, changed filter, disable or unload revokes pending results", async () => {
    for (const revoke of [
        f => f.switch(otherUser),
        f => f.account(otherUser),
        f => f.cache(otherUser),
        f => f.set("favoriteGifSearchOption", "path"),
        f => f.set("favoriteGifSearchEnabled", false),
        f => f.unload()
    ]) {
        const f = fixture({ enabled: true });
        let complete;
        f.read(() => new Promise(resolve => { complete = resolve; }));
        f.search("cat");
        await setImmediate();
        assert.equal(f.calls.favorites, 1);
        revoke(f);
        complete(rows);
        await setImmediate();
        assert.deepEqual(f.calls.pages, []);
        assert.deepEqual(f.calls.copies, []);
        assert.deepEqual(f.calls.opened, []);
    }

    const f = fixture({ enabled: true });
    f.search("sunset cat");
    await setImmediate();
    buttons(f.calls.pages.at(-1))[0].onPress();
    const detail = f.calls.pages.at(-1);
    const copying = action(detail, "Copier le lien");
    const opening = action(detail, "Ouvrir l’aperçu public");
    f.switch(otherUser);
    assert.equal(detail.revoked, true);
    copying.onPress();
    opening.onPress();
    assert.deepEqual(f.calls.copies, []);
    assert.deepEqual(f.calls.opened, []);
    f.unload();
    assert.equal(f.command, undefined);
});

test("no fallback reads or writes are provided without the native favorite reader and page capability", async () => {
    for (const omit of ["favoriteGifs", "revoke", "commands"]) {
        const f = fixture({ enabled: true }, { omit });
        assert.equal(f.module, undefined);
        assert.equal(f.command, undefined);
    }
    const f = fixture({ enabled: true });
    f.read(async () => Array(5_001).fill(rows[0]));
    f.search("");
    await setImmediate();
    assert.deepEqual(f.calls.pages, []);
    assert.deepEqual(f.calls.replies, ["Impossible de lire les GIF favoris Discord."]);
});
