/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerEventLogsMentions } from "../event-logs-mentions.mts";
import { messageLogCacheRetryMs } from "../message-log-cache-scope.mts";

const account = "123456789012345678";
const another = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const peer = "523456789012345678";
const message = "623456789012345678";
const otherChannel = "723456789012345678";
const editedAt = "2026-01-02T03:04:05.001+00:00";
const privateFixture = "Test body must never be shown or copied";
const openMentionTitle = "Ouvrir cette mention dans Discord";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");
const archiveKey = id => `midnightcord.event-logs-mentions.v1:${id}`;

function deferred() {
    let resolve;
    const promise = new Promise(settle => { resolve = settle; });
    return { promise, resolve };
}

function fixture(t, { saveFiles = false, deletes = false, edits = false, headerButtons = false, pageOnClose = false, pageInput = false,
    commandsAvailable = true, navigation = false, archives } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(
        "CREATE TABLE meta(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
        + "CREATE TABLE channels(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
        + "CREATE TABLE messages(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
    );
    const put = Object.fromEntries(["meta", "channels", "messages"].map(name =>
        [name, db.prepare("INSERT OR REPLACE INTO " + name + "(k,v) VALUES (?,?)")]));
    const encode = obj => Buffer.from(JSON.stringify(obj));
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const queries = [];
    const pages = [];
    const copies = [];
    const opened = [];
    const toasts = [];
    const replies = [];
    const sheets = [];
    const downloads = [];
    const headers = [];
    const sleeps = [];
    const storageReads = [];
    const gateway = { messageCreate: {}, ...(edits && { messageUpdate: {} }), ...(deletes && { messageDelete: {}, messageDeleteBulk: {} }) };
    const hooks = new Map();
    let schema, command, switched, unloaded;
    let removed = 0;
    let nextSqlGate, nextSheetGate, nextDownloadGate;
    const settings = {};
    const host = {
        gateway,
        hook(point, listeners) {
            assert.ok(Object.values(gateway).includes(point));
            assert.deepEqual(Object.keys(listeners), ["after"]);
            hooks.set(point, listeners.after);
        },
        settings: { define(spec) {
            schema = spec;
            for (const [key, option] of Object.entries(schema)) if (option.type === "switch") settings[key] = option.default;
            return settings;
        } },
        ...(commandsAvailable && { commands: { register(spec) { command = spec; return () => { removed++; }; } } }),
        ...(archives && { storage: {
            get(id) { storageReads.push(id); return archives.get(id); },
            set(id, content) { archives.set(id, content); },
            delete(id) { archives.delete(id); }
        } }),
        stores: { async sql(query, ...args) {
            const rows = db.prepare(query).all(...args).map(row => ({ ...row }));
            queries.push({ args, rows });
            const gate = nextSqlGate;
            nextSqlGate = undefined;
            if (gate) await gate;
            return rows;
        } },
        sleep(ms) {
            assert.equal(ms > 0 && ms <= 1000, true);
            const wait = deferred();
            sleeps.push({ ms, ...wait });
            return wait.promise;
        },
        onAccountSwitch(fn) { switched = fn; },
        onUnload(fn) { unloaded = fn; },
        ui: {
            currentPlace: () => ({ ...place }),
            ...(pageOnClose && { supportsRevocablePageOnClose: true }),
            ...(pageInput && { supportsRevocablePageInput: true }),
            async showSheet(spec) {
                sheets.push(spec);
                const gate = nextSheetGate;
                nextSheetGate = undefined;
                return gate ? await gate : 0;
            },
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; } };
            },
            copy(text) { copies.push(text); },
            ...(navigation && { openUrl(url) { opened.push(url); } }),
            toast(text) { toasts.push(text); },
            ...(headerButtons && {
                addHeaderButton(spec) {
                    const shown = { ...spec, removed: false };
                    headers.push(shown);
                    return () => { shown.removed = true; };
                }
            }),
            ...(saveFiles && {
                async offerFileDownload({ filename, data }) {
                    assert.ok(data instanceof Uint8Array);
                    downloads.push({ filename, data: Buffer.from(data) });
                    const gate = nextDownloadGate;
                    nextDownloadGate = undefined;
                    return gate ? await gate : "saved";
                }
            })
        }
    };
    const descriptor = registerEventLogsMentions(host);
    const flush = async () => { await new Promise(resolve => setImmediate(resolve)); };
    function run(action, fields = {}) {
        assert.equal(command.name, "midnightcord-mentions");
        command.execute("", {
            channelId: channel, guildId: guild, currentUserId: null, subcommand: [action], reply(text) { replies.push(text); }, ...fields
        });
    }
    function owner(id = account) { put.meta.run("me", encode({ id })); }
    function setChannel(fields = {}) { put.channels.run(key(guild, channel), encode({ id: channel, guild_id: guild, type: 0, ...fields })); }
    function event(id = message, fields = {}) {
        return { id, channel_id: channel, guild_id: guild, author: { id: peer }, mentions: [{ id: account }], ...fields };
    }
    function cache(eventOptions = event(), fields = {}) {
        put.messages.run(key(channel, eventOptions.id), encode({ type: 0, content: privateFixture, ...eventOptions, ...fields }));
    }
    owner();
    setChannel();
    return {
        settings, schema, place, queries, pages, copies, opened, toasts, replies, sheets, sleeps, downloads, headers, descriptor, storageReads,
        run, flush, owner, setChannel, event, cache,
        cacheMalformed() { put.messages.run(key(channel, message), Buffer.from("{invalid")); },
        removeCached(id = message) { db.prepare("DELETE FROM messages WHERE k=?").run(key(channel, id)); },
        push(eventOptions = event(), ok = true) { hooks.get(gateway.messageCreate)(eventOptions, ok); },
        pushEdit(eventOptions = event(), ok = true) { hooks.get(gateway.messageUpdate)(eventOptions, ok); },
        pushDelete(eventOptions = event(), ok = true) {
            hooks.get(Array.isArray(eventOptions.ids) ? gateway.messageDeleteBulk : gateway.messageDelete)(eventOptions, ok);
        },
        set(enabled) { settings.eventLogsMentionsEnabled = enabled; schema.eventLogsMentionsEnabled.onChange(); },
        setHeader(visible) { settings.eventLogsMentionsHeader = visible; schema.eventLogsMentionsHeader.onChange(); },
        keep(enabled) { settings.eventLogsMentionsKeep = enabled; schema.eventLogsMentionsKeep.onChange(); },
        switchTo(id) { place.currentUserId = id; switched(id); },
        unload() { unloaded(); },
        removed: () => removed,
        last: () => pages.at(-1),
        cover(page) {
            page.covered = true;
            return () => { page.covered = false; };
        },
        visible: page => !page.covered && !page.revoked,
        click(label, page = pages.at(-1)) {
            const button = page.sections.flatMap(section => section.buttons ?? []).find(item => item.label === label);
            assert.ok(button, "Missing " + label);
            button.onPress();
        },
        pauseNextRead() { const gate = deferred(); nextSqlGate = gate.promise; return gate; },
        pauseConsent() { const gate = deferred(); nextSheetGate = gate.promise; return gate; },
        pauseDownload() { const gate = deferred(); nextDownloadGate = gate.promise; return gate; }
    };
}

