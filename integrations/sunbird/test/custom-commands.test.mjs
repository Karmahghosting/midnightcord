/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerCustomCommands } from "../custom-commands.mts";

const firstAccount = "123456789012345678";
const secondAccount = "234567890123456789";

function fixture({
    enabled = true, canCopy = true, stored = new Map(), migration = false, composer = false, reserved = [],
    native = false, withCommands = true, chooseLocalFile, insertComposer
} = {}) {
    let command, switchAccount, unload, changeSetting, launcher;
    const commands = new Map(reserved.map(name => [name, { name, external: true }]));
    const settings = { customCommandsEnabled: false };
    const state = { reads: 0, writes: 0 };
    const copied = [];
    const opened = [];
    const pages = [];
    const insertions = [];
    const notices = [];
    const place = { currentUserId: firstAccount, channelId: "323456789012345678" };
    const module = registerCustomCommands({
        settings: {
            define(schema) {
                assert.equal(schema.customCommandsEnabled.type, "switch");
                settings.customCommandsEnabled = schema.customCommandsEnabled.default;
                changeSetting = schema.customCommandsEnabled.onChange;
                launcher = schema.customCommandsOpen;
                return settings;
            }
        },
        commands: withCommands ? {
            register(registered) {
                if (registered.name === "midnightcord-tags") command = registered;
                commands.set(registered.name, registered);
                return () => {
                    if (commands.get(registered.name) === registered) commands.delete(registered.name);
                };
            },
            ...(composer && { list: () => [...commands.values()] })
        } : undefined,
        storage: {
            get(key) { state.reads++; return stored.get(key); },
            set(key, data) { state.writes++; stored.set(key, data); }
        },
        ui: {
            ...(canCopy && { copy(value) { copied.push(value); } }),
            ...((composer || migration || native) && { currentPlace: () => ({ ...place }) }),
            ...(native && {
                supportsRevocablePageInput: true,
                supportsRevocablePageOnClose: true,
                chooseLocalFile,
                ...(insertComposer && {
                    insertComposerForForeground(options) {
                        insertions.push(options);
                        return insertComposer(options);
                    }
                }),
                openRevocablePage(spec) {
                    const page = {
                        ...spec, revoked: false,
                        revoke() { this.revoked = true; },
                        dismiss() { this.onClose?.(); }
                    };
                    pages.push(page);
                    return page;
                },
                toast(text) { notices.push(text); }
            }),
            ...(migration && {
                showSheet(sheet) {
                    const pending = Promise.withResolvers();
                    opened.push({ sheet, approve: pending.resolve });
                    return pending.promise;
                }
            })
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    }, { enabled });
    return {
        command, commands, module, settings, state, stored, copied, switchAccount, unload, place, opened, pages, insertions, notices, launcher,
        press(label) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        field(label) {
            const field = pages.at(-1).sections.find(section => section.type === "input" && section.label === label);
            assert.ok(field, label);
            return field;
        },
        setEnabled(value) {
            settings.customCommandsEnabled = value;
            changeSetting();
        },
        execute(registered, options, context = {}) {
            const replies = [];
            const output = registered.execute("ignored raw options", {
                currentUserId: null, channelId: place.channelId, options,
                reply(value) { replies.push(value); return "local-id"; },
                ...context
            });
            return { output, replies };
        },
        async importFile(plugins) {
            const replies = [];
            const data = Buffer.from(JSON.stringify({ settings: { plugins } }));
            await command.execute("", {
                currentUserId: null, channelId: place.channelId, subcommand: ["importer"], options: { fichier: { data } },
                reply(value) { replies.push(value); return "local-id"; }
            });
            assert.ok(replies.length <= 1);
            return replies[0];
        },
        run(action, options, currentUserId = firstAccount) {
            const replies = [];
            assert.equal(command.execute("ignored raw options", {
                currentUserId, subcommand: [action], options,
                reply(value) { replies.push(value); return "local-id"; }
            }), undefined, "a returned text would be posted to the channel");
            assert.ok(replies.length <= 1);
            return replies[0];
        }
    };
}

test("supports opt-in only when public command and storage surfaces are available", () => {
    assert.equal(registerCustomCommands({ settings: { define() { assert.fail(); } } }), undefined);
    const { command, module, settings, run, state } = fixture({ enabled: false });
    assert.equal(command.name, "midnightcord-tags");
    assert.deepEqual(command.subcommands.map(subcommand => subcommand.name), ["create", "edit", "list", "delete", "preview"]);
    assert.equal(module.title, "CustomCommands");
    assert.match(run("create", { name: "start", body: "hello" }), /Active CustomCommands/);
    assert.deepEqual(state, { reads: 0, writes: 0 });
    settings.customCommandsEnabled = true;
    assert.match(run("list"), /Aucun modèle/);
});

test("isolates persisted models by account and declines stale and invalid contexts before storage access", () => {
    const { run, state, stored, switchAccount, unload } = fixture();
    assert.match(run("list", {}, null), /actif n’a pas pu être identifié/);
    assert.match(run("create", { name: "x", body: "body" }, "99999999999999999999"), /actif n’a pas pu être identifié/);
    assert.deepEqual(state, { reads: 0, writes: 0 });
    assert.match(run("create", { name: "Greet", body: "first" }), /créé/);
    assert.match(run("create", { name: "greet", body: "overwrite" }), /existe déjà/);
    switchAccount(secondAccount);
    const readsBeforeStale = state.reads;
    assert.match(run("delete", { name: "greet" }), /actif n’a pas pu être identifié/);
    assert.equal(state.reads, readsBeforeStale);
    assert.match(run("list", {}, secondAccount), /Aucun modèle/);
    assert.match(run("create", { name: "greet", body: "second" }, secondAccount), /créé/);
    assert.equal(run("preview", { name: "greet" }, secondAccount), "second");
    switchAccount(firstAccount);
    assert.equal(run("preview", { name: "greet" }), "first");
    unload();
    assert.equal(run("delete", { name: "greet" }), undefined);
    assert.equal(fixture({ stored }).run("preview", { name: "greet" }), "first");
    const reopened = fixture({ stored });
    assert.match(reopened.run("delete", { name: "greet" }, secondAccount), /supprimé/);
    assert.match(reopened.run("list", {}, secondAccount), /Aucun modèle/);
    assert.equal(fixture({ stored }).run("preview", { name: "greet" }), "first");
});

test("creates, lists, previews, copies and deletes templates with literal bounded replacements", () => {
    const { run, copied } = fixture();
    assert.match(run("create", { name: "salut", body: "Salut {{ nom }} !\\n{{ville=Lyon}}, {{nom}} et {{fin=super=ok}}" }), /créé/);
    assert.match(run("create", { name: "a", body: "A" }), /créé/);
    assert.equal(run("list"), "`a`\n`salut`");
    assert.match(run("preview", { name: "salut" }), /Renseigne/);
    assert.match(run("preview", { name: "salut", values: "nom=Estelle; unknown=1" }), /Paramètre inconnu/);
    assert.match(run("preview", { name: "salut", values: "nom=Estelle; NOM=Louis" }), /nom=valeur/);
    assert.equal(run("preview", { name: "salut", values: "NOM=Estelle; ville=Paris" }), "Salut Estelle !\nParis, Estelle et super=ok");
    assert.equal(run("preview", { name: "salut", values: "nom=$&{{ville}}; fin=ok", copy: true }), "Aperçu copié.");
    assert.deepEqual(copied, ["Salut $&{{ville}} !\nLyon, $&{{ville}} et ok"]);
    assert.match(run("delete", { name: "salut" }), /supprimé/);
    assert.match(run("preview", { name: "salut", values: "nom=Estelle" }), /introuvable/);

    const noClipboard = fixture({ canCopy: false });
    noClipboard.run("create", { name: "a", body: "A" });
    assert.match(noClipboard.run("preview", { name: "a", copy: true }), /indisponible/);
    assert.equal(noClipboard.run("preview", { name: "a" }), "A");
});

test("edits and renames a native model without overwriting an existing name", () => {
    const { run, state } = fixture();
    run("create", { name: "greet", body: "Ancien" });
    run("create", { name: "present", body: "À garder" });
    assert.match(run("edit", { name: "greet", rename: "present" }), /existe déjà/);
    assert.match(run("edit", { name: "greet", body: "{{non valide}}" }), /texte de modèle valide/);
    assert.match(run("edit", { name: "greet", rename: "salut", body: "Bonjour {{nom}}." }), /modifié/);
    assert.equal(state.writes, 3);
    assert.match(run("preview", { name: "greet" }), /introuvable/);
    assert.equal(run("preview", { name: "salut", values: "nom=Anne" }), "Bonjour Anne.");
    assert.equal(run("preview", { name: "present" }), "À garder");
});

test("imports a Classic tagsList into the verified foreground account and can keep or replace collisions", async () => {
    const f = fixture({ migration: true });
    const tagsList = { greeting: { name: "greeting", message: "Classic" }, hi: { name: "hi", message: "Bonjour {{nom}} !" } };
    assert.ok(f.command.subcommands.some(command => command.name === "importer"));
    f.run("create", { name: "greeting", body: "Native" });
    let pending = f.importFile({ CustomCommands: { tagsList } });
    assert.equal(f.state.writes, 1);
    assert.deepEqual(f.opened[0].sheet.options, ["Ajouter les nouveaux modèles", "Importer et remplacer les noms identiques", "Annuler"]);
    assert.doesNotMatch(f.opened[0].sheet.text, /greeting|Bonjour/);
    f.opened[0].approve(0);
    assert.match(await pending, /1 modèle/);
    assert.equal(f.run("preview", { name: "greeting" }), "Native");
    assert.equal(f.run("preview", { name: "hi", values: "nom=Élodie" }, null), "Bonjour Élodie !");

    pending = f.importFile({ MessageTags: { tagsList } });
    f.opened[1].approve(0);
    assert.match(await pending, /1 modèle/);
    assert.equal(f.run("preview", { name: "greeting" }), "Classic");
});

test("renders a registered tag from typed composer options and shows an ephemeral result locally", () => {
    const f = fixture({ composer: true });
    assert.match(f.run("create", { name: "salut", body: "{{ ville=Lyon }} / {{nom=é}} / {{nom}}" }), /créé/);
    const alias = f.commands.get("mc-tag-salut");
    assert.deepEqual(alias.options.map(option => [option.name, option.type, option.required === true]), [
        ["nom", "text", true], ["ville", "text", false], ["ephemeral", "boolean", false]
    ]);
    const name = "Léo;nom=toto\n$&{{ville}}";
    assert.deepEqual(f.execute(alias, { nom: name }), { output: "Lyon / " + name + " / " + name, replies: [] });
    assert.deepEqual(f.execute(alias, { nom: "Léo", ville: "Lille", ephemeral: true }), { output: undefined, replies: ["Lille / Léo / Léo"] });
    assert.deepEqual(f.execute(alias, { nom: "Léo", ephemeral: "false" }), { output: undefined, replies: [] });
    assert.deepEqual(f.execute(alias, { nom: "Léo" }, { channelId: null }), { output: undefined, replies: [] });
    assert.deepEqual(f.execute(alias, { nom: "Léo" }, { channelId: "423456789012345678" }), { output: undefined, replies: [] });
    assert.deepEqual(f.execute(alias, { nom: "Léo" }, { currentUserId: secondAccount }), { output: undefined, replies: [] });
    const missing = f.execute(alias, {});
    assert.equal(missing.output, undefined);
    assert.match(missing.replies[0], /Renseigne/);
});

test("rebuilds aliases after Classic import, rename, logout, settings changes and unload", async () => {
    const f = fixture({ composer: true, migration: true });
    const tagsList = { hi: { name: "hi", message: "Classic" } };
    const pending = f.importFile({ CustomCommands: { tagsList } });
    assert.equal(f.commands.has("mc-tag-hi"), false);
    f.opened[0].approve(0);
    assert.match(await pending, /1 modèle/);
    const first = f.commands.get("mc-tag-hi");
    assert.equal(f.execute(first).output, "Classic");
    f.run("edit", { name: "hi", body: "Edited" });
    assert.equal(f.execute(first).output, undefined);
    assert.equal(f.execute(f.commands.get("mc-tag-hi")).output, "Edited");

    f.run("edit", { name: "hi", rename: "salut" });
    assert.equal(f.commands.has("mc-tag-hi"), false);
    const renamed = f.commands.get("mc-tag-salut");
    assert.equal(f.execute(renamed).output, "Edited");
    f.place.currentUserId = secondAccount;
    assert.equal(f.execute(renamed).output, undefined, "a foreground change revokes old commands before the callback");
    f.switchAccount(secondAccount);
    assert.equal(f.commands.has("mc-tag-salut"), false);
    f.run("create", { name: "salut", body: "Other" }, secondAccount);
    assert.equal(f.execute(f.commands.get("mc-tag-salut")).output, "Other");
    f.place.currentUserId = firstAccount;
    f.switchAccount(firstAccount);
    assert.equal(f.execute(renamed).output, undefined, "a stale command stays revoked after switching back");
    assert.equal(f.execute(f.commands.get("mc-tag-salut")).output, "Edited");

    f.setEnabled(false);
    assert.equal(f.commands.has("mc-tag-salut"), false);
    f.setEnabled(true);
    assert.equal(f.execute(f.commands.get("mc-tag-salut")).output, "Edited");
    f.run("delete", { name: "salut" });
    assert.equal(f.commands.has("mc-tag-salut"), false);
    f.run("create", { name: "autre", body: "Local" });
    const reopened = fixture({ composer: true, stored: f.stored });
    reopened.module.refresh();
    assert.equal(reopened.execute(reopened.commands.get("mc-tag-autre")).output, "Local");
    const finalAlias = f.commands.get("mc-tag-autre");
    f.unload();
    assert.equal(f.commands.has("mc-tag-autre"), false);
    assert.equal(f.execute(finalAlias).output, undefined);
});

test("keeps conflicting and long aliases available from the scoped send subcommand", () => {
    const f = fixture({ composer: true, reserved: ["mc-tag-collision"] });
    const long = "x".repeat(32);
    f.run("create", { name: "collision", body: "Protected" });
    f.run("create", { name: long, body: "{{ephemeral}}" });
    f.run("create", { name: "local", body: "{{ephemeral}}" });
    assert.equal(f.commands.get("mc-tag-collision").external, true);
    assert.equal(f.commands.has("mc-tag-" + long), false);
    assert.equal(f.commands.has("mc-tag-local"), false);
    const context = { subcommand: ["send"] };
    assert.deepEqual(f.execute(f.command, { name: "collision" }, context), { output: "Protected", replies: [] });
    assert.deepEqual(f.execute(f.command, { name: long, values: "ephemeral=text", ephemeral: true }, context), {
        output: undefined, replies: ["text"]
    });
});

test("Classic tag imports reject foreign accounts, concurrent edits and malformed files without overwriting storage", async () => {
    const f = fixture({ migration: true });
    const tagsList = { test: { name: "test", message: "Classic" } };
    let pending = f.importFile({ CustomCommands: { tagsList } });
    f.place.currentUserId = secondAccount;
    f.switchAccount(secondAccount);
    f.place.currentUserId = firstAccount;
    f.switchAccount(firstAccount);
    f.opened[0].approve(0);
    assert.equal(await pending, undefined);
    assert.deepEqual(f.state, { reads: 1, writes: 0 });

    pending = f.importFile({ CustomCommands: { tagsList } });
    f.run("create", { name: "native", body: "Native" });
    f.opened[1].approve(0);
    assert.match(await pending, /ont changé/);
    assert.equal(f.state.writes, 1);
    assert.equal(f.run("list"), "`native`");
    assert.match(await f.importFile({ CustomCommands: { tagsList: { invalid: { name: "autre", message: "Invalid" } } } }), /Impossible/);
    assert.equal(f.opened.length, 2);
    assert.equal(f.state.writes, 1);
});

test("enforces storage and preview limits while preserving valid existing models", () => {
    const { run, state, stored } = fixture();
    const tooManyNames = Array.from({ length: 13 }, (_, index) => "{{var" + index + "}}").join(" ");
    for (const body of ["", "Bonjour {{", "Bonjour {{nom de famille}}", "{{nom}} ".repeat(25), "a".repeat(1_601), tooManyNames]) {
        assert.match(run("create", { name: "bad", body }), /texte valide/);
    }
    assert.match(run("create", { name: "../tag", body: "Un modèle" }), /Utilise un nom/);
    assert.equal(state.writes, 0);
    assert.match(run("create", { name: "large", body: "{{name}}".repeat(9) }), /créé/);
    assert.match(run("preview", { name: "large", values: "name=" + "a".repeat(256) }), /dépasse 2 000 caractères/);
    for (let index = 1; index < 32; index++) assert.match(run("create", { name: "tag" + index, body: "Un modèle" }), /créé/);
    assert.match(run("create", { name: "overflow", body: "Un modèle" }), /limite de 32/);
    assert.equal(state.writes, 32);
    const existingKey = [...stored.keys()][0];
    stored.set(existingKey, [{ name: "../invalid", body: "données inattendues" }]);
    assert.match(run("create", { name: "another", body: "Un modèle" }), /Impossible d’accéder/);
    assert.equal(state.writes, 32);
    assert.deepEqual(stored.get(existingKey), [{ name: "../invalid", body: "données inattendues" }]);
});

test("settings and Backpack can create, rename, edit and delete models without command support", () => {
    const f = fixture({ native: true, withCommands: false, enabled: false });
    const key = "midnightcord.tags.v1:" + firstAccount;
    assert.equal(f.commands.size, 0);
    assert.equal(f.launcher.type, "button");
    assert.equal(f.launcher.onPress, f.module.buttons[0].onPress);
    f.launcher.onPress();
    assert.match(f.notices.at(-1), /Active CustomCommands/);
    assert.deepEqual(f.state, { reads: 0, writes: 0 });
    f.setEnabled(true);
    f.launcher.onPress();
    f.press("Créer un modèle");
    const stale = f.field("Nom du modèle");
    stale.onSubmit("Greet");
    assert.equal(f.pages.at(-2).revoked, true);
    stale.onSubmit("different");
    assert.equal(f.field("Nom du modèle").initial, "Greet");
    f.field("Début du texte").onSubmit("Bonjour {{nom de famille}}");
    f.press("Enregistrer");
    assert.match(f.notices.at(-1), /texte valide/);
    assert.equal(f.state.writes, 0);
    f.field("Début du texte").onSubmit("Bonjour {{nom=Alice}}\\n");
    f.field("Suite du texte (facultative)").onSubmit("Bienvenue");
    f.press("Enregistrer");
    assert.deepEqual(f.stored.get(key), [{ name: "greet", body: "Bonjour {{nom=Alice}}\\nBienvenue" }]);
    f.press("greet");
    assert.equal(f.pages.at(-1).sections[0].text, "Bonjour {{nom=Alice}}\nBienvenue");
    f.press("Modifier le modèle");
    f.field("Nom du modèle").onSubmit("salut");
    f.field("Début du texte").onSubmit("Bonjour {{nom=Alice}}\\nÀ bientôt");
    f.press("Enregistrer");
    assert.deepEqual(f.stored.get(key), [{ name: "salut", body: "Bonjour {{nom=Alice}}\\nÀ bientôt" }]);
    f.press("salut");
    f.press("Supprimer le modèle…");
    assert.match(f.pages.at(-1).title, /Supprimer le modèle « salut »/);
    assert.equal(f.state.writes, 2);
    f.press("Annuler");
    assert.equal(f.state.writes, 2);
    f.press("Supprimer le modèle…");
    f.press("Supprimer ce modèle");
    assert.deepEqual(f.stored.get(key), []);
    assert.equal(f.state.writes, 3);
    assert.deepEqual(f.copied, []);
});

test("native editing preserves exact legacy multiline text and the full UTF-16 length limit", () => {
    const original = "a".repeat(1_023) + "🌙" + "\n" + "b".repeat(574);
    const key = "midnightcord.tags.v1:" + firstAccount;
    const f = fixture({ native: true, stored: new Map([[key, [{ name: "legacy", body: original }]]]) });
    assert.equal(original.length, 1_600);
    f.launcher.onPress();
    f.press("legacy");
    f.press("Modifier le modèle");
    assert.equal(f.field("Début du texte").initial.length, 1_023);
    assert.equal(f.field("Remplacer la suite du texte").initial, undefined);
    f.field("Nom du modèle").onSubmit("renamed");
    f.press("Enregistrer");
    assert.deepEqual(f.stored.get(key), [{ name: "renamed", body: original }]);
    f.press("renamed");
    f.press("Modifier le modèle");
    f.field("Remplacer la suite du texte").onSubmit("🌙" + "b".repeat(575));
    f.press("Enregistrer");
    assert.equal(f.stored.get(key)[0].body, "a".repeat(1_023) + "🌙" + "b".repeat(575));
});

test("native editors and deletion confirmations cannot overwrite changes or cross a foreground switch", () => {
    const f = fixture({ native: true, composer: true });
    f.run("create", { name: "local", body: "First" });
    f.launcher.onPress();
    f.press("local");
    f.press("Modifier le modèle");
    f.field("Début du texte").onSubmit("Draft");
    f.run("edit", { name: "local", body: "Changed elsewhere" });
    f.press("Enregistrer");
    assert.match(f.notices.at(-1), /Ce modèle a changé/);
    assert.equal(f.run("preview", { name: "local" }), "Changed elsewhere");

    f.press("Annuler");
    f.press("Supprimer le modèle…");
    const staleConfirmation = f.pages.at(-1);
    const confirm = staleConfirmation.sections[0].buttons[0].onPress;
    f.run("edit", { name: "local", body: "Another change" });
    confirm();
    assert.match(f.notices.at(-1), /Ce modèle a changé/);
    assert.equal(f.run("preview", { name: "local" }), "Another change");
    f.press("local");
    f.press("Supprimer le modèle…");
    const foreign = f.pages.at(-1);
    const foreignConfirm = foreign.sections[0].buttons[0].onPress;
    f.switchAccount(secondAccount);
    assert.equal(foreign.revoked, true);
    foreignConfirm();
    f.launcher.onPress();
    assert.match(f.notices.at(-1), /actif n’a pas pu être identifié/);
    assert.equal(f.state.writes, 3);
    f.place.currentUserId = secondAccount;
    f.launcher.onPress();
    assert.match(f.pages.at(-1).sections[0].text, /Aucun modèle/);
    f.setEnabled(false);
    assert.equal(f.pages.at(-1).revoked, true);
    f.setEnabled(true);
    f.launcher.onPress();
    f.unload();
    assert.equal(f.pages.at(-1).revoked, true);
});

test("native Classic import requires an explicit replace choice and revokes confirmation on context change", async () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    const tagsList = { local: { name: "local", message: "Classic" }, hi: { name: "hi", message: "Salut" } };
    const originals = new Map([[key, [{ name: "local", body: "Native" }]]]);
    const selections = [];
    const f = fixture({ native: true, withCommands: false, migration: true, stored: originals, chooseLocalFile(options) {
        assert.deepEqual(options, { maxBytes: 8 * 1024 * 1024 });
        const data = Buffer.from(JSON.stringify({ settings: { plugins: { CustomCommands: { tagsList } } } }));
        selections.push(data);
        return data;
    } });
    f.launcher.onPress();
    f.press("Importer un export Classic…");
    await setImmediate();
    assert.equal(f.opened.length, 1);
    assert.equal(f.state.writes, 0);
    assert.ok(selections[0].every(byte => byte === 0));
    assert.deepEqual(f.opened[0].sheet.options, ["Ajouter les nouveaux modèles", "Importer et remplacer les noms identiques", "Annuler"]);
    f.opened[0].approve(0);
    await setImmediate();
    assert.deepEqual(f.stored.get(key), [{ name: "local", body: "Native" }, { name: "hi", body: "Salut" }]);
    f.press("Importer un export Classic…");
    await setImmediate();
    f.opened[1].approve(1);
    await setImmediate();
    assert.equal(f.state.writes, 1);
    assert.equal(f.stored.get(key)[0].body, "Native");

    f.press("Importer un export Classic…");
    await setImmediate();
    f.switchAccount(secondAccount);
    f.opened[2].approve(0);
    await setImmediate();
    assert.equal(f.state.writes, 1);
    assert.equal(f.stored.get(key)[0].body, "Native");
    f.switchAccount(firstAccount);
    f.launcher.onPress();
    f.press("Importer un export Classic…");
    await setImmediate();
    f.opened[3].approve(0);
    await setImmediate();
    assert.equal(f.stored.get(key)[0].body, "Classic");
    assert.equal(f.state.writes, 2);
});

