/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { maxSunbirdGifFolderExportBytes, maxSunbirdGifFolderRestoreBytes, readSunbirdGifFolderExport } from "../gif-folder-import.mts";
import { registerSunbirdGifFolders, SunbirdGifFolderRemovedError } from "../gif-teams-native-folders.mts";

const firstAccount = "1290070000000000001";
const secondAccount = "1290070000000000002";
const commandChannel = "1290070000000000003";
const commandPrefix = "midnightcord-dossier-";
const storagePrefix = "gifTeamsFolders.v1.";

function gif(number, query = "") {
    return Object.freeze({
        url: `https://tenor.com/view/gif-${number}${query}`,
        src: `https://media.tenor.com/gif-${number}.mp4`,
        width: 120, height: 80, format: 2
    });
}

function fingerprint({ url }) {
    return createHash("sha256").update(url, "ascii").digest("base64url");
}

function exportFile(...folders) {
    return {
        filename: "gif-collections.json",
        data: Buffer.from(JSON.stringify({ collections: folders.map(folder => ({ type: "Category", ...folder })) }))
    };
}

function fixture(initial = {}, {
    nativeMenu = false, nativeCommands = false, chooseLocalFile, offerFileDownload, nativeManager, nativeClose = false, nativeImages = false,
    insertComposerForForeground, copy
} = {}) {
    const stored = new Map(Object.entries(initial).map(([account, folders]) => [storagePrefix + account, structuredClone(folders)]));
    const commands = new Map();
    const dialogs = [];
    const writes = [];
    const replies = [];
    const favorites = new Map();
    const favoriteReads = [];
    const accountReads = [];
    const toasts = [];
    const menuActions = [];
    const pages = [];
    let activeAccount = firstAccount;
    let nativeAccount = firstAccount;
    let activeChannel = commandChannel;
    let accountSwitch;
    let unload;
    function enqueue(kind, sheet) {
        const deferred = Promise.withResolvers();
        dialogs.push({ kind, sheet, resolve: deferred.resolve });
        return deferred.promise;
    }

    const controller = registerSunbirdGifFolders({
        storage: {
            get: key => structuredClone(stored.get(key)),
            set(key, value) {
                stored.set(key, structuredClone(value));
                writes.push({ key, value: structuredClone(value) });
            }
        },
        commands: { register(command) { commands.set(command.name, command); } },
        ui: {
            ...((nativeCommands || nativeManager) && { currentPlace: () => ({ currentUserId: activeAccount, channelId: activeChannel }) }),
            chooseLocalFile,
            offerFileDownload,
            insertComposerForForeground,
            copy,
            choose: sheet => enqueue("choice", sheet),
            showSheet: sheet => enqueue("confirmation", sheet),
            toast: message => toasts.push(message),
            ...(nativeManager && {
                ...(nativeManager === "input" && { supportsRevocablePageInput: true }),
                ...(nativeClose && { supportsRevocablePageOnClose: true }),
                ...(nativeImages && { supportsPageImages: true }),
                openRevocablePage(spec) {
                    const page = { ...spec, revoked: false, revoke() { this.revoked = true; } };
                    pages.push(page);
                    return page;
                }
            }),
            ...(nativeMenu && {
                addGifAction(action) {
                    menuActions.push(action);
                    return () => { menuActions.splice(menuActions.indexOf(action), 1); };
                }
            })
        },
        onAccountSwitch(callback) { accountSwitch = callback; },
        onUnload(callback) { unload = callback; }
    }, {
        async me() {
            accountReads.push(nativeAccount);
            return { id: nativeAccount };
        },
        async favoriteGifs() {
            favoriteReads.push(nativeAccount);
            return favorites.get(nativeAccount) ?? [];
        }
    }, accountId => accountId === activeAccount);

    async function takeDialog(kind, title) {
        await setImmediate();
        const dialog = dialogs.shift();
        assert.ok(dialog, "expected a local dialog");
        assert.equal(dialog.kind, kind);
        assert.match(dialog.sheet.title, title);
        return dialog;
    }
    function select(dialog, option) {
        const index = dialog.sheet.options.findIndex(label => typeof option === "string" ? label === option : option.test(label));
        assert.notEqual(index, -1, "expected dialog option to be present");
        dialog.resolve(index);
    }

    function registry(account) {
        return structuredClone(stored.get(storagePrefix + account));
    }

    return {
        commands, controller, writes, replies, favoriteReads, accountReads, dialogs, takeDialog, select, unload, toasts, menuActions, pages,
        registry,
        folders(account) {
            const value = registry(account);
            return Array.isArray(value) ? value : value?.folders.map(({ name, selected }) => ({ name, selected }));
        },
        replaceFolders: (account, folders) => stored.set(storagePrefix + account, structuredClone(folders)),
        setFavorites: (account, rows) => favorites.set(account, rows),
        switchTo(account) {
            activeAccount = nativeAccount = account;
            accountSwitch(account);
        },
        setNativeAccount(account) { nativeAccount = account; },
        setActiveChannel(channel) { activeChannel = channel; },
        run(name, options = {}, accountId = nativeCommands ? null : activeAccount, channelId = nativeCommands ? commandChannel : undefined) {
            return commands.get(commandPrefix + name).execute("", {
                options, currentUserId: accountId, channelId, reply(message) { replies.push(message); return "fixture-reply"; }
            });
        },
        async choose(title, option) {
            const dialog = await takeDialog("choice", title);
            select(dialog, option);
            return dialog.sheet;
        }
    };
}

function managerInput(page, label) {
    const input = page.sections.find(section => section.type === "input" && section.label === label);
    assert.ok(input, `missing input ${label}`);
    return input;
}

function managerButton(page, label) {
    const button = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
    assert.ok(button, `missing button ${label}`);
    return button;
}

test("native settings create, select, rename, move and delete folders without dispatching commands", async () => {
    const favorite = gif(1);
    const tool = fixture({ [firstAccount]: [{ name: "Destination", selected: [] }] }, { nativeManager: "input" });
    tool.setFavorites(firstAccount, [favorite]);
    await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    const original = tool.pages.at(-1);
    const creation = managerInput(original, "Créer un dossier GIF");
    creation.onSubmit(" ".repeat(3));
    assert.equal(tool.writes.length, 0);
    creation.onSubmit(" E\u0301quipe ");
    await setImmediate();
    assert.equal(original.revoked, true);
    assert.equal(tool.folders(firstAccount)[1].name, "Équipe");
    const originalId = tool.registry(firstAccount).folders[1].id;
    creation.onSubmit("Ancien formulaire");
    await setImmediate();
    assert.equal(tool.writes.length, 1);

    managerButton(tool.pages.at(-1), "Équipe · 0 GIF").onPress();
    const details = tool.pages.at(-1);
    const rename = managerInput(details, "Renommer le dossier");
    assert.equal(rename.initial, "Équipe");
    rename.onSubmit("Soirée");
    await setImmediate();
    assert.equal(tool.pages.at(-1).title, "Soirée");
    assert.equal(tool.registry(firstAccount).folders[1].id, originalId);

    managerButton(tool.pages.at(-1), "Modifier la sélection").onPress();
    await tool.choose(/^Soirée .* Page 1$/, "tenor.com/view/gif-1");
    await tool.choose(/1 GIF sélectionnés/, "Enregistrer");
    await setImmediate();
    assert.deepEqual(tool.folders(firstAccount)[1].selected, [fingerprint(favorite)]);
    managerButton(tool.pages.at(-1), "Tous les dossiers").onPress();
    managerButton(tool.pages.at(-1), "Déplacer des GIF").onPress();
    await tool.choose(/^Dossier de départ$/, "Soirée · 1 GIF");
    await tool.choose(/^Dossier de destination$/, "Destination · 0 GIF");
    await tool.choose(/^Soirée .* Page 1$/, "tenor.com/view/gif-1");
    await tool.choose(/1 GIF sélectionnés/, "Vérifier le déplacement");
    const move = await tool.takeDialog("confirmation", /^Déplacer les GIF sélectionnés$/);
    assert.deepEqual(tool.folders(firstAccount)[1].selected, [fingerprint(favorite)]);
    tool.select(move, "Déplacer les GIF");
    await setImmediate();
    assert.deepEqual(tool.folders(firstAccount).map(folder => folder.selected), [[fingerprint(favorite)], []]);

    managerButton(tool.pages.at(-1), "Soirée · 0 GIF").onPress();
    managerButton(tool.pages.at(-1), "Supprimer le dossier").onPress();
    const deletion = await tool.takeDialog("confirmation", /^Soirée$/);
    tool.select(deletion, "Supprimer le dossier");
    await setImmediate();
    assert.deepEqual(tool.folders(firstAccount), [{ name: "Destination", selected: [fingerprint(favorite)] }]);
    assert.equal(tool.pages.at(-1).title, "Mes dossiers GIF");
    assert.deepEqual(tool.replies, []);
    assert.equal(tool.pages.slice(0, -1).every(page => page.revoked), true);
});

test("the native folder editor searches and previews actual favorites and persists only the confirmed local draft", async () => {
    const first = gif(1);
    const missing = gif(99);
    const picked = { ...gif(8), url: "https://tenor.com/view/f%C3%AAte-dossier?param=opaque", src: "https://media.tenor.com/fete.gif", format: 1 };
    const own = [{ name: "Dossier", selected: [fingerprint(first), fingerprint(missing)] }];
    const other = [{ name: "Autre", selected: [fingerprint(gif(98))] }];
    const tool = fixture({ [firstAccount]: own, [secondAccount]: other }, { nativeManager: "input", nativeClose: true, nativeImages: true });
    tool.setFavorites(firstAccount, [first, ...Array.from({ length: 6 }, (_value, index) => gif(index + 2)), picked]);
    await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    managerButton(tool.pages.at(-1), "Dossier · 2 GIF").onPress();
    managerButton(tool.pages.at(-1), "Modifier la sélection").onPress();
    await setImmediate();
    const old = tool.pages.at(-1);
    const labels = () => tool.pages.at(-1).sections.flatMap(section => (section.buttons ?? []).map(button => button.label));
    assert.ok(labels().includes("Retirer tenor.com/view/gif-1"));
    assert.ok(labels().includes("Retirer les GIF absents · 1"));
    assert.ok(!labels().includes("Enregistrer la sélection"));
    managerButton(old, "Page suivante").onPress();
    assert.ok(labels().includes("Sélectionner tenor.com/view/fête-dossier"));
    assert.doesNotMatch(JSON.stringify(tool.pages.at(-1)), /opaque/u);

    const search = managerInput(tool.pages.at(-1), "Rechercher parmi mes favoris");
    search.onSubmit("fete");
    assert.equal(managerInput(tool.pages.at(-1), "Rechercher parmi mes favoris").initial, "fete");
    assert.ok(!labels().includes("Sélectionner tenor.com/view/gif-7"));
    managerInput(tool.pages.at(-1), "Nom du dossier").onSubmit(" Soire\u0301e ");
    assert.equal(managerInput(tool.pages.at(-1), "Nom du dossier").initial, "Soirée");
    assert.equal(managerInput(tool.pages.at(-1), "Rechercher parmi mes favoris").initial, "fete");
    managerButton(tool.pages.at(-1), "Aperçu tenor.com/view/fête-dossier").onPress();
    assert.deepEqual(tool.pages.at(-1).sections[0], { type: "image", url: picked.src, width: 120, height: 80 });
    managerButton(tool.pages.at(-1), "Sélectionner ce GIF").onPress();
    assert.deepEqual(tool.favoriteReads, [firstAccount]);
    assert.deepEqual(tool.writes, []);
    assert.deepEqual(tool.folders(firstAccount), own);
    managerButton(tool.pages.at(-1), "Enregistrer le dossier").onPress();
    await setImmediate();
    assert.deepEqual(tool.favoriteReads, [firstAccount, firstAccount]);
    assert.equal(tool.writes.length, 1);
    assert.equal(tool.writes[0].key, storagePrefix + firstAccount);
    assert.deepEqual(tool.folders(firstAccount)[0], { name: "Soirée", selected: [fingerprint(first), fingerprint(missing), fingerprint(picked)] });
    assert.deepEqual(tool.folders(secondAccount), other);
    assert.equal(tool.pages.at(-1).title, "Soirée");
    old.onClose();
    assert.equal(tool.pages.at(-1).revoked, false);
});