test("keeps verified mention metadata on request and restores it without copying a stale link or notifying", async t => {
    const archives = new Map();
    const original = fixture(t, { archives, deletes: true, commandsAvailable: false });
    original.set(true);
    original.keep(true);
    original.schema.eventLogsMentionsOpen.onPress();
    await original.flush();
    assert.match(original.sheets[0].text, /80 dernières mentions vérifiées/);
    original.cache();
    original.push();
    await original.flush();
    const recorded = JSON.parse(archives.get(archiveKey(account)));
    assert.equal(recorded.accountId, account);
    const [savedChannel] = recorded.channels;
    const [entry] = savedChannel.entries;
    assert.deepEqual(savedChannel, { guildId: guild, channelId: channel,
        entries: [{ id: message, authorId: peer, receivedAt: entry.receivedAt, kind: "received" }] });
    assert.doesNotMatch(archives.get(archiveKey(account)), new RegExp(privateFixture));
    original.unload();

    const reopened = fixture(t, { archives, deletes: true });
    reopened.set(true);
    reopened.keep(true);
    const denied = reopened.pauseConsent();
    reopened.run("demarrer");
    await reopened.flush();
    denied.resolve(1);
    await reopened.flush();
    assert.deepEqual(reopened.storageReads, []);
    reopened.run("demarrer");
    await reopened.flush();
    assert.match(reopened.last().sections[0].text, /^Mention directe/);
    assert.doesNotMatch(reopened.last().sections[0].text, /Nouvelle/);
    reopened.click("Copier le lien");
    await reopened.flush();
    assert.deepEqual(reopened.copies, []);
    reopened.pushDelete();
    await reopened.flush();
    assert.ok(JSON.parse(archives.get(archiveKey(account))).channels[0].entries[0].deletedAt >= entry.receivedAt);
    reopened.click("Actualiser");
    assert.match(reopened.last().sections[0].text, /Message supprimé/);
    assert.ok(!reopened.last().sections.flatMap(row => row.buttons ?? []).some(button => button.label === "Copier le lien"));
});

test("erases only the verified channel archive after confirmation and preserves a newer copy", async t => {
    const entry = { id: message, authorId: peer, kind: "received", receivedAt: Date.now() - 1000 };
    const elsewhere = { guildId: guild, channelId: otherChannel, entries: [entry] };
    const raw = { version: 1, accountId: account, channels: [{ guildId: guild, channelId: channel, entries: [entry] }, elsewhere] };
    const archives = new Map([[archiveKey(account), JSON.stringify(raw)], [archiveKey(another), "unrelated"]]);
    const f = fixture(t, { archives });
    f.set(true);
    f.keep(true);
    f.run("demarrer");
    await f.flush();
    const pending = f.pauseConsent();
    f.click("Effacer les mentions enregistrées de ce salon");
    await f.flush();
    const newer = JSON.stringify({ ...raw, channels: [raw.channels[0], { ...elsewhere, entries: [{ ...entry, kind: "edited" }] }] });
    archives.set(archiveKey(account), newer);
    pending.resolve(0);
    await f.flush();
    assert.equal(archives.get(archiveKey(account)), newer);
    assert.match(f.toasts.at(-1), /ont changé/);
    f.click("Effacer les mentions enregistrées de ce salon");
    await f.flush();
    assert.deepEqual(JSON.parse(archives.get(archiveKey(account))).channels, [JSON.parse(newer).channels[1]]);
    assert.equal(archives.get(archiveKey(another)), "unrelated");
    assert.match(f.last().sections[0].text, /Aucune mention/);
});

test("ignores a foreign-account or wrong-server archive and late mentions from the prior account", async t => {
    const archive = { version: 1, accountId: another, channels: [{ guildId: guild, channelId: channel,
        entries: [{ id: message, authorId: peer, kind: "received", receivedAt: Date.now() - 1000 }] }] };
    const archives = new Map([[archiveKey(account), JSON.stringify(archive)]]);
    const f = fixture(t, { archives });
    f.set(true);
    f.keep(true);
    f.run("demarrer");
    await f.flush();
    assert.match(f.last().sections[0].text, /Aucune mention/);
    assert.match(f.toasts.at(-1), /Impossible de relire/);
    f.run("effacer");
    const wrongServer = JSON.stringify({ ...archive, accountId: account, channels: [{ ...archive.channels[0], guildId: otherChannel }] });
    archives.set(archiveKey(account), wrongServer);
    f.run("demarrer");
    await f.flush();
    assert.match(f.last().sections[0].text, /Aucune mention/);
    assert.match(f.toasts.at(-1), /Impossible de relire/);
    f.cache();
    f.push();
    await f.flush();
    f.click("Actualiser");
    assert.match(f.last().sections[0].text, /^Mention directe/);
    assert.equal(archives.get(archiveKey(account)), wrongServer);

    const second = f.event("823456789012345678");
    f.cache(second);
    const gate = f.pauseNextRead();
    f.push(second);
    f.switchTo(another);
    gate.resolve();
    await f.flush();
    assert.equal(archives.get(archiveKey(account)), wrongServer);
    assert.equal(archives.has(archiveKey(another)), false);
    assert.ok(f.last().revoked);
});

test("logs only a positively matched and explicitly approved direct mention and copies its scoped source", async t => {
    const f = fixture(t);
    const m = f.event(message, { author: { id: peer, displayName: privateFixture } });
    Object.defineProperty(m, "content", { get() { assert.fail("Gateway content was consulted"); } });
    f.cache(f.event());
    f.push(m);
    f.run("demarrer");
    await f.flush();
    assert.equal(f.sheets.length, 0);
    assert.equal(f.queries.length, 0);
    f.set(true);
    f.run("demarrer", { currentUserId: another });
    assert.equal(f.queries.length, 0);

    f.run("demarrer");
    await f.flush();
    assert.equal(f.sheets.length, 1);
    assert.match(f.last().sections[0].text, /Aucune mention/);
    assert.ok(!f.last().sections.flatMap(row => row.buttons ?? []).some(button => button.label === "Exporter les mentions"));
    const initial = f.last();
    f.push(m);
    f.push(m);
    await f.flush();
    assert.equal(f.queries.length, 2);
    assert.deepEqual(f.queries[1], {
        args: [account, key(guild, channel), channel, guild, key(channel, message), message, peer],
        rows: [{ result: "verified" }]
    });
    f.click("Actualiser");
    assert.equal(initial.revoked, true);
    assert.match(f.last().sections[0].text, /^Mention directe/);
    assert.equal(f.last().sections.filter(row => row.text?.includes(privateFixture)).length, 0);
    f.click("Copier le lien");
    await f.flush();
    assert.deepEqual(f.copies, ["https://discord.com/channels/" + guild + "/" + channel + "/" + message]);
    assert.deepEqual(f.queries.at(-1).rows, [{ result: "verified" }]);
});

async function displayMention(f) {
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();
    f.run("afficher");
    return f.last();
}

test("opens only the exact live mention selected in a revocable native journal page", async t => {
    const f = fixture(t, { navigation: true, pageOnClose: true });
    const page = await displayMention(f);
    const before = f.queries.length;
    const verified = { args: [account, key(guild, channel), channel, guild, key(channel, message), message, peer],
        rows: [{ result: "verified" }] };
    assert.deepEqual(f.opened, []);
    const read = f.pauseNextRead();
    f.click(openMentionTitle, page);
    f.click(openMentionTitle, page);
    assert.deepEqual(f.opened, []);
    assert.deepEqual(f.queries.slice(before), [verified]);
    read.resolve();
    await f.flush();
    assert.deepEqual(f.opened, ["discord://-/channels/" + guild + "/" + channel + "/" + message]);
    assert.deepEqual(f.copies, []);
    assert.ok(page.revoked);
    f.click(openMentionTitle, page);
    await f.flush();
    assert.equal(f.opened.length, 1);
    assert.equal(f.queries.length, before + 1);
});