test("uses a saved model from the native manager without a command or writing to storage", () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    const body = "Bonjour {{nom}} !\\n{{ville=Lyon}}, {{nom}} et retour à {{ville=Paris}}.";
    const f = fixture({ native: true, withCommands: false, stored: new Map([[key, [{ name: "salut", body }]]]) });
    f.launcher.onPress();
    f.press("salut");
    f.press("Utiliser le modèle");
    assert.equal(f.field("nom").maxLength, 256);
    const oldInput = f.field("nom");
    oldInput.onSubmit("Élo\nmalformé");
    assert.match(f.notices.at(-1), /une seule ligne/);
    oldInput.onSubmit("Élodie ; $&{{ville}}");
    assert.equal(f.field("ville").initial, "");
    oldInput.onSubmit("Ne doit pas remplacer");
    f.press("Utiliser la valeur par défaut");
    const fallback = "Bonjour Élodie ; $&{{ville}} !\nLyon, Élodie ; $&{{ville}} et retour à Paris.";
    assert.equal(f.pages.at(-1).sections[0].text, fallback);
    assert.deepEqual(f.copied, []);
    f.press("Copier le texte");
    assert.deepEqual(f.copied, [fallback]);

    f.press("Retour aux paramètres");
    f.field("ville").onSubmit("Marseille");
    assert.equal(f.pages.at(-1).sections[0].text,
        "Bonjour Élodie ; $&{{ville}} !\nMarseille, Élodie ; $&{{ville}} et retour à Marseille.");
    assert.equal(f.state.writes, 0);
    assert.equal(f.commands.size, 0);
});