test("native folder drafts discard name changes and reject duplicate names without changing GIF membership", async t => {
    for (const situation of ["cancel", "duplicate name"]) {
        await t.test(situation, async () => {
            const first = gif(1), other = gif(2);
            const own = [{ name: "Dossier", selected: [fingerprint(first)] }, { name: "Soirée", selected: [] }];
            const tool = fixture({ [firstAccount]: own }, { nativeManager: "input", nativeClose: true });
            tool.setFavorites(firstAccount, [first, other]);
            await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
            managerButton(tool.pages.at(-1), "Dossier · 1 GIF").onPress();
            managerButton(tool.pages.at(-1), "Modifier la sélection").onPress();
            await setImmediate();
            managerInput(tool.pages.at(-1), "Nom du dossier").onSubmit("soirée");
            managerButton(tool.pages.at(-1), "Sélectionner tenor.com/view/gif-2").onPress();
            managerButton(tool.pages.at(-1), situation === "cancel" ? "Annuler les modifications" : "Enregistrer le dossier").onPress();
            await setImmediate();
            assert.deepEqual(tool.folders(firstAccount), own);
            assert.deepEqual(tool.writes, []);
            if (situation === "duplicate name") assert.equal(tool.toasts.at(-1), "Un dossier porte déjà ce nom.");
        });
    }
});

test("native folder creation stages the initial GIF selection and saves it with the name", async t => {
    for (const situation of ["save", "cancel", "favorite removed", "duplicate name", "closed draft", "account changed"]) {
        await t.test(situation, async () => {
            const first = gif(1), other = gif(2);
            const otherFolders = [{ name: "Autre compte", selected: [fingerprint(first)] }];
            const tool = fixture({ [firstAccount]: [], [secondAccount]: otherFolders }, { nativeManager: "input", nativeClose: true });
            tool.setFavorites(firstAccount, [first, other]);
            await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
            managerButton(tool.pages.at(-1), "Créer un dossier avec des GIF").onPress();
            managerInput(tool.pages.at(-1), "Nom du nouveau dossier").onSubmit("  Choix du jour  ");
            await setImmediate();
            assert.equal(tool.pages.at(-1).title, "Nouveau dossier · Choix du jour");
            managerButton(tool.pages.at(-1), "Sélectionner tenor.com/view/gif-2").onPress();
            const draft = tool.pages.at(-1);
            assert.deepEqual(tool.writes, []);
            assert.deepEqual(tool.folders(firstAccount), []);

            if (situation === "cancel") managerButton(draft, "Annuler les modifications").onPress();
            if (situation === "favorite removed") tool.setFavorites(firstAccount, [first]);
            const competing = [{ name: "choix du jour", selected: [fingerprint(first)] }];
            if (situation === "duplicate name") tool.replaceFolders(firstAccount, competing);
            if (situation === "closed draft") draft.onClose();
            if (situation === "account changed") {
                tool.switchTo(secondAccount);
                tool.switchTo(firstAccount);
            }
            if (situation !== "cancel") managerButton(draft, "Créer le dossier").onPress();
            await setImmediate();
            if (situation === "save") {
                assert.equal(tool.pages.at(-1).title, "Choix du jour");
                assert.deepEqual(tool.favoriteReads, [firstAccount, firstAccount]);
                assert.equal(tool.writes.length, 1);
                assert.equal(tool.writes[0].key, storagePrefix + firstAccount);
                assert.deepEqual(tool.folders(firstAccount), [{ name: "Choix du jour", selected: [fingerprint(other)] }]);
            } else {
                assert.deepEqual(tool.writes, []);
                assert.deepEqual(tool.folders(firstAccount), situation === "duplicate name" ? competing : []);
            }
            assert.deepEqual(tool.folders(secondAccount), otherFolders);
        });
    }
});

test("the native folder draft can remove absent GIFs explicitly and discard or reject stale edits", async t => {
    for (const situation of ["remove absent", "favorite reappeared", "discard", "folder changed", "favorite removed", "preview changed", "account changed", "closed before save"]) {
        await t.test(situation, async () => {
            const first = gif(1), other = gif(2), missing = gif(99);
            const own = [{ name: "Dossier", selected: [fingerprint(first), fingerprint(missing)] }];
            const tool = fixture({ [firstAccount]: own }, { nativeManager: "input", nativeClose: true });
            tool.setFavorites(firstAccount, [first, other]);
            await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
            managerButton(tool.pages.at(-1), "Dossier · 2 GIF").onPress();
            managerButton(tool.pages.at(-1), "Modifier la sélection").onPress();
            await setImmediate();
            const edit = tool.pages.at(-1);
            if (situation === "remove absent" || situation === "favorite reappeared") managerButton(edit, "Retirer les GIF absents · 1").onPress();
            else managerButton(edit, "Sélectionner tenor.com/view/gif-2").onPress();
            const draft = tool.pages.at(-1);
            assert.deepEqual(tool.writes, []);
            if (situation === "discard") {
                managerButton(draft, "Annuler les modifications").onPress();
                assert.equal(tool.pages.at(-1).title, "Dossier");
                assert.deepEqual(tool.folders(firstAccount), own);
                return;
            }
            const changed = [{ name: "Nouveau nom", selected: own[0].selected }];
            if (situation === "folder changed") tool.replaceFolders(firstAccount, changed);
            if (situation === "favorite removed") tool.setFavorites(firstAccount, [first]);
            if (situation === "favorite reappeared") tool.setFavorites(firstAccount, [first, other, missing]);
            if (situation === "preview changed") tool.setFavorites(firstAccount, [first, { ...other, height: 160 }]);
            if (situation === "account changed") tool.switchTo(secondAccount);
            managerButton(draft, "Enregistrer la sélection").onPress();
            if (situation === "closed before save") draft.onClose();
            await setImmediate();
            if (situation === "remove absent") {
                assert.deepEqual(tool.folders(firstAccount)[0].selected, [fingerprint(first)]);
                assert.deepEqual(tool.favoriteReads, [firstAccount, firstAccount]);
            } else {
                assert.deepEqual(tool.writes, []);
                assert.deepEqual(tool.folders(firstAccount), situation === "folder changed" ? changed : own);
                assert.equal(tool.folders(secondAccount), undefined);
            }
        });
    }
});

test("native folder browsing filters current favorites before inserting a GIF once in the original draft", async () => {
    const first = { ...gif(1), url: "https://tenor.com/view/f%C3%AAte-dossier?param=opaque", src: "https://media.tenor.com/fete.gif", format: 1 };
    const favorites = [first, ...Array.from({ length: 6 }, (_value, index) => gif(index + 2))];
    const missing = gif(99);
    const outside = gif(88);
    const invalid = { ...gif(77), url: "https://cdn.discordapp.com/attachments/5/6/private.gif?ex=a&hm=secret" };
    const drafts = [];
    const tool = fixture({
        [firstAccount]: [{ name: "À partager", selected: [...favorites, missing, invalid].map(fingerprint) }]
    }, {
        nativeManager: "input", nativeClose: true, nativeImages: true,
        async insertComposerForForeground(options) {
            assert.equal(tool.pages.at(-1).revoked, true);
            drafts.push(options);
            return true;
        }
    });
    tool.setFavorites(firstAccount, [outside, ...favorites, invalid]);
    await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    managerButton(tool.pages.at(-1), "À partager · 9 GIF").onPress();
    assert.deepEqual(tool.favoriteReads, []);
    managerButton(tool.pages.at(-1), "Parcourir les GIF de ce dossier").onPress();
    await setImmediate();
    const firstPage = tool.pages.at(-1);
    const buttons = page => page.sections.flatMap(section => (section.buttons ?? []).map(button => button.label));
    assert.equal(firstPage.sections[0].text, "7 GIF dans vos favoris");
    assert.equal(buttons(firstPage).filter(label => /^\d+\. /u.test(label)).length, 6);
    assert.doesNotMatch(JSON.stringify(firstPage), /opaque|gif-88|gif-99|private\.gif|hm=secret/u);
    managerButton(firstPage, "Page suivante").onPress();
    assert.ok(buttons(tool.pages.at(-1)).includes("7. tenor.com/view/gif-7"));
    managerButton(tool.pages.at(-1), "Page précédente").onPress();
    managerInput(tool.pages.at(-1), "Rechercher dans ce dossier").onSubmit("fete");
    assert.equal(tool.pages.at(-1).sections[0].text, "1 GIF trouvé");
    managerButton(tool.pages.at(-1), "1. tenor.com/view/fête-dossier").onPress();
    const preview = tool.pages.at(-1);
    assert.deepEqual(preview.sections[0], { type: "image", url: first.src, width: 120, height: 80 });
    assert.deepEqual(drafts, []);
    const insert = managerButton(preview, "Ajouter au brouillon");
    insert.onPress();
    insert.onPress();
    await setImmediate();
    insert.onPress();
    await setImmediate();
    assert.deepEqual(drafts, [{ accountId: firstAccount, channelId: commandChannel, text: first.url + " " }]);
    assert.deepEqual(tool.writes, []);
    assert.deepEqual(tool.replies, []);
});

test("folder link and draft actions recheck the selected GIF, folder and conversation", async () => {
    const favorite = gif(1);
    const drafts = [], copied = [];
    const original = [{ name: "Favori", selected: [fingerprint(favorite)] }];
    const tool = fixture({ [firstAccount]: original }, {
        nativeManager: "input", nativeClose: true,
        async insertComposerForForeground(options) { drafts.push(options); return true; },
        copy(text) { copied.push(text); }
    });
    tool.setFavorites(firstAccount, [favorite]);
    async function openGif() {
        await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
        managerButton(tool.pages.at(-1), "Favori · 1 GIF").onPress();
        managerButton(tool.pages.at(-1), "Parcourir les GIF de ce dossier").onPress();
        await setImmediate();
        managerButton(tool.pages.at(-1), "1. tenor.com/view/gif-1").onPress();
        return tool.pages.at(-1);
    }

    const page = await openGif();
    assert.equal(page.sections[0].text, "Aperçu indisponible pour ce GIF.");
    tool.setFavorites(firstAccount, [{ ...favorite, width: 150 }]);
    managerButton(page, "Copier le lien").onPress();
    await setImmediate();
    assert.match(tool.toasts.at(-1), /Le dossier ou le favori a changé/u);
    assert.deepEqual(copied, []);
    tool.setFavorites(firstAccount, [favorite]);
    tool.replaceFolders(firstAccount, [{ name: "Favori", selected: [] }]);
    managerButton(page, "Ajouter au brouillon").onPress();
    await setImmediate();
    assert.deepEqual(drafts, []);
    tool.replaceFolders(firstAccount, original);
    tool.setActiveChannel("1290070000000000004");
    managerButton(page, "Ajouter au brouillon").onPress();
    await setImmediate();
    assert.match(tool.toasts.at(-1), /Le salon actif a changé/u);
    managerButton(page, "Copier le lien").onPress();
    await setImmediate();
    assert.deepEqual(copied, [favorite.url]);
    tool.switchTo(secondAccount);
    assert.equal(page.revoked, true);
    managerButton(page, "Copier le lien").onPress();
    await setImmediate();
    assert.deepEqual(drafts, []);
    assert.deepEqual(copied, [favorite.url]);
    assert.deepEqual(tool.writes, []);
});

