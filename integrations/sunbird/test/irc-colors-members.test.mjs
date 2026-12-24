/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const query = ["rendered-message-scope.sql", "irc-colors/src/members.sql", "irc-colors/src/roles.sql"]
    .map(file => readFileSync(new URL("../" + file, import.meta.url), "utf8")).join("\n");
const owner = "10000000000000001", guild = "10000000000000002", channel = "10000000000000003";
const user = "10000000000000004", other = "10000000000000005", role = "10000000000000006";
const key = value => value.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages", "members", "guilds"])
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v TEXT)");
    function set(table, id, doc) {
        db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(id, JSON.stringify(doc));
    }
    set("meta", "me", { id: owner });
    set("channels", key(guild) + ":" + key(channel), { id: channel, guild_id: guild, type: 0 });
    set("members", key(guild) + ":" + key(user), { user_id: user, guild_id: guild, roles: [role] });
    set("members", key(guild) + ":" + key(other), { user: { id: other }, guild_id: guild, roles: [] });
    const statement = db.prepare(query);
    return {
        role: colors => set("guilds", key(guild), { id: guild, roles: [{ id: role, colors }] }),
        read(account = owner, server = guild) {
            return statement.all({ "?1": account, "?2": channel, "?3": server, "?4": JSON.stringify([user, other]) })
                .map(row => Object.values(row)).sort();
        }
    };
}

test("IRC member indicators require verified uncolored roles, even when no messages are cached", t => {
    const f = fixture(t);
    const preserve = [[user, user, 1], [other, other, 2]];
    assert.deepEqual(f.read(), preserve);
    f.role({ primary_color: 3 });
    assert.deepEqual(f.read(), preserve);
    f.role({ primary_color: 0, secondary_color: 3 });
    assert.deepEqual(f.read(), preserve);
    f.role({ primary_color: 0 });
    assert.deepEqual(f.read(), [[user, user, 2], [other, other, 2]]);
});

test("IRC member lookups refuse mismatched accounts and missing or stale guilds", t => {
    const f = fixture(t);
    assert.deepEqual(f.read(other), []);
    assert.deepEqual(f.read(owner, ""), []);
    assert.deepEqual(f.read(owner, other), []);
});