test("copies models without parameters and rejects output beyond the shared length limit", () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    const tags = [
        { name: "direct", body: "Envoi manuel\\nAvec une deuxième ligne." },
        { name: "limite", body: "{{name}}".repeat(12) }
    ];
    const f = fixture({ native: true, withCommands: false, stored: new Map([[key, tags]]) });
    f.module.buttons[0].onPress();
    f.press("direct");
    f.press("Utiliser le modèle");
    f.press("Copier le texte");
    assert.deepEqual(f.copied, ["Envoi manuel\nAvec une deuxième ligne."]);
    f.press("Retour au modèle");
    f.press("Retour aux modèles");
    f.press("limite");
    f.press("Utiliser le modèle");
    f.field("name").onSubmit("x".repeat(256));
    assert.match(f.pages.at(-1).sections[0].text, /dépasse 2 000 caractères/);
    assert.equal(f.pages.at(-1).sections[1].buttons.some(button => button.label === "Copier le texte"), false);
});

test("dismissal, option changes, stale templates and account switches invalidate model previews", () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    for (const invalidate of [
        f => f.pages.at(-1).dismiss(),
        f => { f.setEnabled(false); f.setEnabled(true); },
        f => f.stored.set(key, [{ name: "direct", body: "Nouveau texte." }]),
        f => { f.place.currentUserId = secondAccount; }
    ]) {
        const f = fixture({ native: true, withCommands: false, stored: new Map([[key, [{ name: "direct", body: "Ancien texte." }]]]) });
        f.launcher.onPress();
        f.press("direct");
        f.press("Utiliser le modèle");
        const old = f.pages.at(-1).sections[1].buttons[0];
        assert.equal(old.label, "Copier le texte");
        invalidate(f);
        old.onPress();
        assert.deepEqual(f.copied, []);
        assert.equal(f.state.writes, 0);
    }
    const withoutCopy = fixture({ native: true, withCommands: false, canCopy: false,
        stored: new Map([[key, [{ name: "direct", body: "Un modèle." }]]]) });
    withoutCopy.launcher.onPress();
    withoutCopy.press("direct");
    assert.equal(withoutCopy.pages.at(-1).sections[1].buttons.some(button => button.label === "Utiliser le modèle"), false);
});