test("exports one named folder in the Classic GifCollections format and round-trips its shareable favorites", async () => {
    const first = gif(1);
    const second = { ...gif(2), src: "https://gif.fxtwitter.com/tweet_video/example.webp", format: 1 };
    const missing = gif(3);
    const restricted = { ...gif(4), url: "https://cdn.discordapp.com/attachments/123/456/private.gif?ex=ab&is=cd&hm=secret" };
    const outside = gif(5);
    const offers = [];
    const folders = [
        { name: "À partager 🌙", selected: [fingerprint(first), fingerprint(second), fingerprint(missing), fingerprint(restricted)] },
        { name: "Autre dossier", selected: [fingerprint(outside)] }
    ];
    const tool = fixture({ [firstAccount]: folders }, { nativeManager: "input", nativeClose: true, offerFileDownload(file) {
        offers.push({ ...file, bytes: Uint8Array.from(file.data) });
        return Promise.resolve("saved");
    } });
    tool.setFavorites(firstAccount, [first, second, restricted, outside]);
    await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    managerButton(tool.pages.at(-1), "À partager 🌙 · 4 GIF").onPress();
    const page = tool.pages.at(-1);
    managerButton(page, "Exporter ce dossier GIF").onPress();
    const confirm = await tool.takeDialog("confirmation", /^Exporter ce dossier GIF$/);
    assert.match(confirm.sheet.text, /2 GIF du dossier/);
    assert.match(confirm.sheet.text, /2 GIF sont absents des favoris partageables/);
    assert.deepEqual(offers, []);
    tool.select(confirm, "Choisir où enregistrer");
    await setImmediate();
    assert.equal(offers.length, 1);
    const file = offers[0];
    assert.equal(file.filename, "gif-collections.json");
    const raw = Buffer.from(file.bytes).toString("utf8");
    const payload = JSON.parse(raw);
    assert.ok(payload.collections[0].gifs.every(gif => /^gc-item:[\w-]{43}$/.test(gif.id)));
    assert.deepEqual(payload, { collections: [{
        type: "Category", name: "gc:À partager 🌙", src: second.src, format: 1,
        gifs: [first, second].map((gif, index) => ({ id: payload.collections[0].gifs[index].id, ...gif }))
    }] });
    const reopened = readSunbirdGifFolderExport(file.bytes).selectFolder(0);
    assert.deepEqual(reopened, { name: "gc:À partager 🌙", gifs: [first, second], skipped: 0, duplicates: 0 });
    assert.doesNotMatch(raw, /private\.gif|hm=secret|Autre dossier/u);
    assert.ok(file.data.every(byte => byte === 0));
    assert.deepEqual(tool.writes, []);
    assert.equal(tool.pages.at(-1), page);
    assert.equal(tool.toasts.at(-1), "Dossier GIF exporté.");
});

