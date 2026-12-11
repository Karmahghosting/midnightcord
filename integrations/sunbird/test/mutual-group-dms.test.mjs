/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerMutualGroupDms } from "../mutual-group-dms.mts";

const account = "123456789012345678";
const profile = "223456789012345678";
const peer = "323456789012345678";
const guild = "423456789012345678";
const first = "523456789012345678";
const second = "623456789012345678";
const privateKey = id => "00000000000000000000:" + id.padStart(20, "0");
const user = (id, name, extra = {}) => ({ id, username: name, ...extra });
const recipient = user(profile, "Léon");
const remote = user(peer, "Camille");

function fixture(t, { enabled = true, readGate } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY,v TEXT);");
    t.after(() => db.close());
    const set = db.prepare("INSERT OR REPLACE INTO channels(k,v) VALUES (?,?)");
    const owner = db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('me',?)");
    owner.run(JSON.stringify({ id: account, email: "fixture-hidden@example.invalid" }));
    const queries = [];
    const tabs = [];
    const pages = [];
    const notifications = [];
    const copied = [];
    const place = { currentUserId: account };
    let activeTab, toggle, switchAccount, unload;
    const settings = { mutualGroupDmsEnabled: enabled };
    const module = registerMutualGroupDms({
        settings: { define(schema) { toggle = schema.mutualGroupDmsEnabled.onChange; return settings; } },
        stores: { async sql(query, ...args) {
            queries.push({ query, args });
            if (readGate) await readGate();
            return db.prepare(query).all(...args);
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addProfileTab(options) {
                const tab = { ...options, removed: false };
                activeTab = tab;
                tabs.push(tab);
                return () => { tab.removed = true; if (activeTab === tab) activeTab = undefined; };
            },
            openRevocablePage(options) {
                const pane = { ...options, revoked: false };
                pages.push(pane);
                return { revoke() { pane.revoked = true; } };
            },
            copy(url) { copied.push(url); },
            openUrl() { assert.fail("MutualGroupDMs must not launch an external app"); },
            toast(message) { notifications.push(message); }
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    }, { enabled });

    async function flush() { await new Promise(resolve => setImmediate(resolve)); }

    return {
        module, tabs, pages, notifications, copied, queries, place, switchAccount, unload, flush,
        insert(id, fields = {}, key = privateKey(id)) {
            set.run(key, JSON.stringify({ id, type: 3, recipients: [recipient], ...fields }));
        },
        owner(id) { owner.run(JSON.stringify({ id })); },
        setEnabled(value) { settings.mutualGroupDmsEnabled = value; toggle(); },
        render(userId = profile, currentUserId = account) { return activeTab?.render({ userId, currentUserId }) ?? []; },
        async open(userId = profile) {
            this.render(userId)[0].buttons[0].onPress();
            await flush();
        },
        async press(label) {
            const button = pages.at(-1)?.sections.flatMap(section => section.buttons ?? []).find(item => item.label === label);
            assert.ok(button, `missing ${label}`);
            button.onPress();
            await flush();
        }
    };
}

test("the native tab lists only visible group DMs containing the selected recipient", async t => {
    const f = fixture(t);
    f.insert(first, { name: "Les amis", recipients: [remote, recipient] });
    f.insert(second, { last_message_id: "923456789012345678", recipients: [user(account, "Moi"), recipient, remote] });
    f.insert("723456789012345678", { name: "DM simple", type: 1 });
    f.insert("823456789012345678", { name: "Serveur", guild_id: guild });
    f.insert("923456789012345678", { name: "Autre groupe", recipients: [remote] });
    f.insert("923456789012345679", { name: "Corbeille", deleted: true });
    f.insert("923456789012345680", { name: "Salon masqué", flags: 1 << 17 });
    f.insert("923456789012345681", { name: "Bot", recipients: [user(profile, "Bot", { bot: true })] });
    f.insert("923456789012345682", { name: "Cache hors périmètre" }, guild.padStart(20, "0") + ":00923456789012345682");
    f.insert("923456789012345683", { name: "Texte au lieu d’un membre", recipients: [profile, 1, null] });
    f.insert("923456789012345684", { name: "Identifiant incohérent", id: first });
    assert.equal(f.tabs[0].title, "Groupes en commun");
    assert.deepEqual(f.render(account), []);
    assert.deepEqual(f.render(profile, peer), []);
    const blocks = f.render();
    assert.deepEqual(blocks.map(item => item.type), ["buttons"]);
    assert.deepEqual(f.queries, []);
    blocks[0].buttons[0].onPress();
    await f.flush();
    assert.deepEqual(f.queries[0].args, [account, profile]);
    assert.deepEqual(f.pages[0].sections.map(section => section.text ?? section.buttons[0].label), [
        "2 groupes en commun", "Copier le lien · Léon, Camille · 3 membres", "Copier le lien · Les amis · 3 membres"
    ]);
    assert.doesNotMatch(JSON.stringify(f.pages[0]), /fixture-hidden|Autre groupe|Salon masqué/u);
    f.unload();
    assert.equal(f.pages[0].revoked, true);
});

test("copying an HTTPS group link rechecks the exact membership and account without opening Discord", async t => {
    const f = fixture(t);
    f.insert(first, { name: "Les amis" });
    await f.open();
    f.insert(first, { name: "Les amis", recipients: [remote] });
    await f.press("Copier le lien · Les amis · 2 membres");
    assert.deepEqual(f.queries[1].args, [account, profile, privateKey(first)]);
    assert.deepEqual(f.copied, []);
    assert.match(f.notifications.at(-1), /Impossible de vérifier/u);
    f.insert(first, { name: "Les amis" });
    f.owner(peer);
    await f.press("Copier le lien · Les amis · 2 membres");
    assert.deepEqual(f.copied, []);
    f.owner(account);
    await f.press("Copier le lien · Les amis · 2 membres");
    assert.deepEqual(f.copied, [`https://discord.com/channels/@me/${first}`]);
});

test("a profile replacement, account switch or unload discards private results", async t => {
    for (const reason of ["profile", "account", "unload"]) {
        const deferred = Promise.withResolvers();
        const f = fixture(t, { readGate: () => deferred.promise });
        f.insert(first, { name: "Résultat privé" });
        const starting = f.open();
        if (reason === "profile") f.render(peer);
        if (reason === "account") { f.place.currentUserId = peer; f.switchAccount(peer); }
        if (reason === "unload") f.unload();
        deferred.resolve();
        await starting;
        assert.deepEqual(f.pages, []);
        assert.deepEqual(f.notifications, []);
        assert.deepEqual(f.copied, []);
    }
    const live = fixture(t);
    live.insert(first, { name: "Résultat privé" });
    await live.open();
    live.setEnabled(false);
    assert.equal(live.pages[0].revoked, true);
    assert.equal(live.tabs[0].removed, true);
});

test("pagination reuses the bounded lookup and revokes older native pages", async t => {
    const f = fixture(t);
    for (let index = 1; index <= 9; index++) f.insert(first.slice(0, -2) + String(index).padStart(2, "0"), { name: `Groupe ${index}` });
    await f.open();
    await f.press("Page suivante");
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.queries.length, 1);
    assert.deepEqual(f.pages[1].sections.map(section => section.text ?? section.buttons[0].label), [
        "9 groupes en commun", "Page précédente", "Copier le lien · Groupe 1 · 2 membres"
    ]);
});

test("requires revocation-capable native UI and avoids reading cache while disabled", async t => {
    const unexpected = () => assert.fail("An unsupported host must not register the tool");
    assert.equal(registerMutualGroupDms({ settings: { define: unexpected }, ui: {}, onAccountSwitch: unexpected, onUnload: unexpected }), undefined);
    const f = fixture(t, { enabled: false });
    assert.deepEqual(f.tabs, []);
    assert.deepEqual(f.queries, []);
    f.setEnabled(true);
    assert.equal(f.tabs[0].title, "Groupes en commun");
    assert.deepEqual(f.queries, []);
});