test("inserts the confirmed model into the same native draft once without requiring Clipboard access", async () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    const completion = Promise.withResolvers();
    let preview;
    const f = fixture({ native: true, withCommands: false, canCopy: false, insertComposer() {
        assert.equal(preview.revoked, true);
        return completion.promise;
    },
        stored: new Map([[key, [{ name: "direct", body: "Salut {{nom}} !\nMessage à relire" }]]]) });
    f.launcher.onPress();
    f.press("direct");
    f.press("Utiliser le modèle");
    f.field("nom").onSubmit("Élodie");
    preview = f.pages.at(-1);
    assert.equal(preview.sections[0].text, "Salut Élodie !\nMessage à relire");
    assert.deepEqual(f.insertions, []);
    f.press("Insérer dans le brouillon");
    f.press("Insérer dans le brouillon");
    assert.deepEqual(f.insertions, [{
        accountId: firstAccount, channelId: f.place.channelId, text: "Salut Élodie !\nMessage à relire"
    }]);
    assert.equal(f.pages.at(-1), preview);
    assert.equal(preview.revoked, true);
    completion.resolve(true);
    await setImmediate();
    assert.equal(preview.revoked, true);
    assert.match(f.notices.at(-1), /inséré dans le brouillon/u);
    assert.deepEqual(f.copied, []);
    assert.equal(f.commands.size, 0);
    assert.equal(f.state.writes, 0);
});