test("backs up all folders and restores the Classic archive atomically with fresh folder identities", async () => {
    const first = gif(1);
    const second = gif(2);
    const unavailable = gif(3);
    const privateGif = { ...gif(4), url: "https://cdn.discordapp.com/attachments/5/6/private.gif?ex=a&hm=secret" };
    const offers = [];
    const source = fixture({
        [firstAccount]: [
            { name: "Favoris", selected: [fingerprint(first), fingerprint(second), fingerprint(privateGif), fingerprint(unavailable)] },
            { name: "gc:Favoris", selected: [fingerprint(first)] },
            { name: "Vide", selected: [] }
        ],
        [secondAccount]: [{ name: "Autre compte", selected: [] }]
    }, { nativeManager: "input", nativeClose: true, offerFileDownload(file) {
        offers.push({ ...file, snapshot: Uint8Array.from(file.data) });
        return Promise.resolve("saved");
    } });
    source.setFavorites(firstAccount, [second, first, privateGif]);
    await source.controller.manageFolders(firstAccount, () => true, message => source.toasts.push(message));
    managerButton(source.pages.at(-1), "Sauvegarder tous mes dossiers GIF").onPress();
    const approval = await source.takeDialog("confirmation", /^Sauvegarder tous mes dossiers GIF$/);
    assert.match(approval.sheet.text, /3 dossiers et 3 GIF/);
    assert.match(approval.sheet.text, /2 GIF sont absents des favoris partageables/);
    assert.deepEqual(offers, []);
    source.select(approval, "Choisir où enregistrer");
    await setImmediate();
    assert.equal(offers.length, 1);
    const archive = offers[0];
    assert.equal(archive.filename, "gif-collections.json");
    assert.ok(archive.data.every(byte => byte === 0));
    const raw = Buffer.from(archive.snapshot).toString("utf8");
    const collections = JSON.parse(raw).collections;
    assert.deepEqual(collections.map(folder => folder.name), ["gc:Favoris", "gc:gc:Favoris", "gc:Vide"]);
    assert.deepEqual(collections[0].gifs.map(row => row.url), [first.url, second.url]);
    const ids = collections.flatMap(folder => folder.gifs.map(row => row.id));
    assert.equal(ids.length, new Set(ids).size);
    assert.ok(ids.every(id => id.startsWith("gc-item:")));
    assert.deepEqual(collections[2].gifs, []);
    assert.match(collections[2].src, /^https:\/\/c\.tenor\.com\//);
    assert.ok(!raw.includes(unavailable.url));
    assert.doesNotMatch(raw, /hm=secret|Autre compte|1290070000000000001/u);
    assert.deepEqual(source.writes, []);

    const bytes = archive.snapshot;
    const foreignFolders = [{ name: "Autre compte", selected: [fingerprint(second)] }];
    const destination = fixture({
        [firstAccount]: { version: 1, nextId: 7, folders: [{ id: "f4", name: "Favoris", selected: [fingerprint(first)] }] },
        [secondAccount]: foreignFolders
    }, { nativeManager: "input", nativeClose: true, async chooseLocalFile(options) {
        assert.deepEqual(options, { maxBytes: maxSunbirdGifFolderRestoreBytes });
        return bytes;
    } });
    destination.setFavorites(firstAccount, [first]);
    const oldShare = destination.controller.resumeAutomaticSharing(firstAccount, "f4");
    assert.ok(oldShare);
    await destination.controller.manageFolders(firstAccount, () => true, message => destination.toasts.push(message));
    managerButton(destination.pages.at(-1), "Restaurer mes dossiers GIF").onPress();
    const review = await destination.takeDialog("confirmation", /^Restaurer mes dossiers GIF$/);
    assert.match(review.sheet.text, /locaux \(1\).*fichier \(3\)/);
    assert.match(review.sheet.text, /Favoris · 1 GIF\ngc:Favoris · 1 GIF\nVide · 0 GIF/);
    assert.match(review.sheet.text, /1 GIF absent/);
    assert.ok(bytes.every(byte => byte === 0));
    assert.deepEqual(destination.writes, []);
    destination.select(review, "Remplacer mes dossiers");
    await setImmediate();
    assert.deepEqual(destination.registry(firstAccount), { version: 1, nextId: 10, folders: [
        { id: "f7", name: "Favoris", selected: [fingerprint(first)] },
        { id: "f8", name: "gc:Favoris", selected: [fingerprint(first)] },
        { id: "f9", name: "Vide", selected: [] }
    ] });
    assert.deepEqual(destination.registry(secondAccount), foreignFolders);
    assert.equal(destination.writes.length, 1);
    assert.throws(() => oldShare.select([first]), SunbirdGifFolderRemovedError);
});

function classicBackup(folders, accountId = firstAccount) {
    return Buffer.from(JSON.stringify({ dataStore: [
        ["midnightcord-gif-folders-v1:" + accountId, { version: 1, folders, bindings: [{ teamName: "Ancienne team", folderId: "classic-id", scope: "fixture" }] }],
        ["midnightcord_cloud_key", "not part of folder migration"]
    ] }));
}

test("adds native folders from a Classic DataStore export while preserving existing folders and absent favorite membership", async () => {
    const visible = gif(1), missing = gif(2);
    const old = { id: "f1", name: "Dossier", selected: [fingerprint(visible)] };
    const archive = classicBackup([
        { id: "classic-id", name: "Dossier", urls: [missing.url, visible.url, "https://cdn.discordapp.com/attachments/42/43/demo.gif?hm=fixture"] },
        { id: "classic-empty", name: "gc:Vide", urls: [] }
    ]);
    const otherAccount = [{ name: "Compte étranger", selected: [fingerprint(visible)] }];
    const tool = fixture({ [firstAccount]: { version: 1, nextId: 2, folders: [old] }, [secondAccount]: otherAccount }, {
        nativeManager: "input", nativeClose: true,
        async chooseLocalFile(options) {
            assert.deepEqual(options, { maxBytes: maxSunbirdGifFolderRestoreBytes });
            return archive;
        }
    });
    tool.setFavorites(firstAccount, [visible]);
    const existing = tool.controller.resumeAutomaticSharing(firstAccount, "f1");
    await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    managerButton(tool.pages.at(-1), "Restaurer mes dossiers GIF").onPress();
    const review = await tool.takeDialog("confirmation", /^Importer mes dossiers GIF Classic$/u);
    assert.match(review.sheet.text, /Dossier \(2\) · 2 GIF\ngc:Vide · 0 GIF/u);
    assert.match(review.sheet.text, /1 GIF absent/u);
    assert.match(review.sheet.text, /1 lien en double ou non partageable/u);
    assert.doesNotMatch(review.sheet.text, /Ancienne team|fixture|not part of/u);
    assert.ok(archive.every(byte => byte === 0));
    assert.deepEqual(tool.writes, []);
    tool.select(review, "Importer mes dossiers");
    await setImmediate();
    assert.deepEqual(tool.registry(firstAccount), { version: 1, nextId: 4, folders: [old,
        { id: "f2", name: "Dossier (2)", selected: [fingerprint(missing), fingerprint(visible)] },
        { id: "f3", name: "gc:Vide", selected: [] }
    ] });
    assert.deepEqual(tool.registry(secondAccount), otherAccount);
    assert.equal(tool.writes.length, 1);
    assert.deepEqual(existing.select([visible, missing]), [visible]);
    const migrated = tool.controller.resumeAutomaticSharing(firstAccount, "f2");
    assert.deepEqual(migrated.select([visible]), [visible]);
    assert.deepEqual(migrated.select([visible, missing]), [visible, missing]);
});

test("Classic folder migration requires the same account and registry through confirmation", async t => {
    for (const situation of ["foreign archive", "cancel", "local edit", "dismiss", "switch account", "favorites temporarily unavailable"]) await t.test(situation, async () => {
        const member = gif(1);
        const bytes = classicBackup([{ id: "classic-id", name: "Import", urls: [member.url] }], situation === "foreign archive" ? secondAccount : firstAccount);
        const old = [{ name: "Ancien", selected: [] }];
        const tool = fixture({ [firstAccount]: old }, { nativeManager: "input", nativeClose: true, async chooseLocalFile() { return bytes; } });
        if (situation === "favorites temporarily unavailable") tool.setFavorites(firstAccount, { unavailable: true });
        await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
        managerButton(tool.pages.at(-1), "Restaurer mes dossiers GIF").onPress();
        if (situation === "foreign archive") {
            await setImmediate();
            assert.match(tool.toasts.at(-1), /du compte Discord actif/u);
            assert.deepEqual(tool.dialogs, []);
        } else {
            const review = await tool.takeDialog("confirmation", /Importer mes dossiers GIF Classic/u);
            if (situation === "local edit") tool.replaceFolders(firstAccount, [{ name: "Modification", selected: [] }]);
            if (situation === "dismiss") tool.pages.at(-1).onClose();
            if (situation === "switch account") tool.switchTo(secondAccount);
            if (situation === "favorites temporarily unavailable") assert.match(review.sheet.text, /quand ils figureront dans vos favoris Discord/u);
            tool.select(review, situation === "cancel" ? "Annuler" : "Importer mes dossiers");
            await setImmediate();
        }
        assert.ok(bytes.every(byte => byte === 0));
        assert.equal(tool.writes.length, situation === "favorites temporarily unavailable" ? 1 : 0);
        if (situation === "favorites temporarily unavailable") assert.deepEqual(tool.folders(firstAccount)[1].selected, [fingerprint(member)]);
        else assert.deepEqual(tool.folders(firstAccount), situation === "local edit" ? [{ name: "Modification", selected: [] }] : old);
        assert.equal(tool.folders(secondAccount), undefined);
    });
});

test("never restores the backup after cancellation, account ABA, dismissal or intervening edits", async t => {
    const favorite = gif(1);
    const initial = [{ name: "Dossier actif", selected: [] }];
    for (const reason of ["cancel", "dismiss", "account", "favorites", "folder"]) await t.test(reason, async () => {
        const { data } = exportFile({ name: "gc:Archive", gifs: [favorite] });
        const tool = fixture({ [firstAccount]: initial }, {
            nativeManager: "input", nativeClose: true, chooseLocalFile: async () => data
        });
        tool.setFavorites(firstAccount, [favorite]);
        await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
        managerButton(tool.pages.at(-1), "Restaurer mes dossiers GIF").onPress();
        const review = await tool.takeDialog("confirmation", /^Restaurer mes dossiers GIF$/);
        assert.ok(data.every(byte => byte === 0));
        if (reason === "dismiss") tool.pages.at(-1).onClose();
        if (reason === "account") { tool.switchTo(secondAccount); tool.switchTo(firstAccount); }
        if (reason === "favorites") tool.setFavorites(firstAccount, []);
        if (reason === "folder") tool.replaceFolders(firstAccount, [{ name: "Autre dossier", selected: [] }]);
        tool.select(review, reason === "cancel" ? "Annuler" : "Remplacer mes dossiers");
        await setImmediate();
        assert.deepEqual(tool.writes, [], reason);
    });
});

test("rejects duplicate names after Classic prefix removal and files over the local folder cap", async () => {
    for (const names of [["gc:Duplicata", "duplicata"], Array.from({ length: 33 }, (_, index) => "Dossier " + index)]) {
        const { data } = exportFile(...names.map(name => ({ name, gifs: [] })));
        const tool = fixture({ [firstAccount]: [{ name: "Conservé", selected: [] }] }, {
            nativeManager: "input", chooseLocalFile: async () => data
        });
        await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
        managerButton(tool.pages.at(-1), "Restaurer mes dossiers GIF").onPress();
        await setImmediate();
        assert.ok(data.every(byte => byte === 0));
        assert.deepEqual(tool.writes, []);
        assert.deepEqual(tool.dialogs, []);
        assert.match(tool.toasts.at(-1), /nom de dossier invalide ou utilisé plusieurs fois|limite de 32 dossiers GIF/);
    }
});

test("rechecks the whole collection before saving a bulk backup", async () => {
    const first = { name: "Première", selected: [fingerprint(gif(1))] };
    const second = { name: "Deuxième", selected: [] };
    const tool = fixture({ [firstAccount]: [first, second] }, {
        nativeManager: "input", nativeClose: true,
        offerFileDownload() { assert.fail("the stale backup opened a save dialog"); }
    });
    tool.setFavorites(firstAccount, [gif(1)]);
    await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    managerButton(tool.pages.at(-1), "Sauvegarder tous mes dossiers GIF").onPress();
    const review = await tool.takeDialog("confirmation", /^Sauvegarder tous mes dossiers GIF$/);
    tool.replaceFolders(firstAccount, [first, { ...second, name: "Renommée" }]);
    tool.select(review, "Choisir où enregistrer");
    await setImmediate();
    assert.deepEqual(tool.writes, []);
    assert.match(tool.toasts.at(-1), /ont changé/);
});

test("an empty Classic archive clears local folders only after an explicit replacement confirmation", async () => {
    const tool = fixture({ [firstAccount]: [{ name: "À conserver avant confirmation", selected: [] }] }, {
        nativeManager: "input", nativeClose: true, chooseLocalFile: async () => exportFile().data
    });
    await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    managerButton(tool.pages.at(-1), "Restaurer mes dossiers GIF").onPress();
    const review = await tool.takeDialog("confirmation", /^Restaurer mes dossiers GIF$/);
    assert.match(review.sheet.text, /Ce fichier ne contient aucun dossier/);
    assert.deepEqual(tool.writes, []);
    tool.select(review, "Remplacer mes dossiers");
    await setImmediate();
    assert.deepEqual(tool.folders(firstAccount), []);
    assert.deepEqual(tool.favoriteReads, []);
    assert.equal(tool.writes.length, 1);
});

test("the export uses a confirmed snapshot and never saves after dismissal, account ABA, or a favorite or folder change", async () => {
    const favorite = gif(1);
    const folders = [{ name: "Dossier", selected: [fingerprint(favorite)] }];
    for (const reason of ["cancel", "dismiss", "account", "favorite", "folder"]) {
        const tool = fixture({ [firstAccount]: folders }, { nativeManager: "input", nativeClose: true,
            offerFileDownload() { assert.fail("stale export opened a file picker: " + reason); } });
        tool.setFavorites(firstAccount, [favorite]);
        await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
        managerButton(tool.pages.at(-1), "Dossier · 1 GIF").onPress();
        const page = tool.pages.at(-1);
        managerButton(page, "Exporter ce dossier GIF").onPress();
        const confirm = await tool.takeDialog("confirmation", /^Exporter ce dossier GIF$/);
        if (reason === "dismiss") page.onClose();
        if (reason === "account") { tool.switchTo(secondAccount); tool.switchTo(firstAccount); }
        if (reason === "favorite") tool.setFavorites(firstAccount, [{ ...favorite, width: 121 }]);
        if (reason === "folder") tool.replaceFolders(firstAccount, [{ ...folders[0], name: "Nom modifié" }]);
        tool.select(confirm, reason === "cancel" ? "Annuler" : "Choisir où enregistrer");
        await setImmediate();
        assert.deepEqual(tool.writes, [], reason);
        if (reason === "favorite" || reason === "folder") assert.match(tool.toasts.at(-1), /ont changé/, reason);
        else assert.deepEqual(tool.toasts, [], reason);
        if (reason === "dismiss" || reason === "account") assert.equal(page.revoked, true, reason);
    }
});

test("keeps a single native save dialog and discards a stale completion across account changes", async () => {
    const favorite = gif(1);
    const folders = [{ name: "Dossier", selected: [fingerprint(favorite)] }];
    const offers = [];
    const tool = fixture({ [firstAccount]: folders }, { nativeManager: "input", nativeClose: true, offerFileDownload(file) {
        const { promise, resolve } = Promise.withResolvers();
        offers.push({ file, resolve });
        return promise;
    } });
    tool.setFavorites(firstAccount, [favorite]);
    const open = async () => {
        await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
        managerButton(tool.pages.at(-1), "Dossier · 1 GIF").onPress();
    };
    const exportSelected = () => managerButton(tool.pages.at(-1), "Exporter ce dossier GIF").onPress();
    async function approve() {
        const choice = await tool.takeDialog("confirmation", /^Exporter ce dossier GIF$/);
        tool.select(choice, "Choisir où enregistrer");
        await setImmediate();
    }
    await open();
    exportSelected();
    await approve();
    assert.equal(offers.length, 1);
    tool.switchTo(secondAccount);
    tool.switchTo(firstAccount);
    await open();
    exportSelected();
    await setImmediate();
    assert.equal(offers.length, 1);
    assert.deepEqual(tool.dialogs, []);
    assert.match(tool.toasts.at(-1), /déjà en cours/);
    offers[0].resolve("saved");
    await setImmediate();
    assert.ok(offers[0].file.data.every(byte => byte === 0));
    assert.equal(tool.toasts.includes("Dossier GIF exporté."), false);
    exportSelected();
    await approve();
    offers[1].resolve("exists");
    await setImmediate();
    assert.match(tool.toasts.at(-1), /existe déjà/);
    assert.ok(offers[1].file.data.every(byte => byte === 0));
});

test("keeps the normal folder manager on hosts without a save picker and blocks exports over the import limit", async () => {
    const favorite = gif(1);
    const initial = { [firstAccount]: [{ name: "Dossier", selected: [fingerprint(favorite)] }] };
    const legacy = fixture(initial, { nativeManager: "input" });
    await legacy.controller.manageFolders(firstAccount, () => true, message => legacy.toasts.push(message));
    managerButton(legacy.pages.at(-1), "Dossier · 1 GIF").onPress();
    const buttons = legacy.pages.at(-1).sections.flatMap(section => section.buttons ?? []);
    assert.equal(buttons.some(button => button.label === "Exporter ce dossier GIF"), false);
    assert.ok(buttons.some(button => button.label === "Modifier la sélection"));

    const favorites = Array.from({ length: 600 }, (_, index) => gif(index, "?media=" + "a".repeat(1950)));
    const large = fixture({ [firstAccount]: [{ name: "Grand dossier", selected: favorites.map(fingerprint) }] }, {
        nativeManager: "input", offerFileDownload() { assert.fail("file picker opened for an oversized export"); }
    });
    large.setFavorites(firstAccount, favorites);
    await large.controller.manageFolders(firstAccount, () => true, message => large.toasts.push(message));
    managerButton(large.pages.at(-1), "Grand dossier · 600 GIF").onPress();
    managerButton(large.pages.at(-1), "Exporter ce dossier GIF").onPress();
    await setImmediate();
    assert.deepEqual(large.dialogs, []);
    assert.match(large.toasts.at(-1), /1 Mio/);
});

test("folder manager loses its callbacks on parent revocation and account switch", async () => {
    const folders = [{ name: "Dossier privé", selected: [] }];
    const tool = fixture({ [firstAccount]: folders }, { nativeManager: "input" });
    const open = () => tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    await open();
    const original = tool.pages.at(-1);
    managerButton(original, "Dossier privé · 0 GIF").onPress();
    const old = tool.pages.at(-1);
    managerButton(old, "Supprimer le dossier").onPress();
    const deletion = await tool.takeDialog("confirmation", /^Dossier privé$/);
    tool.controller.revokeManagement();
    assert.equal(old.revoked, true);
    tool.select(deletion, "Supprimer le dossier");
    managerInput(old, "Renommer le dossier").onSubmit("Ancien formulaire");
    await setImmediate();
    assert.deepEqual(tool.writes, []);
    assert.deepEqual(tool.folders(firstAccount), folders);

    await open();
    const first = tool.pages.at(-1);
    tool.switchTo(secondAccount);
    assert.equal(first.revoked, true);
    managerInput(first, "Créer un dossier GIF").onSubmit("Autre compte");
    await open();
    assert.equal(tool.pages.at(-1), first);
    assert.deepEqual(tool.writes, []);
    assert.equal(tool.registry(secondAccount), undefined);
});

test("native folder pages without inline input still offer selection and deletion", async () => {
    const tool = fixture({ [firstAccount]: [{ name: "Dossier", selected: [] }] }, { nativeManager: "buttons" });
    await tool.controller.manageFolders(firstAccount, () => true, message => tool.toasts.push(message));
    const list = tool.pages.at(-1);
    assert.equal(list.sections.some(section => section.type === "input"), false);
    managerButton(list, "Dossier · 0 GIF").onPress();
    const details = tool.pages.at(-1);
    assert.equal(details.sections.some(section => section.type === "input"), false);
    assert.ok(managerButton(details, "Modifier la sélection"));
    assert.ok(managerButton(details, "Supprimer le dossier"));
    tool.unload();
    assert.equal(details.revoked, true);
});

const recoveryTeamId = "H".repeat(22);

function previousSharing(gifs, changes = {}) {
    return Object.freeze({ teamId: recoveryTeamId, mode: "manual", revision: 12, skipped: 0, gifs: Object.freeze(gifs), ...changes });
}

function recover(result, read, current = () => true) {
    return result.controller.restorePublished(firstAccount, current,
        { teamId: recoveryTeamId, suggestedName: "GIF de ma team", read }, text => result.replies.push(text));
}

test("recovers every eligible published reference in order after an exact revision re-read", async () => {
    const already = { name: "GIF de ma team", selected: [fingerprint(gif(4))] };
    const result = fixture({ [firstAccount]: [already] });
    result.setFavorites(firstAccount, [gif(1), gif(4), gif(3)]);
    const privateRow = { ...gif(5), url: "https://cdn.discordapp.com/attachments/42/43/demo.gif?hm=fixture" };
    const readCollection = previousSharing([gif(3), gif(1), privateRow, gif(2), gif(1)], { skipped: 2 });
    let reads = 0;
    const pending = recover(result, async () => { reads++; return readCollection; });
    const review = await result.takeDialog("confirmation", /^GIF de ma team \(2\)$/);
    assert.match(review.sheet.text, /3 GIF publiés/);
    assert.match(review.sheet.text, /2 GIF déjà dans vos favoris/);
    assert.match(review.sheet.text, /1 GIF absent sera visible quand il figurera dans vos favoris Discord/);
    assert.match(review.sheet.text, /4 liens en double ou non partageables seront ignorés/);
    assert.ok(!review.sheet.text.includes("https://"));
    assert.equal(reads, 1);
    assert.deepEqual(result.writes, []);
    result.select(review, "Créer le dossier");
    await pending;
    assert.equal(reads, 2);
    assert.deepEqual(result.favoriteReads, [firstAccount]);
    assert.deepEqual(result.folders(firstAccount), [
        already,
        { name: "GIF de ma team (2)", selected: [fingerprint(gif(3)), fingerprint(gif(1)), fingerprint(gif(2))] }
    ]);
    assert.doesNotMatch(JSON.stringify(result.writes), /https:|fixture/);
    assert.equal(result.writes.length, 1);
    assert.match(result.replies.at(-1), /Dossier créé/);
});

test("recovery suppresses writes if the team, publication or local folder registry changes after review", async () => {
    for (const changed of ["wrong team", "new revision", "different URLs", "local folders"]) {
        const result = fixture();
        result.setFavorites(firstAccount, [gif(1), gif(2)]);
        const before = previousSharing([gif(1)]);
        let reads = 0;
        const pending = recover(result, async () => {
            if (++reads === 1) return before;
            if (changed === "wrong team") return previousSharing([gif(1)], { teamId: "I".repeat(22) });
            if (changed === "new revision") return previousSharing([gif(1)], { revision: 13 });
            if (changed === "different URLs") return previousSharing([gif(2)]);
            result.replaceFolders(firstAccount, [{ name: "Un autre dossier", selected: [fingerprint(gif(2))] }]);
            return before;
        });
        const review = await result.takeDialog("confirmation", /^GIF de ma team$/);
        result.select(review, "Créer le dossier");
        await pending;
        assert.equal(reads, 2);
        assert.deepEqual(result.writes, []);
        assert.match(result.replies.at(-1), /a changé|ont changé/);
    }
});

test("recovery cancels on explicit cancellation, view loss, or account switches across the second GET", async () => {
    for (const interrupted of ["cancel", "view", "account", "native account"]) {
        const result = fixture();
        result.setFavorites(firstAccount, [gif(1)]);
        const before = previousSharing([gif(1)]);
        const secondReadStarted = Promise.withResolvers();
        const secondRead = Promise.withResolvers();
        let reads = 0;
        let isCurrent = true;
        const pending = recover(result, async () => {
            if (++reads === 1) return before;
            secondReadStarted.resolve();
            return secondRead.promise;
        }, () => isCurrent);
        const review = await result.takeDialog("confirmation", /^GIF de ma team$/);
        if (interrupted === "view") isCurrent = false;
        result.select(review, interrupted === "cancel" ? "Annuler" : "Créer le dossier");
        if (interrupted === "account") {
            await secondReadStarted.promise;
            result.switchTo(secondAccount);
            result.switchTo(firstAccount);
            secondRead.resolve(before);
        }
        if (interrupted === "native account") {
            await secondReadStarted.promise;
            result.setNativeAccount(secondAccount);
            secondRead.resolve(before);
        }
        await pending;
        assert.equal(reads, interrupted.endsWith("account") ? 2 : 1);
        assert.deepEqual(result.favoriteReads, [firstAccount]);
        assert.deepEqual(result.writes, []);
        assert.deepEqual(result.replies, []);
    }
});

test("recovery never creates a folder for disabled publishing", async () => {
    const result = fixture();
    result.setFavorites(firstAccount, [gif(1)]);
    await recover(result, async () => previousSharing([], { mode: "off" }));
    assert.match(result.replies.at(-1), /aucun GIF publié/);
    assert.deepEqual(result.favoriteReads, []);
    assert.deepEqual(result.dialogs, []);
    assert.deepEqual(result.writes, []);
});

test("recovery keeps absent favorites when the picker is empty, temporarily unreadable, or changes during review", async t => {
    for (const situation of ["empty", "unreadable", "changed"]) await t.test(situation, async () => {
        const result = fixture();
        const recovered = gif(2);
        result.setFavorites(firstAccount, situation === "unreadable" ? { unavailable: true } : situation === "changed" ? [recovered] : []);
        const pending = recover(result, async () => previousSharing([recovered]));
        const review = await result.takeDialog("confirmation", /^GIF de ma team$/);
        if (situation === "unreadable") assert.match(review.sheet.text, /quand ils figureront dans vos favoris Discord/);
        else if (situation === "changed") {
            assert.match(review.sheet.text, /1 GIF déjà dans vos favoris Discord/);
            result.setFavorites(firstAccount, []);
        } else assert.match(review.sheet.text, /1 GIF absent sera visible/);
        result.select(review, "Créer le dossier");
        await pending;
        const [folder] = result.registry(firstAccount).folders;
        assert.deepEqual(folder.selected, [fingerprint(recovered)]);
        assert.deepEqual(result.favoriteReads, [firstAccount]);
        const source = result.controller.resumeAutomaticSharing(firstAccount, folder.id);
        assert.deepEqual(source.select([gif(1)]), []);
        assert.deepEqual(source.select([gif(1), recovered]), [recovered]);
        assert.equal(result.folders(secondAccount), undefined);
    });
});

function moveRegistry(source, destination) {
    return {
        version: 1, nextId: 3,
        folders: [
            { id: "f1", name: "Départ", selected: source.map(number => fingerprint(gif(number))) },
            { id: "f2", name: "Destination", selected: destination.map(number => fingerprint(gif(number))) }
        ]
    };
}

async function openMove(result) {
    const pending = result.run("deplacer");
    await result.choose(/^Dossier de départ$/, /^Départ ·/);
    const destination = await result.choose(/^Dossier de destination$/, /^Destination ·/);
    assert.ok(!destination.options.some(label => label.startsWith("Départ")));
    return { pending };
}

test("native batch move selects across pages and saves only both involved folders in one account and write", async () => {
    const pickedOrder = Array.from({ length: 28 }, (_, index) => 28 - index);
    const own = moveRegistry([...pickedOrder, 99], [200, 28]);
    const other = moveRegistry([501], [502]);
    const result = fixture({ [firstAccount]: own, [secondAccount]: other }, { nativeCommands: true });
    result.setFavorites(firstAccount, Array.from({ length: 28 }, (_, index) => gif(index + 1)));
    const { pending } = await openMove(result);
    await result.choose(/Page 1$/, "Sélectionner toute la page");
    await result.choose(/24 GIF sélectionnés · Page 1$/, "Désélectionner toute la page");
    await result.choose(/0 GIF sélectionnés · Page 1$/, "Page suivante");
    await result.choose(/Page 2$/, "Sélectionner toute la page");
    await result.choose(/4 GIF sélectionnés · Page 2$/, "Page précédente");
    await result.choose(/Page 1$/, "tenor.com/view/gif-27");
    await result.choose(/Page 1$/, "tenor.com/view/gif-28");
    await result.choose(/6 GIF sélectionnés · Page 1$/, "Vérifier le déplacement");
    const review = await result.takeDialog("confirmation", /^Déplacer les GIF sélectionnés$/);
    assert.match(review.sheet.text, /6 GIF seront déplacés de « Départ » vers « Destination »/);
    assert.match(review.sheet.text, /1 GIF déjà dans la destination/);
    assert.deepEqual(result.writes, []);
    result.select(review, "Déplacer les GIF");
    await pending;

    const moved = new Set([28, 27, 4, 3, 2, 1]);
    assert.deepEqual(result.registry(firstAccount), moveRegistry([...pickedOrder.filter(id => !moved.has(id)), 99], [200, 28, 27, 4, 3, 2, 1]));
    assert.deepEqual(result.registry(secondAccount), other);
    assert.equal(result.writes.length, 1);
    assert.deepEqual(result.favoriteReads, [firstAccount, firstAccount]);
});

test("native batch move stops on cancel, account generation, changed destination, or a removed favorite", async () => {
    for (const situation of ["cancel", "account", "destination", "favorite"]) {
        const start = moveRegistry([1, 2], []);
        const result = fixture({ [firstAccount]: start });
        result.setFavorites(firstAccount, [gif(1), gif(2)]);
        const { pending } = await openMove(result);
        await result.choose(/Page 1$/, "tenor.com/view/gif-1");
        await result.choose(/Page 1$/, "Vérifier le déplacement");
        const review = await result.takeDialog("confirmation", /^Déplacer les GIF sélectionnés$/);
        if (situation === "account") {
            result.switchTo(secondAccount);
            result.switchTo(firstAccount);
        }
        const expected = situation === "destination" ? moveRegistry([1, 2], [3]) : start;
        if (situation === "destination") result.replaceFolders(firstAccount, expected);
        if (situation === "favorite") result.setFavorites(firstAccount, [gif(2)]);
        result.select(review, situation === "cancel" ? "Annuler" : "Déplacer les GIF");
        await pending;
        assert.deepEqual(result.writes, []);
        assert.deepEqual(result.registry(firstAccount), expected);
    }
});

test("a full destination rejects new entries before commit but accepts moving an entry it already contains", async () => {
    const destination = Array.from({ length: 1_000 }, (_, i) => 1000 + i);
    const result = fixture({ [firstAccount]: moveRegistry([1, 1000], destination) });
    result.setFavorites(firstAccount, [gif(1), gif(1000)]);
    const { pending } = await openMove(result);
    await result.choose(/Page 1$/, "Sélectionner toute la page");
    await result.choose(/Page 1$/, "Vérifier le déplacement");
    const capacity = await result.takeDialog("confirmation", /^Destination$/);
    assert.match(capacity.sheet.text, /limite de 1 000 GIF/);
    assert.deepEqual(result.writes, []);
    result.select(capacity, "Revenir à la sélection");
    await result.choose(/Page 1$/, "Désélectionner toute la page");
    await result.choose(/Page 1$/, "tenor.com/view/gif-1000");
    await result.choose(/Page 1$/, "Vérifier le déplacement");
    const review = await result.takeDialog("confirmation", /^Déplacer les GIF sélectionnés$/);
    result.select(review, "Déplacer les GIF");
    await pending;
    assert.deepEqual(result.registry(firstAccount), moveRegistry([1], destination));
    assert.equal(result.writes.length, 1);
});

test("native folder commands accept a null command account only on the confirmed foreground channel", async () => {
    const f = fixture({}, { nativeCommands: true });
    const nameOption = f.commands.get(commandPrefix + "creer").options[0];
    assert.deepEqual([nameOption.name, nameOption.type, nameOption.required], ["nom", "text", true]);
    assert.deepEqual(f.commands.get(commandPrefix + "renommer").options.map(({ name, type }) => [name, type]),
        [["nom", "text"], ["nouveau", "text"]]);
    await f.run("creer", { nom: "Compte contradictoire" }, secondAccount);
    await f.run("creer", { nom: "Salon contradictoire" }, null, "1290070000000000004");
    assert.deepEqual(f.accountReads, []);
    assert.deepEqual(f.writes, []);

    await f.run("creer", { nom: "Mes GIF" });
    assert.deepEqual(f.folders(firstAccount), [{ name: "Mes GIF", selected: [] }]);
    assert.equal(f.writes.length, 1);

    const removal = f.run("supprimer", { nom: "Mes GIF" });
    const decision = await f.takeDialog("confirmation", /^Mes GIF$/);
    f.setActiveChannel("1290070000000000004");
    f.select(decision, "Supprimer le dossier");
    await removal;
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.folders(firstAccount), [{ name: "Mes GIF", selected: [] }]);
});