test("requires both native navigation and close detection to offer opening a mention", async t => {
    for (const options of [{ navigation: true }, { pageOnClose: true }]) {
        const f = fixture(t, options);
        const page = await displayMention(f);
        const labels = page.sections.flatMap(section => (section.buttons ?? []).map(button => button.label));
        assert.ok(labels.includes("Copier le lien"));
        assert.ok(!labels.includes(openMentionTitle));
        assert.deepEqual(f.opened, []);
    }
});

test("refuses opening entries whose exact message is absent, no longer a mention, or attributed to another author", async t => {
    const changes = [
        f => f.removeCached(),
        f => f.cache(f.event(message, { mentions: [] })),
        f => f.cache(f.event(message, { author: { id: another } }))
    ];
    for (const change of changes) {
        const f = fixture(t, { navigation: true, pageOnClose: true });
        const page = await displayMention(f);
        change(f);
        f.click(openMentionTitle, page);
        await f.flush();
        assert.deepEqual(f.opened, []);
        assert.match(f.toasts.at(-1), /n’est plus disponible/);
        assert.equal(page.revoked, false);
    }
});

test("revokes a verified but pending opening on change of account, channel, view, or mention", async t => {
    let now = Date.parse("2026-01-02T03:04:05.000Z");
    t.mock.method(Date, "now", () => now);
    const changes = [
        ["account", f => { f.switchTo(another); f.switchTo(account); }],
        ["channel", f => { f.place.channelId = otherChannel; }],
        ["closed page", (_f, page) => page.onClose()],
        ["different filter", (f, page) => f.click("Messages modifiés", page)],
        ["edit", f => f.pushEdit(f.event(message, { edited_timestamp: editedAt, mentions: [] }))],
        ["deletion", f => f.pushDelete()],
        ["expiry", () => { now += 30 * 60_000; }]
    ];
    for (const [label, change] of changes) {
        const f = fixture(t, { navigation: true, pageOnClose: true, deletes: true, edits: true });
        const page = await displayMention(f);
        const read = f.pauseNextRead();
        f.click(openMentionTitle, page);
        assert.deepEqual(f.queries.at(-1).rows, [{ result: "verified" }], label);
        change(f, page);
        read.resolve();
        await f.flush();
        assert.deepEqual(f.opened, [], label);
        if (label === "deletion") {
            f.click("Actualiser", page);
            const buttons = f.last().sections.flatMap(section => section.buttons ?? []);
            assert.ok(buttons.every(button => button.label !== openMentionTitle));
        }
    }
});

test("copies only an explicit author, username or channel field of an exact verified mention", async t => {
    const f = fixture(t, { pageOnClose: true });
    const username = "visible.author_7";
    f.set(true);
    f.run("demarrer");
    await f.flush();
    const source = f.event(message, { author: { id: peer, username, global_name: privateFixture } });
    f.cache(source);
    f.push();
    await f.flush();
    f.click("Actualiser");
    const shown = f.last();
    assert.doesNotMatch(JSON.stringify(shown.sections), new RegExp([username, peer, privateFixture].join("|")));

    for (const [option, value, projection] of [
        [0, peer, { result: "verified" }], [1, username, { username }], [2, channel, { result: "verified" }]
    ]) {
        const answer = f.pauseConsent();
        const before = f.copies.length;
        const reads = f.queries.length;
        f.click("Copier des informations");
        await f.flush();
        assert.deepEqual(f.sheets.at(-1).options, [
            "Copier l’identifiant de l’auteur", "Copier le nom d’utilisateur", "Copier l’identifiant du salon", "Annuler"
        ]);
        assert.equal(f.copies.length, before);
        assert.equal(f.queries.length, reads);
        answer.resolve(option);
        await f.flush();
        assert.equal(f.copies.length, before + 1);
        assert.equal(f.copies.at(-1), value);
        assert.deepEqual(f.queries.at(-1), {
            args: [account, key(guild, channel), channel, guild, key(channel, message), message, peer],
            rows: [projection]
        });
    }

    for (const unsafe of ["a\0b", "id\n", "https://example.test", "outil".repeat(12), { value: username }]) {
        f.cache(f.event(message, { author: { id: peer, username: unsafe } }));
        const answer = f.pauseConsent();
        f.click("Copier des informations");
        answer.resolve(1);
        await f.flush();
        assert.deepEqual(f.copies, [peer, username, channel]);
        assert.match(f.toasts.at(-1), /nom d’utilisateur vérifié.*indisponible/);
    }
});

test("refuses a stale or unproven mention copy while the information sheet or scoped cache read is pending", async t => {
    for (const invalidated of ["cancel", "closed", "filter", "account", "channel", "author", "mention", "edit", "delete"]) {
        const f = fixture(t, { pageOnClose: true, deletes: true, edits: true });
        f.set(true);
        f.run("demarrer");
        await f.flush();
        f.cache(f.event(message, { author: { id: peer, username: "visible_author" } }));
        f.push();
        await f.flush();
        f.click("Actualiser");
        const shown = f.last();
        const decision = f.pauseConsent();
        f.click("Copier des informations", shown);
        if (invalidated === "closed") shown.onClose();
        if (invalidated === "filter") f.click("Messages modifiés", shown);
        if (invalidated === "account") f.switchTo(another);
        if (invalidated === "channel") f.place.channelId = otherChannel;
        if (invalidated === "author") f.cache(f.event(message, { author: { id: another, username: "autre_auteur" } }));
        if (invalidated === "mention") f.cache(f.event(message, { mentions: [] }));
        const pending = f.pauseNextRead();
        decision.resolve(invalidated === "cancel" ? 3 : 1);
        await f.flush();
        if (invalidated === "delete") f.pushDelete();
        if (invalidated === "edit") f.pushEdit(f.event(message, { edited_timestamp: editedAt, mentions: [] }));
        pending.resolve();
        await f.flush();
        assert.deepEqual(f.copies, [], invalidated);
    }
});

test("previews only explicitly selected and freshly proven mention text", async t => {
    const f = fixture(t);
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();
    f.run("afficher");
    const list = f.last();
    assert.deepEqual(f.queries.at(-1).rows, [{ result: "verified" }]);
    assert.doesNotMatch(JSON.stringify(list.sections), new RegExp(privateFixture));

    const edited = "Un texte **littéral** et 👩‍💻\nbonne suite";
    f.cache(f.event(), { content: edited, attachments: [{ filename: "image-secrète.png", url: "https://example.test/secret" }] });
    f.click("Voir l’aperçu", list);
    f.click("Voir l’aperçu", list);
    await f.flush();
    const shown = f.last();
    assert.equal(shown.title, "Aperçu de la mention");
    assert.equal(list.revoked, true);
    assert.deepEqual(f.queries.at(-1).args, [account, key(guild, channel), channel, guild, key(channel, message), message, peer]);
    assert.equal(shown.sections[0].text, edited);
    assert.doesNotMatch(JSON.stringify(shown.sections), /image-secrète|example\.test/);
    assert.deepEqual(f.copies, []);

    f.click("Retour aux mentions", shown);
    assert.equal(shown.revoked, true);
    assert.doesNotMatch(JSON.stringify(f.last().sections), /Un texte/);
    const queryCount = f.queries.length;
    f.click("Voir l’aperçu", list);
    f.click("Retour aux mentions", shown);
    assert.equal(f.queries.length, queryCount);
});