test("rejects insertion when the preview, template version, foreground account or origin channel is stale", async () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    for (const change of [
        f => { f.place.channelId = "423456789012345678"; },
        f => { f.place.currentUserId = secondAccount; },
        f => f.pages.at(-1).dismiss(),
        f => f.stored.set(key, [{ name: "direct", body: "Texte révisé." }])
    ]) {
        const f = fixture({ native: true, insertComposer: async () => true,
            stored: new Map([[key, [{ name: "direct", body: "Relire avant envoi." }]]]) });
        f.launcher.onPress();
        f.press("direct");
        f.press("Utiliser le modèle");
        const button = f.pages.at(-1).sections[1].buttons.find(entry => entry.label === "Insérer dans le brouillon");
        assert.ok(button);
        change(f);
        button.onPress();
        await setImmediate();
        assert.deepEqual(f.insertions, []);
    }
});

test("keeps the preview and copy available if the native composer rejects the insertion", async () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    for (const [insertComposer, notice] of [
        [async () => false, /n’a pas confirmé/u],
        [async () => { throw new Error("composer unavailable"); }, /Impossible d’insérer/u]
    ]) {
        const f = fixture({ native: true, insertComposer,
            stored: new Map([[key, [{ name: "direct", body: "À relire {{nom}}." }]]]) });
        f.launcher.onPress();
        f.press("direct");
        f.press("Utiliser le modèle");
        f.field("nom").onSubmit("Élodie");
        const preview = f.pages.at(-1);
        f.press("Insérer dans le brouillon");
        assert.equal(preview.revoked, true);
        await setImmediate();
        assert.notEqual(f.pages.at(-1), preview);
        assert.equal(f.pages.at(-1).title, preview.title);
        assert.equal(f.pages.at(-1).sections[0].text, preview.sections[0].text);
        assert.match(f.notices.at(-1), notice);
        f.press("Copier le texte");
        assert.deepEqual(f.copied, ["À relire Élodie."]);
    }
});