test("imports one Classic collection as a reusable local folder with only existing native favorites", async () => {
    const first = gif(1);
    const second = gif(2);
    const missing = gif(3, "?tag=private-fixture");
    const signed = { ...gif(4), url: "https://cdn.discordapp.com/attachments/1/2/img.webp?hm=fixture-signed" };
    const file = exportFile(
        { name: "Autre dossier", gifs: [gif(5)] },
        { name: "Collection Classic", gifs: [second, missing, first, second, signed] }
    );
    const f = fixture({ [firstAccount]: [{ name: "Déjà présent", selected: [] }] });
    f.setFavorites(firstAccount, [first, second, gif(5)]);
    assert.deepEqual(f.commands.get(commandPrefix + "importer").options.map(({ name, type, required }) => [name, type, required]),
        [["fichier", "attachment", true], ["nom", "text", false]]);

    const pending = f.run("importer", { fichier: file, nom: "Mes GIF importés" });
    const choosing = await f.takeDialog("choice", /Dossier GifCollections à importer/);
    assert.deepEqual(f.favoriteReads, []);
    f.select(choosing, /^Collection Classic/);
    const confirmation = await f.takeDialog("confirmation", /^Mes GIF importés$/);
    assert.match(confirmation.sheet.text, /2 GIF déjà dans vos favoris Discord/);
    assert.match(confirmation.sheet.text, /2 GIF absents ou non partageables/);
    assert.doesNotMatch(confirmation.sheet.text, /https|private-fixture|fixture-signed/);
    assert.deepEqual(f.writes, []);
    f.select(confirmation, "Créer le dossier");
    await pending;

    assert.deepEqual(f.folders(firstAccount), [
        { name: "Déjà présent", selected: [] },
        { name: "Mes GIF importés", selected: [fingerprint(second), fingerprint(first)] }
    ]);
    assert.deepEqual(f.favoriteReads, [firstAccount, firstAccount]);
    assert.equal(f.writes.length, 1);
    assert.doesNotMatch(JSON.stringify(f.writes), /https|private-fixture|fixture-signed/);
    assert.equal(f.registry(secondAccount), undefined);
    assert.match(f.replies.at(-1), /Dossier importé · 2 GIF/);
    assert.ok(file.data.some(byte => byte !== 0), "the command does not own its attached bytes");
    const imported = f.registry(firstAccount).folders.at(-1);
    assert.deepEqual(f.controller.resumeAutomaticSharing(firstAccount, imported.id).select([first, second, missing]), [first, second]);
});