test("masks spoilers, SecretGuard findings and raw URL forms, then bounds literal Unicode previews", async t => {
    const f = fixture(t);
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();
    f.run("afficher");

    for (const [content, masked] of [
        ["Texte ||un spoiler sur\nplusieurs lignes||", "spoiler masqué"],
        ["Un ||spoiler inachevé", "spoiler masqué"],
        ["client_secret=ArtifactG7R95v9Q_zTk", "donnée sensible masquée"],
        ["[lien](https://exemple.fr/a?token=abcdef)", "lien masqué"],
        ["<ftp://exemple.fr/a>", "lien masqué"],
        ["//exemple.fr/a", "lien masqué"],
        ["exemple.fr/a", "lien masqué"],
        ["127.0.0.1:8123/a", "lien masqué"],
        ["voir h\u200Bttps://exemple.fr/a", "lien masqué"]
    ]) {
        f.cache(f.event(), { content });
        f.click("Voir l’aperçu");
        await f.flush();
        assert.match(f.last().sections[0].text, new RegExp(masked));
        assert.ok(!JSON.stringify(f.last().sections).includes(content));
        f.click("Retour aux mentions");
    }

    const prefix = "A".repeat(1_998);
    f.cache(f.event(), { content: "\u202E" + prefix + "🧪 texte" });
    f.click("Voir l’aperçu");
    await f.flush();
    assert.equal(f.last().sections[0].text, prefix + "…");
});

test("does not open a preview after the row, account, channel or original author ceases to be proven", async t => {
    const f = fixture(t);
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();
    f.run("afficher");
    const list = f.last();
    for (const fields of [
        { author: { id: another } }, { deleted: true }, { redacted: true }, { flags: 1 << 6 }, { id: otherChannel },
        { mentions: [] }, { guild_id: another }, { channel_id: otherChannel }, { content: ["pas du texte"] },
        { content: "x".repeat(4_001) }, { content: "nul\0ici" }
    ]) {
        f.cache(f.event(), fields);
        f.click("Voir l’aperçu");
        await f.flush();
        assert.deepEqual(f.queries.at(-1).rows, []);
        assert.equal(f.last(), list);
    }
    f.cacheMalformed();
    f.click("Voir l’aperçu");
    await f.flush();
    assert.equal(f.last(), list);
    f.cache();
    f.setChannel({ nsfw: true });
    f.click("Voir l’aperçu");
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, []);
    f.setChannel();
    f.owner(another);
    f.click("Voir l’aperçu");
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, []);
    f.owner();
    f.removeCached();
    f.click("Voir l’aperçu");
    await f.flush();
    assert.ok(!list.revoked);
    assert.equal(f.last(), list);
    assert.match(f.toasts.at(-1), /Aucun aperçu/);
});

test("discarded preview results and callbacks cannot reopen a replaced, stopped or covered mention", async t => {
    const f = fixture(t, { deletes: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();
    f.run("afficher");

    const inFlight = f.pauseNextRead();
    f.click("Voir l’aperçu");
    f.click("Actualiser");
    const newList = f.last();
    inFlight.resolve();
    await f.flush();
    assert.equal(f.last(), newList);
    f.click("Voir l’aperçu");
    await f.flush();
    const preview = f.last();
    assert.equal(preview.title, "Aperçu de la mention");
    const uncover = f.cover(preview);
    f.pushDelete(f.event(message, { channel_id: otherChannel }));
    assert.equal(preview.revoked, false);
    f.pushDelete({ channel_id: channel, guild_id: guild, ids: [message] });
    uncover();
    assert.equal(f.visible(preview), false);
    f.click("Retour aux mentions", preview);
    assert.equal(f.last(), preview);
    f.run("afficher");
    assert.ok(!f.last().sections.flatMap(row => row.buttons ?? []).some(button => button.label === "Voir l’aperçu"));

    const second = f.event("823456789012345678");
    f.cache(second);
    f.push(second);
    await f.flush();
    f.run("afficher");
    const deletedFlight = f.pauseNextRead();
    const beforeDelete = f.last();
    f.click("Voir l’aperçu");
    f.pushDelete(second);
    deletedFlight.resolve();
    await f.flush();
    assert.equal(f.last(), beforeDelete);
    const count = f.queries.length;
    f.click("Voir l’aperçu");
    assert.equal(f.queries.length, count);

    const third = f.event("923456789012345678");
    f.cache(third);
    f.push(third);
    await f.flush();
    f.run("afficher");
    const pending = f.pauseNextRead();
    f.click("Voir l’aperçu");
    const leaving = f.last();
    f.switchTo(another);
    f.switchTo(account);
    pending.resolve();
    await f.flush();
    assert.equal(leaving.revoked, true);
    assert.equal(f.last(), leaving);
});

test("revokes private text at its preview deadline, on channel navigation, and on unload", async t => {
    let now = Date.parse("2026-01-02T03:04:05.000Z");
    t.mock.method(Date, "now", () => now);
    const f = fixture(t);
    f.set(true);
    async function openPreview() {
        f.run("demarrer");
        await f.flush();
        f.cache();
        f.push();
        await f.flush();
        f.run("afficher");
        f.click("Voir l’aperçu");
        await f.flush();
        return f.last();
    }
    const expired = await openPreview();
    now += 30_000;
    f.sleeps.at(-1).resolve();
    await f.flush();
    assert.equal(expired.revoked, true);

    const departed = await openPreview();
    f.place.channelId = otherChannel;
    f.sleeps.at(-1).resolve();
    await f.flush();
    assert.equal(departed.revoked, true);

    f.place.channelId = channel;
    const unloaded = await openPreview();
    f.unload();
    assert.equal(unloaded.revoked, true);
});

test("rejects unsuccessful events, inactive channels and claims that don't match the foreground cache", async t => {
    const f = fixture(t);
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push(f.event(), false);
    f.push(f.event(message, { channel_id: otherChannel }));
    f.push(f.event(message, { guild_id: undefined }));
    f.push(f.event(message, { author: { id: account } }));
    f.push(f.event(message, { mentions: [{ id: another }], mention_everyone: true }));
    assert.equal(f.queries.length, 1);

    for (const fields of [
        { mentions: [{ id: another }] }, { flags: 1 << 6 }, { deleted: true },
        { id: otherChannel }, { channel_id: otherChannel }, { author: { id: another } }
    ]) {
        f.cache(f.event(), fields);
        f.push();
        await f.flush();
        assert.deepEqual(f.queries.at(-1).rows, []);
    }
    f.cacheMalformed();
    f.push();
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, []);
    f.owner(another);
    f.removeCached();
    f.push();
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, []);
    assert.deepEqual(f.sleeps.map(wait => wait.ms), [1_000]);
    f.run("afficher");
    assert.match(f.last().sections[0].text, /Aucune mention/);
});

test("revokes consent and pending copy when account or channel changes, or the source disappears", async t => {
    const f = fixture(t);
    f.set(true);
    const pending = f.pauseConsent();
    f.run("demarrer");
    await f.flush();
    f.switchTo(another);
    f.switchTo(account);
    pending.resolve(0);
    await f.flush();
    assert.equal(f.pages.length, 0);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();
    f.run("afficher");
    const page = f.last();

    f.cache(f.event(), { mentions: [] });
    f.click("Copier le lien");
    await f.flush();
    assert.deepEqual(f.copies, []);
    assert.match(f.toasts.at(-1), /n’est plus disponible/);
    f.cache();
    const read = f.pauseNextRead();
    const previousCount = f.queries.length;
    f.click("Copier le lien", page);
    f.click("Copier le lien", page);
    assert.equal(f.queries.length, previousCount + 1);
    f.place.channelId = otherChannel;
    f.sleeps.shift().resolve();
    await f.flush();
    f.place.channelId = channel;
    read.resolve();
    await f.flush();
    f.click("Copier le lien", page);
    await f.flush();
    assert.deepEqual(f.copies, []);
    assert.equal(page.revoked, true);
    f.run("afficher");
    assert.match(f.replies.at(-1), /Démarre le journal/);
});