test("composer failure cannot replace a reopened manager or restore a preview across a scope change", async () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    for (const change of [
        f => f.launcher.onPress(),
        f => { f.place.channelId = "423456789012345678"; },
        f => { f.place.currentUserId = secondAccount; f.switchAccount(secondAccount); },
        f => { f.setEnabled(false); f.setEnabled(true); },
        f => { f.stored.set(key, [{ name: "direct", body: "Modèle remplacé." }]); }
    ]) {
        const completion = Promise.withResolvers();
        const f = fixture({ native: true, insertComposer: () => completion.promise,
            stored: new Map([[key, [{ name: "direct", body: "À relire." }]]]) });
        f.launcher.onPress();
        f.press("direct");
        f.press("Utiliser le modèle");
        f.press("Insérer dans le brouillon");
        change(f);
        const last = f.pages.at(-1);
        completion.resolve(false);
        await setImmediate();
        assert.equal(f.pages.at(-1), last);
        assert.equal(f.insertions.length, 1);
    }
});

test("hides insertion for oversized Unicode results or an unverified origin channel", () => {
    const key = "midnightcord.tags.v1:" + firstAccount;
    for (const [body, missingChannel] of [["界".repeat(1500), false], ["Relire avant envoi.", true]]) {
        const f = fixture({ native: true, insertComposer: async () => true,
            stored: new Map([[key, [{ name: "direct", body }]]]) });
        if (missingChannel) f.place.channelId = null;
        f.launcher.onPress();
        f.press("direct");
        f.press("Utiliser le modèle");
        const preview = f.pages.at(-1);
        assert.equal(preview.sections[0].text, body);
        assert.equal(preview.sections[1].buttons.some(button => button.label === "Insérer dans le brouillon"), false);
        assert.equal(preview.sections[1].buttons.some(button => button.label === "Copier le texte"), true);
    }
});