test("the native picker opens only on an identified account and wipes bytes before the existing import review", async () => {
    const saved = gif(1);
    const file = exportFile({ name: "Dossier à reprendre", gifs: [saved, gif(2)] });
    const requests = [];
    async function chooseLocalFile(options) {
        requests.push(options);
        return file.data;
    }
    assert.equal(fixture({}, { chooseLocalFile }).controller.importLocal, undefined);
    assert.equal(fixture({}, { nativeCommands: true }).controller.importLocal, undefined);
    const f = fixture({}, { nativeCommands: true, chooseLocalFile });
    f.setFavorites(firstAccount, [saved]);
    const pending = f.controller.importLocal(firstAccount, () => true, message => f.toasts.push(message));
    const choosing = await f.takeDialog("choice", /Dossier GifCollections/);
    assert.deepEqual(requests, [{ maxBytes: maxSunbirdGifFolderExportBytes }]);
    assert.ok(file.data.every(byte => byte === 0));
    f.select(choosing, /^Dossier à reprendre/);
    const confirming = await f.takeDialog("confirmation", /Dossier à reprendre/);
    assert.match(confirming.sheet.text, /1 GIF déjà dans vos favoris Discord/);
    assert.match(confirming.sheet.text, /1 GIF absents ou non partageables/);
    assert.deepEqual(f.writes, []);
    f.select(confirming, "Créer le dossier");
    await pending;
    assert.deepEqual(f.folders(firstAccount), [{ name: "Dossier à reprendre", selected: [fingerprint(saved)] }]);
    assert.match(f.toasts[0], /Dossier importé · 1 GIF/);
});

test("the shared folder lock covers the picker and its stale bytes cannot cross an account switch", async () => {
    const selected = Promise.withResolvers();
    const file = exportFile({ name: "Dossier d’un autre compte", gifs: [gif(1)] });
    let opens = 0;
    const f = fixture({}, { nativeCommands: true, chooseLocalFile() { opens++; return selected.promise; } });
    const local = accountId => f.controller.importLocal(accountId, () => true, message => f.toasts.push(message));
    const pending = local(firstAccount);
    await local(firstAccount);
    assert.match(f.toasts.at(-1), /déjà en cours/);
    await f.run("importer", { fichier: file });
    assert.match(f.replies.at(-1), /déjà en cours/);
    assert.equal(opens, 1);
    f.switchTo(secondAccount);
    selected.resolve(file.data);
    await pending;
    assert.ok(file.data.every(byte => byte === 0));
    assert.deepEqual(f.dialogs, []);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.favoriteReads, []);
});

test("the GIF file picker handles cancellation, malformed input, size limits and picker failures", async () => {
    const malformed = Buffer.from('{"private": "fixture-local-value"}');
    const oversized = Buffer.alloc(maxSunbirdGifFolderExportBytes + 1, 200);
    const inputs = [null, malformed, oversized];
    const f = fixture({}, { nativeCommands: true, async chooseLocalFile() {
        if (inputs.length) return inputs.shift();
        throw new Error("fixture-local-path");
    } });
    const start = () => f.controller.importLocal(firstAccount, () => true, message => f.toasts.push(message));
    for (let count = 0; count < 4; count++) await start();
    assert.ok(malformed.every(byte => byte === 0));
    assert.equal(oversized.at(-1), 0);
    assert.equal(f.toasts.length, 3);
    assert.match(f.toasts[0], /export JSON valide/);
    assert.match(f.toasts[1], /1 Mio au maximum/);
    assert.match(f.toasts[2], /Impossible d’ouvrir l’export GifCollections/);
    assert.doesNotMatch(f.toasts.join(" "), /fixture-local/);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dialogs, []);
});

test("folder import declines a cancelled, stale or conflicting selection", async () => {
    const existing = gif(1);
    const file = exportFile({ name: "Collection Classic", gifs: [existing] });
    for (const outcome of ["cancel", "account", "favorites", "duplicate"]) {
        const f = fixture();
        f.setFavorites(firstAccount, [existing]);
        const pending = f.run("importer", { fichier: file });
        f.select(await f.takeDialog("choice", /Dossier GifCollections/), /^Collection Classic/);
        const confirm = await f.takeDialog("confirmation", /^Collection Classic$/);
        if (outcome === "account") f.switchTo(secondAccount);
        if (outcome === "favorites") f.setFavorites(firstAccount, []);
        if (outcome === "duplicate") f.replaceFolders(firstAccount, [{ name: "Collection Classic", selected: [fingerprint(existing)] }]);
        f.select(confirm, outcome === "cancel" ? "Annuler" : "Créer le dossier");
        await pending;
        assert.deepEqual(f.writes, [], outcome);
        if (outcome === "favorites") assert.match(f.replies.at(-1), /Les favoris Discord ont changé/);
        else if (outcome === "duplicate") assert.match(f.replies.at(-1), /Un dossier porte déjà ce nom/);
        else assert.deepEqual(f.replies, []);
    }
});

test("an exported collection without matching native favorites cannot create a misleading empty folder", async () => {
    const f = fixture();
    f.setFavorites(firstAccount, [gif(2)]);
    const pending = f.run("importer", { fichier: exportFile({ name: "Collections Classic", gifs: [gif(1)] }) });
    f.select(await f.takeDialog("choice", /Dossier GifCollections/), /^Collections Classic/);
    await pending;
    assert.match(f.replies.at(-1), /Aucun GIF de ce dossier ne figure dans les favoris Discord/);
    assert.deepEqual(f.dialogs, []);
    assert.deepEqual(f.writes, []);
});

test("the native GIF context menu adds and removes an existing favorite only after confirmation", async () => {
    const favorite = gif(1);
    const untouched = gif(2);
    const tool = fixture({}, { nativeMenu: true });
    tool.setFavorites(firstAccount, [favorite, untouched]);
    await tool.run("creer", { nom: "GIF du soir" });
    assert.deepEqual(tool.menuActions.map(action => action.label), ["Ranger dans un dossier GIF"]);
    assert.deepEqual(tool.favoriteReads, []);
    const [action] = tool.menuActions;

    action.onPress({ ...favorite, url: favorite.url + "#already-local" });
    await tool.choose(/^Mes dossiers GIF$/, "GIF du soir · 0 GIF");
    const adding = await tool.takeDialog("confirmation", /^GIF du soir$/);
    assert.match(adding.sheet.text, /sélection partagée sera mise à jour/);
    assert.deepEqual(tool.folders(firstAccount)[0].selected, []);
    tool.select(adding, "Ajouter le GIF");
    await setImmediate();
    assert.deepEqual(tool.folders(firstAccount)[0].selected, [fingerprint(favorite)]);
    assert.deepEqual(tool.favoriteReads, [firstAccount, firstAccount]);
    assert.match(tool.toasts.at(-1), /GIF ajouté/);

    action.onPress(favorite);
    await tool.choose(/^Mes dossiers GIF$/, "GIF du soir · 1 GIF");
    const removing = await tool.takeDialog("confirmation", /^GIF du soir$/);
    tool.select(removing, "Retirer le GIF");
    await setImmediate();
    assert.deepEqual(tool.folders(firstAccount)[0].selected, []);
    assert.match(tool.toasts.at(-1), /GIF retiré/);
    assert.doesNotMatch(JSON.stringify(tool.writes), /https:|tenor\.com/);
    tool.unload();
    assert.deepEqual(tool.menuActions, []);
});