test("requires a standard cache-verified guild text channel and disposes settings, pages and pending events", async t => {
    const f = fixture(t);
    f.set(true);
    for (const channelFields of [{ type: 11 }, { nsfw: true }, { guild_id: another }]) {
        f.setChannel(channelFields);
        f.run("demarrer");
        await f.flush();
    }
    assert.equal(f.sheets.length, 0);
    f.setChannel();
    const cancelChoice = f.pauseConsent();
    f.run("demarrer");
    await f.flush();
    cancelChoice.resolve(1);
    await f.flush();
    assert.equal(f.pages.length, 0);

    f.run("demarrer");
    await f.flush();
    const oldPage = f.last();
    const read = f.pauseNextRead();
    f.cache();
    f.push();
    f.run("effacer");
    assert.match(f.replies.at(-1), /effacé/);
    assert.equal(oldPage.revoked, true);
    f.run("demarrer");
    await f.flush();
    read.resolve();
    await f.flush();
    f.run("afficher");
    assert.match(f.last().sections[0].text, /Aucune mention/);
    f.set(false);
    assert.equal(f.last().revoked, true);
    f.unload();
    assert.equal(f.removed(), 1);
});

test("checks one absent exact cache row again after the bounded delay and never retries to copy a missing link", async t => {
    const f = fixture(t);
    f.set(true);
    f.run("demarrer");
    await f.flush();

    f.push();
    await f.flush();
    const first = f.queries.at(-1);
    assert.deepEqual(first.rows, [{ result: "absent" }]);
    assert.deepEqual(f.sleeps.map(wait => wait.ms), [1_000, messageLogCacheRetryMs]);
    f.push();
    assert.equal(f.queries.length, 2);
    f.cache();
    f.sleeps.at(-1).resolve();
    await f.flush();
    assert.equal(f.queries.length, 3);
    assert.deepEqual(f.queries.at(-1), { args: first.args, rows: [{ result: "verified" }] });
    f.run("afficher");
    assert.match(f.last().sections[0].text, /^Mention directe/);

    f.removeCached();
    f.click("Copier le lien");
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, [{ result: "absent" }]);
    assert.deepEqual(f.sleeps.map(wait => wait.ms), [1_000, messageLogCacheRetryMs]);
    assert.deepEqual(f.copies, []);
    assert.match(f.toasts.at(-1), /n’est plus disponible/);
});

test("gives up after a single miss and cancels a retained retry on channel leave or account switch", async t => {
    const f = fixture(t);
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.push();
    await f.flush();
    f.sleeps.at(-1).resolve();
    await f.flush();
    assert.equal(f.queries.length, 3);
    assert.deepEqual(f.queries.at(-1).rows, [{ result: "absent" }]);
    assert.deepEqual(f.sleeps.map(wait => wait.ms), [1_000, messageLogCacheRetryMs]);
    f.run("afficher");
    assert.match(f.last().sections[0].text, /Aucune mention/);

    f.push();
    await f.flush();
    const oldPage = f.last();
    f.cache();
    f.place.channelId = otherChannel;
    f.sleeps.at(-1).resolve();
    await f.flush();
    assert.equal(f.queries.length, 4);
    assert.equal(oldPage.revoked, true);
    f.place.channelId = channel;
    f.run("demarrer");
    await f.flush();
    f.removeCached();
    f.push();
    await f.flush();
    const pending = f.sleeps.at(-1);
    f.switchTo(another);
    f.switchTo(account);
    f.cache();
    pending.resolve();
    await f.flush();
    assert.equal(f.queries.length, 6);
    f.run("afficher");
    assert.match(f.replies.at(-1), /Démarre le journal/);
});