test("the native GIF menu edits multiple folder memberships in one account-scoped write", async () => {
    const favorite = { ...gif(1, "?sample=private-label"), src: "https://media.tenor.com/gif-1.webp", format: 1 };
    const old = [{ name: "À retrouver", selected: [fingerprint(favorite), fingerprint(gif(2))] },
        ...Array.from({ length: 8 }, (_, index) => ({ name: `Dossier ${index}`, selected: [] })),
        { name: "Équipe", selected: [] }];
    const other = [{ name: "Autre compte", selected: [] }];
    const tool = fixture({ [firstAccount]: old, [secondAccount]: other }, {
        nativeMenu: true, nativeManager: "input", nativeClose: true, nativeImages: true
    });
    tool.setFavorites(firstAccount, [favorite, gif(2)]);

    tool.menuActions[0].onPress(favorite);
    await setImmediate();
    const initial = tool.pages.at(-1);
    assert.equal(initial.title, "Dossiers de ce GIF");
    assert.equal(initial.sections.find(section => section.type === "image")?.url, favorite.src);
    assert.doesNotMatch(JSON.stringify(initial.sections), /private-label/);
    managerButton(initial, "Retirer de À retrouver").onPress();
    assert.equal(initial.revoked, true);
    managerButton(tool.pages.at(-1), "Page suivante").onPress();
    managerButton(tool.pages.at(-1), "Ajouter à Équipe").onPress();
    managerInput(tool.pages.at(-1), "Rechercher un dossier").onSubmit("equipe");
    const filtered = tool.pages.at(-1);
    assert.deepEqual(filtered.sections.flatMap(section => section.buttons ?? []).map(({ label }) => label), [
        "Retirer de Équipe", "Vérifier mes changements", "Annuler"
    ]);

    managerButton(filtered, "Vérifier mes changements").onPress();
    const review = await tool.takeDialog("confirmation", /^Confirmer les changements de dossiers$/);
    assert.match(review.sheet.text, /Retirer de À retrouver\nAjouter à Équipe/);
    assert.match(review.sheet.text, /dossiers synchronisés/);
    assert.deepEqual(tool.writes, []);
    assert.deepEqual(tool.folders(firstAccount), old);
    const concurrent = old.map(folder => ({ ...folder }));
    concurrent[1].selected = [fingerprint(gif(3))];
    tool.replaceFolders(firstAccount, concurrent);
    tool.select(review, "Enregistrer les changements");
    await setImmediate();

    assert.deepEqual(tool.writes.map(write => write.key), [storagePrefix + firstAccount]);
    assert.deepEqual(tool.folders(firstAccount), [
        { ...concurrent[0], selected: [fingerprint(gif(2))] }, ...concurrent.slice(1, -1), { ...concurrent.at(-1), selected: [fingerprint(favorite)] }
    ]);
    assert.deepEqual(tool.folders(secondAccount), other);
    assert.equal(tool.favoriteReads.length, 2);
    assert.doesNotMatch(JSON.stringify(tool.writes), /https:|tenor\.com/);
    assert.equal(filtered.revoked, true);
    assert.equal(tool.toasts.at(-1), "Dossiers de ce GIF mis à jour.");
});

test("cancelled and stale native GIF membership changes leave every folder intact", async t => {
    for (const situation of ["cancel", "closed", "other account", "favorite changed", "folder changed"]) {
        await t.test(situation, async () => {
            const favorite = gif(1);
            const old = [{ name: "Origine", selected: [fingerprint(favorite)] }, { name: "Destination", selected: [] }];
            const tool = fixture({ [firstAccount]: old }, { nativeMenu: true, nativeManager: "buttons", nativeClose: true });
            tool.setFavorites(firstAccount, [favorite]);
            tool.menuActions[0].onPress(favorite);
            await setImmediate();
            managerButton(tool.pages.at(-1), "Retirer de Origine").onPress();
            managerButton(tool.pages.at(-1), "Ajouter à Destination").onPress();
            const page = tool.pages.at(-1);
            managerButton(page, "Vérifier mes changements").onPress();
            const review = await tool.takeDialog("confirmation", /^Confirmer les changements de dossiers$/);

            let expected = old;
            if (situation === "closed") page.onClose();
            if (situation === "other account") tool.switchTo(secondAccount);
            if (situation === "favorite changed") tool.setFavorites(firstAccount, [{ ...favorite, width: 140 }]);
            if (situation === "folder changed") {
                expected = [old[0], { ...old[1], selected: [fingerprint(gif(2))] }];
                tool.replaceFolders(firstAccount, expected);
            }
            tool.select(review, situation === "cancel" ? "Annuler" : "Enregistrer les changements");
            await setImmediate();

            assert.deepEqual(tool.writes, []);
            assert.deepEqual(tool.folders(firstAccount), expected);
            assert.equal(tool.registry(secondAccount), undefined);
            if (situation === "cancel") assert.equal(page.revoked, false);
            if (situation === "favorite changed") assert.match(tool.toasts.at(-1), /Ce favori Discord a changé/);
            if (situation === "folder changed") assert.match(tool.toasts.at(-1), /Un dossier a changé/);
        });
    }
});

test("the GIF menu ignores a non-favorite, a revoked favorite and a previous account's choice", async () => {
    const favorite = gif(1);
    const tool = fixture({}, { nativeMenu: true });
    tool.setFavorites(firstAccount, [favorite]);
    await tool.run("creer", { nom: "Sélection" });
    const [action] = tool.menuActions;

    action.onPress(gif(2));
    await setImmediate();
    assert.deepEqual(tool.dialogs, []);
    assert.match(tool.toasts.at(-1), /Ajoutez d’abord ce GIF à vos favoris/);
    assert.equal(tool.writes.length, 1);

    action.onPress(favorite);
    await tool.choose(/^Mes dossiers GIF$/, "Sélection · 0 GIF");
    const stale = await tool.takeDialog("confirmation", /^Sélection$/);
    tool.setFavorites(firstAccount, []);
    tool.select(stale, "Ajouter le GIF");
    await setImmediate();
    assert.equal(tool.writes.length, 1);
    assert.match(tool.toasts.at(-1), /a été retiré de vos favoris/);

    tool.setFavorites(firstAccount, [favorite]);
    action.onPress(favorite);
    await tool.choose(/^Mes dossiers GIF$/, "Sélection · 0 GIF");
    const pending = await tool.takeDialog("confirmation", /^Sélection$/);
    tool.switchTo(secondAccount);
    tool.select(pending, "Ajouter le GIF");
    await setImmediate();
    assert.equal(tool.writes.length, 1);
    assert.equal(tool.registry(secondAccount), undefined);
    assert.deepEqual(tool.folders(firstAccount)[0].selected, []);
    tool.unload();
});

test("creates a named folder, edits selections across pages, and stores fingerprints only", async () => {
    const tool = fixture();
    assert.deepEqual([...tool.commands.keys()], ["creer", "importer", "modifier", "deplacer", "renommer", "supprimer"].map(name => commandPrefix + name));
    const rows = Object.freeze(Array.from({ length: 28 }, (_, index) => gif(index, index === 25 ? "?sample=local-label-secret" : "")));
    tool.setFavorites(firstAccount, rows);
    await tool.run("creer", { nom: " E\u0301quipe " });
    await tool.run("creer", { nom: "éQUIPE" });
    assert.deepEqual(tool.folders(firstAccount), [{ name: "Équipe", selected: [] }]);
    assert.equal(tool.writes.length, 1);
    assert.match(tool.replies.at(-1), /déjà ce nom/);

    const initial = tool.run("modifier");
    await tool.choose(/^Mes dossiers GIF$/, "Équipe · 0 GIF");
    await tool.choose(/Page 1$/, "Page suivante");
    const secondPage = await tool.choose(/Page 2$/, "tenor.com/view/gif-25");
    assert.ok(secondPage.options.every(option => !option.includes("sample=") && !option.includes("local-label-secret")));
    await tool.choose(/Page 2$/, "Page précédente");
    await tool.choose(/Page 1$/, "tenor.com/view/gif-2");
    await tool.choose(/2 GIF sélectionnés/, "Enregistrer");
    await initial;
    assert.deepEqual(tool.folders(firstAccount), [{ name: "Équipe", selected: [fingerprint(rows[25]), fingerprint(rows[2])] }]);

    const update = tool.run("modifier");
    await tool.choose(/^Mes dossiers GIF$/, "Équipe · 2 GIF");
    const firstPage = await tool.choose(/Page 1$/, "Page suivante");
    assert.ok(firstPage.options.includes("✓ tenor.com/view/gif-2"));
    await tool.choose(/Page 2$/, "✓ tenor.com/view/gif-25");
    await tool.choose(/Page 2$/, "tenor.com/view/gif-26");
    await tool.choose(/2 GIF sélectionnés/, "Enregistrer");
    await update;
    assert.deepEqual(tool.folders(firstAccount), [{ name: "Équipe", selected: [fingerprint(rows[2]), fingerprint(rows[26])] }]);
    assert.doesNotMatch(JSON.stringify(tool.writes), /https?:|tenor\.com|local-label-secret/);
    assert.deepEqual(tool.favoriteReads, [firstAccount, firstAccount]);
});

test("cancelling an edit or switching accounts during the chooser leaves local folders alone", async () => {
    const tool = fixture();
    tool.setFavorites(firstAccount, [gif(1), gif(2)]);
    await tool.run("creer", { nom: "Mes GIF" });
    const cancelled = tool.run("modifier");
    await tool.choose(/^Mes dossiers GIF$/, "Mes GIF · 0 GIF");
    await tool.choose(/Page 1$/, "tenor.com/view/gif-1");
    await tool.choose(/Page 1$/, "Annuler");
    await cancelled;
    assert.equal(tool.writes.length, 1);
    assert.deepEqual(tool.folders(firstAccount), [{ name: "Mes GIF", selected: [] }]);

    const stale = tool.run("modifier");
    await tool.choose(/^Mes dossiers GIF$/, "Mes GIF · 0 GIF");
    await tool.choose(/Page 1$/, "tenor.com/view/gif-2");
    const previousAccount = await tool.takeDialog("choice", /Page 1$/);
    tool.switchTo(secondAccount);
    await tool.run("creer", { nom: "Mes GIF" });
    tool.select(previousAccount, "Enregistrer");
    await stale;

    assert.deepEqual(tool.folders(firstAccount), [{ name: "Mes GIF", selected: [] }]);
    assert.deepEqual(tool.folders(secondAccount), [{ name: "Mes GIF", selected: [] }]);
    assert.deepEqual(tool.writes.map(({ key }) => key), [storagePrefix + firstAccount, storagePrefix + secondAccount]);
    await tool.run("creer", { nom: "Hors compte" }, firstAccount);
    tool.setNativeAccount(firstAccount);
    await tool.run("creer", { nom: "Session incompatible" }, secondAccount);
    assert.equal(tool.writes.length, 2);
});

test("deleting after confirmation removes only the chosen local folder in the active account", async () => {
    const selected = gif(1);
    const folders = [{ name: "Travail", selected: [fingerprint(selected)] }, { name: "Détente", selected: [] }];
    const tool = fixture({ [firstAccount]: folders, [secondAccount]: folders });
    const originalFavorites = Object.freeze([selected, gif(2)]);
    tool.setFavorites(firstAccount, originalFavorites);

    const cancelled = tool.run("supprimer", { nom: "Travail" });
    const cancelDialog = await tool.takeDialog("confirmation", /^Travail$/);
    assert.match(cancelDialog.sheet.text, /favoris Discord et vos partages existants seront conservés/);
    assert.deepEqual(tool.folders(firstAccount), folders);
    tool.select(cancelDialog, "Annuler");
    await cancelled;
    assert.deepEqual(tool.writes, []);

    const confirmed = tool.run("supprimer", { nom: "TRAVAIL" });
    const deletion = await tool.takeDialog("confirmation", /^Travail$/);
    tool.select(deletion, "Supprimer le dossier");
    await confirmed;
    assert.deepEqual(tool.folders(firstAccount), [folders[1]]);
    assert.deepEqual(tool.folders(secondAccount), folders);
    assert.deepEqual(tool.favoriteReads, []);
    assert.deepEqual(originalFavorites, [selected, gif(2)]);
    assert.deepEqual(tool.writes.map(({ key }) => key), [storagePrefix + firstAccount]);
    assert.match(tool.replies.at(-1), /Dossier supprimé/);
});