test("exports at most 80 current, still-visible mentions as timestamped links from one approved cache read", async t => {
    const f = fixture(t, { saveFiles: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.click("Exporter les mentions");
    assert.match(f.toasts.at(-1), /Aucune mention/);
    assert.equal(f.downloads.length, 0);

    const ids = Array.from({ length: 82 }, (_, index) => "623456789012345" + String(index).padStart(3, "0"));
    for (const id of ids) {
        const event = f.event(id);
        f.cache(event);
        f.push(event);
        await f.flush();
    }
    f.run("afficher");
    const pending = f.pauseConsent();
    const queryCount = f.queries.length;
    f.click("Exporter les mentions");
    f.click("Exporter les mentions");
    await f.flush();
    assert.equal(f.sheets.length, 2);
    assert.equal(f.queries.length, queryCount);
    assert.equal(f.downloads.length, 0);

    f.removeCached(ids[81]);
    f.cache(f.event(ids[80]), { mentions: [] });
    pending.resolve(0);
    await f.flush();
    assert.equal(f.queries.length, queryCount + 1);
    assert.equal(f.queries.at(-1).args.length, 4 + 80 * 3);
    assert.equal(f.downloads.length, 1);
    assert.match(f.downloads[0].filename, /^midnightcord_mentions_\d{4}-\d{2}-\d{2}\.txt$/);
    const text = f.downloads[0].data.toString("utf8");
    const lines = text.trimEnd().split("\r\n");
    assert.equal(lines.length, 78);
    assert.ok(lines.every(line => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\thttps:\/\/discord\.com\/channels\//.test(line)));
    assert.deepEqual(lines.map(line => line.split("\t")[1]), ids.slice(2, 80).reverse().map(id => `https://discord.com/channels/${guild}/${channel}/${id}`));
    assert.ok(!text.includes(privateFixture) && !text.includes(peer) && !text.includes(account));
    assert.match(f.toasts.at(-1), /enregistré/);
});

test("requires a fresh channel witness after consent and ignores a cache read from the previous account", async t => {
    const f = fixture(t, { saveFiles: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();

    const declined = f.pauseConsent();
    const queryCount = f.queries.length;
    f.click("Exporter les mentions");
    declined.resolve(1);
    await f.flush();
    assert.equal(f.queries.length, queryCount);
    assert.deepEqual(f.downloads, []);

    const consent = f.pauseConsent();
    f.click("Exporter les mentions");
    f.setChannel({ nsfw: true });
    consent.resolve(0);
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, []);
    assert.deepEqual(f.downloads, []);
    assert.match(f.toasts.at(-1), /salon n’est plus disponible/);

    f.setChannel();
    const pending = f.pauseNextRead();
    const page = f.last();
    f.click("Exporter les mentions");
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, [{ id: null }, { id: message }]);
    f.switchTo(another);
    f.switchTo(account);
    pending.resolve();
    await f.flush();
    assert.equal(page.revoked, true);
    assert.deepEqual(f.downloads, []);
});

test("does not offer a second save until an old native picker finishes or report stale success", async t => {
    const f = fixture(t, { saveFiles: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();

    const open = f.pauseDownload();
    f.click("Exporter les mentions");
    await f.flush();
    assert.equal(f.downloads.length, 1);
    const old = f.last();
    f.click("Actualiser");
    assert.equal(old.revoked, true);
    f.click("Exporter les mentions");
    await f.flush();
    assert.equal(f.downloads.length, 1);

    open.resolve("saved");
    await f.flush();
    assert.ok(!f.toasts.some(toast => toast.includes("enregistré")));
    f.click("Exporter les mentions");
    await f.flush();
    assert.equal(f.downloads.length, 2);
    assert.match(f.toasts.at(-1), /enregistré/);
});

test("records an edit mention only after confirming the handled event's exact cached revision", async t => {
    const f = fixture(t, { edits: true });
    const edited = f.event(message, { edited_timestamp: editedAt });
    Object.defineProperty(edited, "content", { get() { assert.fail("Gateway content was consulted"); } });
    f.set(true);
    f.pushEdit(edited);
    assert.equal(f.queries.length, 0);
    f.run("demarrer");
    await f.flush();
    assert.match(f.sheets[0].text, /messages modifiés/);

    f.pushEdit(edited, false);
    for (const fields of [
        { channel_id: otherChannel }, { guild_id: undefined }, { author: { id: account } },
        { edited_timestamp: "2026-02-31T03:04:05Z" }, { edited_timestamp: null },
        { mentions: [{ id: another }] }
    ]) f.pushEdit(f.event(message, { edited_timestamp: editedAt, ...fields }));
    assert.equal(f.queries.length, 1);

    f.cache(f.event(message, { mentions: [] }));
    f.pushEdit(edited);
    await f.flush();
    const initial = f.queries.at(-1);
    assert.deepEqual(initial.args, [account, key(guild, channel), channel, guild, key(channel, message), message, peer, editedAt]);
    assert.deepEqual(initial.rows, [{ result: "unpublished" }]);
    assert.equal(f.sleeps.at(-1).ms, messageLogCacheRetryMs);
    f.pushEdit(edited);
    assert.equal(f.queries.length, 2);

    f.cache(f.event(message, { edited_timestamp: editedAt }));
    f.sleeps.at(-1).resolve();
    await f.flush();
    assert.deepEqual(f.queries.at(-1), { args: initial.args, rows: [{ result: "verified" }] });
    f.pushEdit(edited);
    f.push(f.event());
    assert.equal(f.queries.length, 3);
    f.run("afficher");
    const rows = f.last().sections.flatMap(row => row.text ?? []);
    assert.equal(rows.filter(text => text.startsWith("Mention dans un message modifié ·")).length, 1);
    assert.ok(!rows.some(text => text.includes(privateFixture)));
});

test("rejects mismatched edit witnesses and cancels a stale revision retry on account switch", async t => {
    const f = fixture(t, { edits: true });
    const edited = f.event(message, { edited_timestamp: editedAt });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache(f.event(message, { edited_timestamp: editedAt, author: { id: another } }));
    f.pushEdit(edited);
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, []);
    assert.deepEqual(f.sleeps.map(wait => wait.ms), [1_000]);

    f.cache(f.event(message, { edited_timestamp: editedAt, mentions: [] }));
    f.pushEdit(edited);
    await f.flush();
    assert.deepEqual(f.queries.at(-1).rows, [{ result: null }]);
    assert.deepEqual(f.sleeps.map(wait => wait.ms), [1_000]);

    f.cache(f.event(message, { edited_timestamp: "2026-01-02T03:04:05.000+00:00" }));
    f.pushEdit(edited);
    await f.flush();
    const count = f.queries.length;
    const retry = f.sleeps.at(-1);
    assert.equal(retry.ms, messageLogCacheRetryMs);
    f.run("afficher");
    assert.match(f.last().sections[0].text, /Aucune mention/);
    f.switchTo(another);
    f.switchTo(account);
    f.cache(f.event(message, { edited_timestamp: editedAt }));
    retry.resolve();
    await f.flush();
    assert.equal(f.queries.length, count);
    f.run("afficher");
    assert.match(f.replies.at(-1), /Démarre le journal/);
});

test("filters and paginates locally and exports only still-verified links from the chosen filter", async t => {
    t.mock.method(Date, "now", () => Date.parse("2026-01-02T03:04:05.000Z"));
    const f = fixture(t, { edits: true, deletes: true, saveFiles: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();

    const ids = Array.from({ length: 4 }, (_, index) => "82345678901234567" + index);
    for (const id of ids) {
        const event = f.event(id, { edited_timestamp: editedAt });
        f.cache(event);
        f.pushEdit(event);
        await f.flush();
    }

    const count = f.queries.length;
    f.click("Messages modifiés");
    const first = f.last();
    assert.equal(first.sections[0].text, "Page 1 sur 2");
    assert.equal(first.sections.filter(row => row.text?.startsWith("Mention dans un message modifié ·")).length, 3);
    f.click("Page suivante");
    assert.equal(f.last().sections[0].text, "Page 2 sur 2");
    assert.equal(f.last().sections.filter(row => row.text?.startsWith("Mention dans un message modifié ·")).length, 1);
    f.click("Nouveaux messages", first);
    assert.equal(f.last().sections[0].text, "Page 2 sur 2");
    assert.equal(f.queries.length, count);

    f.cache(f.event(ids[3], { edited_timestamp: editedAt, author: { id: another } }));
    f.pushDelete(f.event(ids[2]));
    f.click("Exporter les mentions");
    await f.flush();
    assert.match(f.sheets.at(-1).text, /filtre sélectionné/);
    assert.equal(f.queries.length, count + 1);
    const text = f.downloads[0].data.toString("utf8");
    assert.deepEqual(text.trimEnd().split("\r\n").map(line => line.split("\t")[1]),
        ids.slice(0, 2).reverse().map(id => `https://discord.com/channels/${guild}/${channel}/${id}`));
    assert.ok(!text.includes(privateFixture) && !text.includes(peer));

    f.click("Nouveaux messages");
    assert.match(f.last().sections[0].text, /^Mention directe · /);
    assert.ok(f.last().sections.some(row => row.text === "Filtre · Nouveaux messages"));
    f.run("afficher");
    assert.ok(f.last().sections.some(row => row.text === "Filtre · Nouveaux messages"));
    f.switchTo(another);
    f.switchTo(account);
    f.run("demarrer");
    await f.flush();
    assert.ok(f.last().sections.some(row => row.text === "Filtre · Toutes les mentions"));
});

test("an edit of the same scoped mention revokes open and pending text previews", async t => {
    const f = fixture(t, { edits: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();
    f.run("afficher");
    const pending = f.pauseNextRead();
    const list = f.last();
    f.click("Voir l’aperçu");
    f.pushEdit(f.event(message, { edited_timestamp: editedAt, mentions: [] }));
    pending.resolve();
    await f.flush();
    assert.equal(f.last(), list);

    f.click("Voir l’aperçu");
    await f.flush();
    const preview = f.last();
    assert.equal(preview.title, "Aperçu de la mention");
    f.pushEdit(f.event(message, { edited_timestamp: editedAt, channel_id: otherChannel }));
    f.pushEdit(f.event(message, { edited_timestamp: editedAt, author: { id: another } }));
    assert.equal(preview.revoked, false);
    f.pushEdit(f.event(message, { edited_timestamp: editedAt, mentions: [] }));
    assert.equal(preview.revoked, true);
});

test("mounts the optional EventLogs header shortcut only while enabled and revokes older callbacks", async t => {
    const f = fixture(t, { headerButtons: true });
    assert.equal(f.settings.eventLogsMentionsHeader, false);
    assert.deepEqual(f.headers, []);
    f.setHeader(true);
    assert.deepEqual(f.headers, []);
    f.set(true);
    const [first] = f.headers;
    assert.equal(first.label, "Journal des mentions");
    assert.equal(first.icon, "res://ic_mana_link");
    first.onPress();
    await f.flush();
    assert.equal(f.sheets.length, 1);
    assert.equal(f.last().title, "Journal des mentions");

    f.setHeader(false);
    assert.equal(first.removed, true);
    assert.equal(f.last().revoked, false);
    f.run("effacer");
    first.onPress();
    await f.flush();
    assert.equal(f.sheets.length, 1);

    f.setHeader(true);
    const second = f.headers.at(-1);
    assert.notEqual(second, first);
    f.set(false);
    assert.equal(second.removed, true);
    second.onPress();
    await f.flush();
    assert.equal(f.sheets.length, 1);

    f.set(true);
    const third = f.headers.at(-1);
    assert.notEqual(third, second);
    f.unload();
    assert.equal(third.removed, true);
    third.onPress();
    await f.flush();
    assert.equal(f.sheets.length, 1);
});

test("starts and reads an authenticated native mention journal from Settings without local commands", async t => {
    const f = fixture(t, { commandsAvailable: false });
    f.set(true);
    f.schema.eventLogsMentionsOpen.onPress();
    await f.flush();
    assert.equal(f.sheets.length, 1);
    assert.equal(f.last().title, "Journal des mentions");
    const mention = f.event();
    f.cache(mention);
    f.push(mention);
    await f.flush();
    const snapshot = await f.descriptor.timeline(account);
    assert.deepEqual(snapshot.rows.map(row => row.title), ["Mention directe"]);
});

test("acknowledges only a rendered unread page and exports the remaining verified mentions", async t => {
    const f = fixture(t, { saveFiles: true, pageOnClose: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    assert.equal(Object.hasOwn(f.settings, "eventLogsMentionsHeader"), false);
    const ids = Array.from({ length: 4 }, (_, index) => String(823456789012345670n + BigInt(index)));
    for (const id of ids) {
        const incoming = f.event(id);
        f.cache(incoming);
        f.push(incoming);
        await f.flush();
    }
    const bogus = f.event(message);
    f.push(bogus, false);
    f.run("afficher");
    assert.ok(f.last().sections.some(row => row.text === "Mentions non lues dans ce salon · 4"));
    f.click("Mentions non lues");
    const first = f.last();
    assert.equal(first.sections.filter(row => row.text?.endsWith(" · Nouvelle")).length, 3);
    first.onClose();
    f.click("Marquer les mentions affichées comme lues", first);
    f.run("afficher");
    assert.ok(f.last().sections.some(row => row.text === "Mentions non lues dans ce salon · 4"));
    f.click("Page suivante");
    const second = f.last();
    assert.equal(second.sections.filter(row => row.text?.endsWith(" · Nouvelle")).length, 1);

    const queryCount = f.queries.length;
    f.click("Marquer les mentions affichées comme lues", first);
    assert.equal(f.last(), second);
    f.click("Marquer les mentions affichées comme lues", second);
    assert.ok(f.last().sections.some(row => row.text === "Mentions non lues dans ce salon · 3"));
    assert.equal(f.queries.length, queryCount);
    f.click("Exporter les mentions");
    await f.flush();
    const exported = f.downloads[0].data.toString("utf8").trimEnd();
    assert.deepEqual(exported.split("\r\n").map(line => line.split("\t")[1]),
        ids.slice(1).reverse().map(id => `https://discord.com/channels/${guild}/${channel}/${id}`));

    f.click("Marquer les mentions affichées comme lues");
    assert.equal(f.last().sections[0].text, "Aucune mention non lue.");
    f.click("Toutes les mentions");
    assert.equal(f.last().sections[0].text, "Page 1 sur 2");
    assert.ok(!f.last().sections.some(row => row.text?.endsWith(" · Nouvelle")));
    f.push(f.event(ids[0]));
    f.run("afficher");
    assert.ok(!f.last().sections.some(row => row.text?.startsWith("Mentions non lues dans ce salon")));

    f.switchTo(another);
    f.switchTo(account);
    f.run("demarrer");
    await f.flush();
    f.click("Mentions non lues");
    assert.equal(f.last().sections[0].text, "Aucune mention non lue.");
});

test("clears the exact live EventLogs filter while retaining other categories and later mentions", async t => {
    const f = fixture(t, { edits: true, deletes: true, saveFiles: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    const received = f.event(message);
    f.cache(received);
    f.push(received);
    await f.flush();
    const targets = ["823456789012345670", "823456789012345671"].map(id => f.event(id, { edited_timestamp: editedAt }));
    for (const entry of targets) {
        f.cache(entry);
        f.pushEdit(entry);
        await f.flush();
    }
    f.pushDelete(targets[0]);
    f.run("afficher");
    f.click("Messages modifiés");
    const page = f.last();
    const erase = page.sections.flatMap(row => row.buttons ?? []).find(button => button.label === "Effacer les mentions du filtre");
    assert.ok(erase.danger);
    const gate = f.pauseConsent();
    erase.onPress();
    await f.flush();
    assert.match(f.sheets.at(-1).text, /ces 2 mentions/);
    const incoming = f.event("823456789012345672", { edited_timestamp: editedAt });
    f.cache(incoming);
    f.pushEdit(incoming);
    await f.flush();
    gate.resolve(0);
    await f.flush();

    assert.equal(page.revoked, true);
    assert.equal(f.last().sections.filter(row => row.text?.startsWith("Mention dans un message modifié ·")).length, 1);
    const queryCount = f.queries.length;
    for (const entry of targets) f.pushEdit(entry);
    await f.flush();
    assert.equal(f.queries.length, queryCount);
    f.click("Exporter les mentions");
    await f.flush();
    assert.equal(f.downloads[0].data.toString("utf8").trimEnd().split("\t")[1], `https://discord.com/channels/${guild}/${channel}/${incoming.id}`);

    f.click("Nouveaux messages");
    assert.equal(f.last().sections.filter(row => row.text?.startsWith("Mention directe ·")).length, 1);
    assert.ok(f.last().sections.some(row => row.text === "Mentions non lues dans ce salon · 2"));
});

test("clearing mentions requires fresh native consent and the same displayed filter, account and room witness", async t => {
    for (const invalidated of ["cancel", "closed", "filter", "cache", "account"]) {
        const f = fixture(t, { edits: true, pageOnClose: true });
        f.set(true);
        f.run("demarrer");
        await f.flush();
        f.cache();
        f.push();
        await f.flush();
        f.run("afficher");
        const page = f.last();
        const gate = f.pauseConsent();
        f.click("Effacer les mentions du filtre");
        await f.flush();
        assert.match(f.sheets.at(-1).text, /cette mention/);
        if (invalidated === "closed") page.onClose();
        if (invalidated === "filter") f.click("Nouveaux messages", page);
        if (invalidated === "cache") f.setChannel({ nsfw: true });
        if (invalidated === "account") f.switchTo(another);
        const queryCount = f.queries.length;
        gate.resolve(invalidated === "cancel" ? 1 : 0);
        await f.flush();
        assert.equal(f.queries.length, queryCount + (invalidated === "cache" ? 1 : 0));
        if (invalidated === "account") {
            assert.equal(page.revoked, true);
        } else {
            f.setChannel();
            f.run("afficher");
            assert.ok(f.last().sections.some(row => row.text?.startsWith("Mention directe ·")));
        }
    }
});

test("searches only verified mention IDs and timestamps and uses the same filter for export and erasure", async t => {
    let clock = Date.parse("2026-01-02T23:59:48.000Z");
    t.mock.method(Date, "now", () => clock);
    const f = fixture(t, { edits: true, saveFiles: true, pageInput: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    const previousDay = f.event(message);
    f.cache(previousDay);
    f.push(previousDay);
    await f.flush();
    clock = Date.parse("2026-01-03T00:00:02.000Z");
    const first = f.event("823456789012345670", { edited_timestamp: editedAt });
    const anotherAuthor = f.event("823456789012345671", { edited_timestamp: editedAt, author: { id: another } });
    for (const event of [first, anotherAuthor]) {
        f.cache(event);
        f.pushEdit(event);
        await f.flush();
    }
    const input = () => f.last().sections.find(row => row.type === "input");
    const query = `from:${peer} after:2026-01-03 before:2026-01-04`;
    const before = f.queries.length;
    input().onSubmit(query);
    assert.equal(input().initial, query);
    assert.equal(input().maxLength, 120);
    assert.equal(f.last().sections.filter(row => row.text?.startsWith("Mention dans un message modifié ·")).length, 1);
    f.click("Nouveaux messages");
    assert.equal(f.last().sections[0].text, "Aucune mention ne correspond à la recherche.");
    f.click("Messages modifiés");
    assert.equal(input().initial, query);
    assert.equal(f.queries.length, before);

    f.click("Exporter les mentions");
    await f.flush();
    assert.equal(f.downloads[0].data.toString("utf8").trimEnd().split("\t")[1], `https://discord.com/channels/${guild}/${channel}/${first.id}`);
    assert.doesNotMatch(f.downloads[0].data.toString(), new RegExp(anotherAuthor.id + "|" + previousDay.id));
    f.click("Effacer les mentions du filtre");
    await f.flush();
    assert.match(f.sheets.at(-1).text, /cette mention/);
    assert.equal(f.last().sections[0].text, "Aucune mention ne correspond à la recherche.");
    f.click("Effacer la recherche");
    assert.equal(input().initial, "");
    assert.equal(f.last().sections.filter(row => row.text?.startsWith("Mention dans un message modifié ·")).length, 1);
    input().onSubmit(anotherAuthor.id);
    assert.ok(f.last().sections.some(row => row.text?.startsWith("Mention dans un message modifié ·")));
    input().onSubmit(`message:${first.id}`);
    assert.equal(f.last().sections[0].text, "Aucune mention ne correspond à la recherche.");
});

test("rejects malformed or obsolete native search drafts and resets search after switching accounts", async t => {
    const f = fixture(t, { pageInput: true, pageOnClose: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    f.push();
    await f.flush();
    f.run("afficher");
    const input = () => f.last().sections.find(row => row.type === "input");
    input().onSubmit(`message:${message}`);
    const selected = f.last();
    const selectedInput = input();
    for (const invalid of ["from:0", "after:2026-02-29", "from:" + peer + " from:" + another, "https://example.invalid", "from:\n" + peer, "1".repeat(121)]) {
        selectedInput.onSubmit(invalid);
        assert.equal(f.last(), selected);
        assert.match(f.toasts.at(-1), /filtre de recherche valide/);
    }
    selected.onClose();
    selectedInput.onSubmit("message:" + "823456789012345670");
    assert.equal(f.last(), selected);
    f.switchTo(another);
    f.switchTo(account);
    f.run("demarrer");
    await f.flush();
    assert.equal(input().initial, "");
    assert.equal(f.last().sections[0].text, "Aucune mention directe enregistrée.");
});


test("filters verified mentions by deletion and shows the deletion time without restoring their links or content", async t => {
    let clock = Date.parse("2026-01-02T03:04:05.000Z");
    t.mock.method(Date, "now", () => clock);
    const f = fixture(t, { deletes: true, saveFiles: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();

    const first = f.event();
    const second = f.event("823456789012345678");
    for (const mention of [first, second]) {
        f.cache(mention);
        f.push(mention);
    }
    await f.flush();
    f.click("Messages supprimés");
    assert.ok(f.last().sections.some(row => row.text === "Aucune mention supprimée dans ce salon."));

    f.pushDelete(first, false);
    f.pushDelete({ ...first, guild_id: another });
    f.pushDelete({ channel_id: otherChannel, guild_id: guild, ids: [second.id] });
    f.click("Actualiser");
    assert.ok(f.last().sections.some(row => row.text === "Aucune mention supprimée dans ce salon."));

    clock += 1_000;
    f.pushDelete(first);
    clock += 1_000;
    f.pushDelete({ channel_id: channel, guild_id: guild, ids: [first.id, second.id, "923456789012345678"] });
    const readCount = f.queries.length;
    f.click("Actualiser");
    const rows = f.last().sections;
    assert.deepEqual(rows.filter(row => row.text?.includes("Message supprimé")).map(row => row.text), [
        "Mention directe · 2026-01-02 03:04:05 UTC · Message supprimé le 2026-01-02 03:04:07 UTC · Nouvelle",
        "Mention directe · 2026-01-02 03:04:05 UTC · Message supprimé le 2026-01-02 03:04:06 UTC · Nouvelle"
    ]);
    assert.ok(rows.some(row => row.text === "Filtre · Messages supprimés"));
    assert.ok(!rows.some(row => row.text?.includes(privateFixture)));
    assert.ok(!rows.flatMap(row => row.buttons ?? []).some(button =>
        ["Voir l’aperçu", "Copier le lien", "Exporter les mentions"].includes(button.label)));
    assert.equal(f.queries.length, readCount);
});

test("discards a pending verified snapshot when the observed mention was deleted and refuses its replay", async t => {
    const f = fixture(t, { deletes: true });
    f.set(true);
    f.run("demarrer");
    await f.flush();
    f.cache();
    const receipt = f.pauseNextRead();
    f.push();
    assert.equal(f.queries.at(-1).rows[0].result, "verified");

    f.pushDelete();
    receipt.resolve();
    await f.flush();
    const queryCount = f.queries.length;
    f.push();
    await f.flush();
    assert.equal(f.queries.length, queryCount);
    f.run("afficher");
    assert.ok(f.last().sections.some(row => row.text === "Aucune mention directe enregistrée."));
    f.click("Messages supprimés");
    assert.ok(f.last().sections.some(row => row.text === "Aucune mention supprimée dans ce salon."));
});

test("projects only cache-confirmed metadata and explicit deletion markers into the timeline", async t => {
    const time = Date.parse("2026-01-02T03:04:05.000Z");
    let clock = time;
    t.mock.method(Date, "now", () => clock);
    const f = fixture(t, { deletes: true });
    f.set(true);
    assert.equal(await f.descriptor.timeline(account), undefined);
    f.run("demarrer");
    await f.flush();

    const gone = f.event("823456789012345678");
    for (const mention of [f.event(), gone]) {
        f.cache(mention);
        f.push(mention);
    }
    await f.flush();
    const snapshot = await f.descriptor.timeline(account);
    assert.deepEqual(snapshot.rows.map(({ title, at }) => ({ title, at })), Array(2).fill({ title: "Mention directe", at: time }));
    assert.ok(snapshot.rows.every(row => row.unread()));
    assert.equal(await snapshot.verify(), true);
    assert.ok(!JSON.stringify(snapshot.rows).includes(privateFixture));
    snapshot.rows[0].markRead();
    f.run("afficher");
    f.click("Mentions non lues");
    assert.equal(f.last().sections.filter(row => row.text?.startsWith("Mention directe ·")).length, 1);

    f.removeCached();
    assert.equal(await snapshot.verify(), false);
    const remaining = await f.descriptor.timeline(account);
    assert.deepEqual(remaining.rows.map(({ title, at }) => ({ title, at })), [{ title: "Mention directe", at: time }]);
    clock += 1000;
    f.pushDelete(gone);
    f.removeCached(gone.id);
    assert.equal(remaining.current(), false);
    const deleted = await f.descriptor.timeline(account);
    assert.deepEqual(deleted.rows.map(({ title, at }) => ({ title, at })), [{ title: "Mention supprimée", at: clock }]);
    f.owner(another);
    assert.equal(await f.descriptor.timeline(account), undefined);
});