test("sharing resolves only selected, still-shareable favorites without altering local folders", async () => {
    const selected = gif(1);
    const removed = gif(2);
    const other = gif(3);
    const protectedAsset = { url: "https://cdn.discordapp.com/attachments/42/43/demo.gif?ex=sample&is=sample&hm=sample" };
    const folders = [
        { name: "Sélection", selected: [fingerprint(selected), fingerprint(removed), fingerprint(protectedAsset)] },
        { name: "Autres GIF", selected: [fingerprint(other)] },
        { name: "Vide", selected: [] }
    ];
    const tool = fixture({ [firstAccount]: folders, [secondAccount]: [{ name: "Autre compte", selected: [fingerprint(other)] }] });
    tool.setFavorites(firstAccount, [other, selected, protectedAsset]);
    const result = tool.controller.chooseForSharing(firstAccount, () => true);
    const chooser = await tool.choose(/^Dossier de GIF à partager$/, "Sélection · 3 GIF");
    assert.deepEqual(chooser.options, ["Sélection · 3 GIF", "Autres GIF · 1 GIF"]);
    assert.deepEqual(await result, { name: "Sélection", gifs: [selected], skipped: 2 });
    assert.deepEqual(tool.folders(firstAccount), folders);
    assert.deepEqual(tool.writes, []);

    const another = tool.controller.chooseForSharing(firstAccount, () => true);
    await tool.choose(/^Dossier de GIF à partager$/, "Autres GIF · 1 GIF");
    assert.deepEqual(await another, { name: "Autres GIF", gifs: [other], skipped: 0 });
    assert.deepEqual(tool.favoriteReads, [firstAccount, firstAccount]);
});

test("stale delete and share decisions preserve a folder edited during the decision", async () => {
    const first = gif(1);
    const latest = gif(2);
    const original = [{ name: "Sélection", selected: [fingerprint(first)] }];
    const changed = [{ name: "Sélection", selected: [fingerprint(latest)] }];
    const tool = fixture({ [firstAccount]: original });
    tool.setFavorites(firstAccount, [first, latest]);

    const deletion = tool.run("supprimer", { nom: "Sélection" });
    const confirmation = await tool.takeDialog("confirmation", /^Sélection$/);
    tool.replaceFolders(firstAccount, changed);
    tool.select(confirmation, "Supprimer le dossier");
    await deletion;
    assert.deepEqual(tool.folders(firstAccount), changed);
    assert.match(tool.replies.at(-1), /Le dossier a changé/);

    const sharing = tool.controller.chooseForSharing(firstAccount, () => true);
    const dialog = await tool.takeDialog("choice", /^Dossier de GIF à partager$/);
    tool.replaceFolders(firstAccount, original);
    tool.select(dialog, "Sélection · 1 GIF");
    await assert.rejects(sharing, /Le dossier a changé/);
    assert.deepEqual(tool.folders(firstAccount), original);
    assert.deepEqual(tool.writes, []);
});

test("a legacy folder keeps its live identity on first mutation, rename, and membership edits", async () => {
    const first = gif(1);
    const second = gif(2);
    const other = gif(3);
    const legacy = [
        { name: "Sélection", selected: [fingerprint(first)] },
        { name: "Autres", selected: [fingerprint(other)] },
        { name: "Vide", selected: [] }
    ];
    const tool = fixture({ [firstAccount]: legacy });
    tool.setFavorites(firstAccount, [first, second, other]);
    let choosing = true;
    const opening = tool.controller.chooseForAutomaticSharing(firstAccount, () => choosing);
    const menu = await tool.choose(/^Dossier de GIF à partager$/, "Sélection · 1 GIF");
    const source = await opening;
    assert.deepEqual(menu.options, ["Sélection · 1 GIF", "Autres · 1 GIF"]);
    assert.match(source.id, /^l[A-Za-z0-9_-]{43}$/);
    assert.equal(source.name, "Sélection");
    assert.deepEqual(source.select([other, first, second]), [first]);
    assert.deepEqual(tool.registry(firstAccount), legacy);
    assert.deepEqual(tool.writes, []);
    assert.deepEqual(tool.favoriteReads, []);
    choosing = false;

    await tool.run("renommer", { nom: "Sélection", nouveau: "Renommé" });
    const migrated = tool.registry(firstAccount);
    assert.equal(migrated.version, 1);
    assert.equal(migrated.nextId, 1);
    assert.equal(new Set(migrated.folders.map(({ id }) => id)).size, 3);
    assert.deepEqual(tool.folders(firstAccount), [{ ...legacy[0], name: "Renommé" }, ...legacy.slice(1)]);
    assert.deepEqual(source.select([other, first, second]), [first]);
    await tool.run("renommer", { nom: "Renommé", nouveau: "autres" });
    assert.equal(tool.writes.length, 1);

    const edit = tool.run("modifier");
    await tool.choose(/^Mes dossiers GIF$/, "Renommé · 1 GIF");
    await tool.choose(/Page 1$/, "✓ tenor.com/view/gif-1");
    await tool.choose(/Page 1$/, "tenor.com/view/gif-2");
    await tool.choose(/Page 1$/, "Enregistrer");
    await edit;
    assert.equal(tool.registry(firstAccount).folders[0].id, migrated.folders[0].id);
    assert.deepEqual(source.select([first, other, second]), [second]);
    assert.deepEqual(source.select([first, other]), []);
    assert.doesNotMatch(JSON.stringify(tool.registry(firstAccount)), /https?:|tenor\.com/);

    const restarted = fixture({ [firstAccount]: tool.registry(firstAccount) });
    const restored = restarted.controller.resumeAutomaticSharing(firstAccount, source.id);
    assert.equal(restored.id, source.id);
    assert.equal(restored.name, "Renommé");
    assert.deepEqual(restored.select([first, other, second]), [second]);
    assert.deepEqual(restarted.accountReads, []);
    assert.deepEqual(restarted.favoriteReads, []);
    assert.deepEqual(restarted.dialogs, []);
    assert.deepEqual(restarted.writes, []);
});

test("resuming a selected legacy folder uses only its local ID and current generation", async () => {
    const selected = gif(1);
    const unrelated = gif(2);
    const legacy = [{ name: "Sélection", selected: [fingerprint(selected)] }];
    const original = fixture({ [firstAccount]: legacy });
    const opening = original.controller.chooseForAutomaticSharing(firstAccount, () => true);
    await original.choose(/^Dossier de GIF à partager$/, "Sélection · 1 GIF");
    const { id } = await opening;

    const restarted = fixture({ [firstAccount]: legacy, [secondAccount]: legacy });
    assert.equal(restarted.controller.resumeAutomaticSharing(firstAccount, "Sélection"), undefined);
    assert.equal(restarted.controller.resumeAutomaticSharing("invalid", id), undefined);
    assert.equal(restarted.controller.resumeAutomaticSharing(secondAccount, id), undefined);
    const source = restarted.controller.resumeAutomaticSharing(firstAccount, id);
    assert.equal(source.id, id);
    assert.equal(source.name, "Sélection");
    assert.deepEqual(source.select([unrelated, selected]), [selected]);
    restarted.switchTo(secondAccount);
    assert.equal(restarted.controller.resumeAutomaticSharing(firstAccount, id), undefined);
    restarted.switchTo(firstAccount);
    assert.throws(() => source.select([selected]), SunbirdGifFolderRemovedError);

    const afterSwitch = restarted.controller.resumeAutomaticSharing(firstAccount, id);
    assert.deepEqual(afterSwitch.select([selected]), [selected]);
    restarted.unload();
    assert.throws(() => afterSwitch.select([selected]), SunbirdGifFolderRemovedError);
    assert.equal(restarted.controller.resumeAutomaticSharing(firstAccount, id), undefined);
    assert.deepEqual(restarted.accountReads, []);
    assert.deepEqual(restarted.favoriteReads, []);
    assert.deepEqual(restarted.dialogs, []);
    assert.deepEqual(restarted.writes, []);
    assert.deepEqual(restarted.registry(firstAccount), legacy);
});

test("deleting and recreating the same name and selection cannot retarget an automatic share", async () => {
    const selected = gif(1);
    const tool = fixture();
    tool.setFavorites(firstAccount, [selected]);

    async function createAndSelect() {
        await tool.run("creer", { nom: "Dossier" });
        const editor = tool.run("modifier");
        await tool.choose(/^Mes dossiers GIF$/, "Dossier · 0 GIF");
        await tool.choose(/Page 1$/, "tenor.com/view/gif-1");
        await tool.choose(/Page 1$/, "Enregistrer");
        await editor;
    }

    await createAndSelect();
    const initial = tool.registry(firstAccount);
    const opening = tool.controller.chooseForAutomaticSharing(firstAccount, () => true);
    await tool.choose(/^Dossier de GIF à partager$/, "Dossier · 1 GIF");
    const source = await opening;
    assert.equal(source.id, initial.folders[0].id);
    assert.deepEqual(source.select([selected]), [selected]);

    const deletion = tool.run("supprimer", { nom: "Dossier" });
    const confirmation = await tool.takeDialog("confirmation", /^Dossier$/);
    tool.select(confirmation, "Supprimer le dossier");
    await deletion;
    assert.deepEqual(tool.registry(firstAccount), { ...initial, folders: [] });
    await createAndSelect();
    assert.notEqual(tool.registry(firstAccount).folders[0].id, initial.folders[0].id);
    assert.deepEqual(tool.folders(firstAccount), [{ name: "Dossier", selected: [fingerprint(selected)] }]);
    assert.throws(() => source.select([selected]), SunbirdGifFolderRemovedError);
    const restarted = fixture({ [firstAccount]: tool.registry(firstAccount) });
    assert.equal(restarted.controller.resumeAutomaticSharing(firstAccount, source.id), undefined);
    assert.deepEqual(restarted.favoriteReads, []);
    assert.deepEqual(restarted.writes, []);
});

test("automatic selection stops after invalid local storage or a changed account", async () => {
    const selected = gif(1);
    const legacy = [{ name: "Sélection", selected: [fingerprint(selected)] }];
    const tool = fixture({ [firstAccount]: legacy, [secondAccount]: legacy });

    const first = tool.controller.chooseForAutomaticSharing(firstAccount, () => true);
    await tool.choose(/^Dossier de GIF à partager$/, "Sélection · 1 GIF");
    const source = await first;
    tool.replaceFolders(firstAccount, { version: 1, nextId: 0, folders: [] });
    assert.throws(() => source.select([selected]), SunbirdGifFolderRemovedError);
    assert.equal(tool.controller.resumeAutomaticSharing(firstAccount, source.id), undefined);
    tool.replaceFolders(firstAccount, legacy);
    assert.throws(() => source.select([selected]), SunbirdGifFolderRemovedError);

    const second = tool.controller.chooseForAutomaticSharing(firstAccount, () => true);
    await tool.choose(/^Dossier de GIF à partager$/, "Sélection · 1 GIF");
    const next = await second;
    tool.switchTo(secondAccount);
    tool.switchTo(firstAccount);
    assert.throws(() => next.select([selected]), SunbirdGifFolderRemovedError);
    assert.deepEqual(tool.writes, []);
});
