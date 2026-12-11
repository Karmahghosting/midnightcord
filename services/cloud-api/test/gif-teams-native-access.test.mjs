import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createGifTeamsNativeAccess } from "../gif-teams-native-access.mjs";
import { createCloudServer } from "../server.mjs";

const TEAMS = "/v1/cloud/gif-teams";
const REDEEM = TEAMS + "/native-session/redeem";
const TEAM_ID = "A".repeat(22);
const ALLOWED_ORIGIN = "https://midnightcord.fr";

function fixture(hasMembership = async () => true) {
    let clock = Date.parse("2026-12-11T00:00:00.000Z");
    const delegated = [];
    const access = createGifTeamsNativeAccess({
        now: () => clock,
        clientAddress: request => request.address,
        isAllowedOrigin: origin => origin === ALLOWED_ORIGIN,
        hasMembership,
        async readBody(request, limit) {
            const bytes = Buffer.from(request.body);
            if (bytes.length > limit) throw Object.assign(new Error("Too large"), { code: "PAYLOAD_TOO_LARGE" });
            return bytes;
        },
        send(request, response, status, body, headers = {}) {
            Object.assign(response, { status, body, headers });
        },
        jsonError(request, response, status, code, message, headers = {}) {
            Object.assign(response, { status, body: { error: code, message }, headers });
        },
        async serveTeams(request, response, url, accountId) {
            delegated.push({ method: request.method, path: url.pathname, search: url.search, accountId });
            Object.assign(response, { status: 200, body: { ok: true } });
            return true;
        }
    });
    function request({ method = "GET", headers = {}, body = "", address = "127.0.0.1" } = {}) {
        return { method, headers, body, address };
    }
    async function issue(accountId = "account-one", options = {}, scope) {
        const response = {};
        await access.issue(request({ method: "POST", ...options }), response, accountId, scope);
        return response;
    }
    async function handle(path, options) {
        const response = {};
        const handled = await access.handle(request(options), response, new URL("https://api.example.test" + path));
        return { handled, ...response };
    }
    function redeem(code, options = {}) {
        return handle(REDEEM, {
            method: "POST",
            ...options,
            headers: { "content-type": "application/json", ...options.headers },
            body: JSON.stringify({ code })
        });
    }
    function session(path, token, options = {}) {
        return handle(path, { ...options, headers: { authorization: "Bearer " + token, ...options.headers } });
    }
    return {
        issue,
        handle,
        redeem,
        session,
        delegated,
        forget: access.forgetAccount,
        advance: value => { clock += value; }
    };
}

test("a native access code is usable once, and its bearer can only read the linked account's three Teams routes", async () => {
    const f = fixture();
    const issued = await f.issue("account-one");
    assert.equal(issued.status, 200);
    assert.deepEqual(Object.keys(issued.body), ["code", "expiresAt"]);
    assert.match(issued.body.code, /^mct-link\.[A-Za-z0-9_-]{22}$/);
    assert.equal(issued.body.expiresAt, "2026-12-11T00:05:00.000Z");
    const answers = await Promise.all([f.redeem(issued.body.code), f.redeem(issued.body.code)]);
    const accepted = answers.find(answer => answer.status === 200);
    const rejected = answers.find(answer => answer.status === 404);
    assert.deepEqual(Object.keys(accepted.body), ["token", "expiresAt"]);
    assert.equal(rejected.body.error, "native_code_expired");
    assert.match(accepted.body.token, /^mct1\.[A-Za-z0-9_-]{43}$/);
    assert.equal(accepted.body.expiresAt, "2026-12-11T00:20:00.000Z");

    const token = accepted.body.token;
    for (const route of [TEAMS, TEAMS + "/" + TEAM_ID, TEAMS + "/" + TEAM_ID + "/gifs?offset=5&limit=1"]) {
        assert.equal((await f.session(route, token)).status, 200);
    }
    assert.deepEqual(f.delegated, [
        { method: "GET", path: TEAMS, search: "", accountId: "account-one" },
        { method: "GET", path: TEAMS + "/" + TEAM_ID, search: "", accountId: "account-one" },
        { method: "GET", path: TEAMS + "/" + TEAM_ID + "/gifs", search: "?offset=5&limit=1", accountId: "account-one" }
    ]);

    for (const method of ["HEAD", "POST", "PUT", "DELETE"]) {
        assert.equal((await f.session(TEAMS + "/" + TEAM_ID, token, { method })).status, 405);
    }
    for (const path of [TEAMS + "/account", TEAMS + "/native-session", TEAMS + "/join", TEAMS + "/" + TEAM_ID + "/sharing", TEAMS + "/" + TEAM_ID + "/invites"]) {
        assert.equal((await f.session(path, token)).status, 403);
    }
    assert.deepEqual(await f.session("/v1/cloud/manifest", token), { handled: false });
    assert.deepEqual(await f.session("/v1/cloud/data/settings", token), { handled: false });
    assert.deepEqual(await f.handle(TEAMS, { headers: { authorization: "Bearer mc1." + "a".repeat(43) } }), { handled: false });
    assert.equal(f.delegated.length, 3);
});

test("the first-team grant is explicit, bounded to membership POST routes and revoked with the account", async () => {
    const f = fixture(() => false);
    assert.equal((await f.issue("new-account")).status, 404);
    assert.equal((await f.issue("new-account", {}, "admin")).status, 400);
    const grant = await f.issue("new-account", {}, "membership");
    assert.equal(grant.status, 200);
    assert.match(grant.body.code, /^mct-team\.[A-Za-z0-9_-]{22}$/);
    const { body: accepted } = await f.redeem(grant.body.code);
    assert.match(accepted.token, /^mct2\.[A-Za-z0-9_-]{43}$/);
    assert.equal((await f.redeem(grant.body.code)).status, 404);

    for (const route of [TEAMS, TEAMS + "/join"]) {
        assert.equal((await f.session(route, accepted.token, { method: "POST" })).status, 200);
    }
    for (const [path, method] of [[TEAMS + "/" + TEAM_ID, "DELETE"], [TEAMS + "/" + TEAM_ID + "/sharing", "PUT"],
        [TEAMS + "/" + TEAM_ID + "/invites", "POST"], [TEAMS + "/account", "DELETE"]]) {
        assert.equal((await f.session(path, accepted.token, { method })).status, 405);
    }
    f.forget("new-account");
    assert.equal((await f.session(TEAMS + "/join", accepted.token, { method: "POST" })).status, 401);
    assert.deepEqual(f.delegated.map(({ accountId, method }) => ({ accountId, method })), [
        { accountId: "new-account", method: "POST" }, { accountId: "new-account", method: "POST" }
    ]);
});

test("expired codes and sessions stop working, and deleting an account revokes its grants only", async () => {
    const f = fixture();
    const expiredCode = (await f.issue()).body.code;
    f.advance(5 * 60_000);
    assert.equal((await f.redeem(expiredCode)).status, 404);

    const revoked = await f.redeem((await f.issue("first")).body.code);
    const kept = await f.redeem((await f.issue("second")).body.code);
    const pending = (await f.issue("first")).body.code;
    f.forget("first");
    assert.equal((await f.redeem(pending)).status, 404);
    assert.equal((await f.session(TEAMS, revoked.body.token)).status, 401);
    assert.equal((await f.session(TEAMS, kept.body.token)).status, 200);

    f.advance(20 * 60_000);
    assert.equal((await f.session(TEAMS, kept.body.token)).status, 401);
    assert.equal((await f.session(TEAMS, "mct1.bad")).status, 401);
    assert.equal(f.delegated.length, 1);
});

test("the invitations grant adds only owner-checked invitation routes to the membership scope", async () => {
    const f = fixture();
    const issued = await f.issue("owner", {}, "invitations");
    assert.match(issued.body.code, /^mct-host\.[A-Za-z0-9_-]{22}$/);
    const { token } = (await f.redeem(issued.body.code)).body;
    assert.match(token, /^mct3\.[A-Za-z0-9_-]{43}$/);
    const invite = TEAMS + "/" + TEAM_ID + "/invites";
    assert.equal((await f.session(invite, token, { method: "POST" })).status, 200);
    assert.equal((await f.session(invite, token, { method: "DELETE" })).status, 200);
    assert.equal((await f.session(invite, token)).status, 403);
    assert.equal((await f.session(TEAMS + "/" + TEAM_ID, token, { method: "DELETE" })).status, 405);
    assert.equal((await f.session(TEAMS + "/" + TEAM_ID + "/sharing", token, { method: "PUT" })).status, 405);
    assert.equal((await f.session(TEAMS + "/" + TEAM_ID + "/sharing", token)).status, 403);
    assert.deepEqual(f.delegated, [
        { method: "POST", path: invite, search: "", accountId: "owner" },
        { method: "DELETE", path: invite, search: "", accountId: "owner" }
    ]);
});

test("the sharing grant sends only GET and PUT on the linked member’s collection", async () => {
    const f = fixture();
    const grant = await f.issue("author", {}, "sharing");
    const { token } = (await f.redeem(grant.body.code)).body;
    const path = TEAMS + "/" + TEAM_ID + "/sharing";
    assert.match(token, /^mct4\.[A-Za-z0-9_-]{43}$/);
    assert.equal((await f.session(path, token)).status, 200);
    assert.equal((await f.session(path, token, { method: "PUT" })).status, 200);
    assert.equal((await f.session(path, token, { method: "DELETE" })).status, 405);
    assert.equal((await f.session(TEAMS + "/account", token, { method: "DELETE" })).status, 405);
    assert.deepEqual(f.delegated, [
        { method: "GET", path, search: "", accountId: "author" },
        { method: "PUT", path, search: "", accountId: "author" }
    ]);
});

test("native sharing and management grants use the same revision-checked automatic sharing route", async t => {
    const dataDir = await mkdtemp(join(tmpdir(), "midnightcord-native-gif-auto-"));
    const server = createCloudServer({ dataDir, env: {}, fetchImpl() { throw new Error("Unexpected external request"); } });
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await rm(dataDir, { recursive: true, force: true });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const credential = () => "mc1." + randomBytes(32).toString("base64url");
    const owner = credential();
    const member = credential();
    async function request(token, method, path, status, body) {
        const headers = {};
        if (token) headers.Authorization = "Bearer " + token;
        if (body !== undefined) headers["Content-Type"] = "application/json";
        const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const result = await response.json();
        assert.equal(response.status, status, JSON.stringify(result));
        return result;
    }

    const create = name => request(owner, "POST", TEAMS, 201, { name, displayName: "Owner" });
    const team = await create("Shared team");
    const otherTeam = await create("Private team");
    const invitation = await request(owner, "POST", `${TEAMS}/${team.id}/invites`, 201);
    await request(member, "POST", TEAMS + "/join", 200, { code: invitation.code, displayName: "Member" });

    const sharing = `${TEAMS}/${team.id}/sharing`;
    const nativeSession = async scope => {
        const { code } = await request(member, "POST", TEAMS + "/native-session?scope=" + scope, 200);
        return (await request(null, "POST", REDEEM, 200, { code })).token;
    };
    const auto = (revision, name) => ({
        mode: "auto", revision, displayName: "Member",
        gifs: [{ url: `https://media.tenor.com/${name}/clip.gif`, src: "", width: 320, height: 240, format: 1 }]
    });
    assert.equal((await request(await nativeSession("read"), "PUT", sharing, 405, auto(0, "denied"))).error, "method_not_allowed");
    for (const [revision, scope] of ["sharing", "management"].entries()) {
        const token = await nativeSession(scope);
        const update = auto(revision, scope);
        assert.equal((await request(token, "GET", sharing, 200)).revision, revision);
        assert.equal((await request(token, "PUT", sharing, 409, auto(undefined, scope))).error, "version_conflict");
        const result = await request(token, "PUT", sharing, 200, update);
        assert.equal(result.mode, "auto");
        assert.equal(result.revision, revision + 1);
        assert.equal(result.gifs[0].url, update.gifs[0].url);
        assert.equal((await request(token, "PUT", sharing, 409, update)).error, "version_conflict");
        assert.equal((await request(token, "PUT", `${TEAMS}/${otherTeam.id}/sharing`, 404, auto(0, "private"))).error, "not_found");
    }
    assert.deepEqual(await request(owner, "GET", sharing, 200), { mode: "off", gifs: [], revision: 0 });
});

test("the management grant does not give earlier grants or unlisted endpoints delete rights", async () => {
    const f = fixture();
    const grant = await f.issue("author", {}, "management");
    const { token } = (await f.redeem(grant.body.code)).body;
    const team = TEAMS + "/" + TEAM_ID;
    const paths = [team, team + "/membership", team + "/members/" + "B".repeat(24)];
    for (const path of paths) assert.equal((await f.session(path, token, { method: "DELETE" })).status, 200);
    assert.equal((await f.session(TEAMS + "/account", token, { method: "DELETE" })).status, 405);
    assert.equal((await f.session(team, token, { method: "PUT" })).headers.Allow, "GET, DELETE");
    const read = await f.issue("author");
    const earlierToken = (await f.redeem(read.body.code)).body.token;
    assert.equal((await f.session(team, earlierToken, { method: "DELETE" })).status, 405);
    assert.deepEqual(f.delegated.map(({ path }) => path), paths);
});

test("native grants validate origins, request methods, JSON and payload size", async () => {
    const f = fixture();
    const forbiddenOrigin = { headers: { origin: "https://other.invalid" } };
    assert.equal((await f.issue(undefined, forbiddenOrigin)).status, 403);
    assert.equal((await f.issue(undefined, { method: "GET" })).status, 405);
    const code = (await f.issue(undefined, { headers: { origin: ALLOWED_ORIGIN } })).body.code;
    assert.equal((await f.redeem(code, forbiddenOrigin)).status, 403);
    assert.equal((await f.redeem(code, { method: "GET" })).status, 405);
    assert.equal((await f.redeem(code, { headers: { "content-type": "text/plain" } })).status, 415);
    assert.equal((await f.handle(REDEEM, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status, 400);
    assert.equal((await f.redeem("a".repeat(1024))).status, 413);
    assert.equal((await f.redeem("not-a-code")).status, 400);
    const accepted = await f.redeem(code, { headers: { origin: ALLOWED_ORIGIN } });
    assert.equal(accepted.status, 200);
    assert.equal((await f.session(TEAMS, accepted.body.token, forbiddenOrigin)).status, 403);
    assert.equal((await f.session(TEAMS, accepted.body.token, { headers: { origin: ALLOWED_ORIGIN } })).status, 200);
    assert.equal(f.delegated.length, 1);
});

test("issuance and redemption rate limits reset, preserving access for other callers", async () => {
    const f = fixture();
    for (let count = 0; count < 4; count++) assert.equal((await f.issue()).status, 200);
    const limitedIssue = await f.issue();
    assert.equal(limitedIssue.status, 429);
    assert.equal(limitedIssue.headers["Retry-After"], "60");
    const otherCode = (await f.issue("account-two")).body.code;

    for (let count = 0; count < 8; count++) assert.equal((await f.redeem("invalid")).status, 400);
    const limitedRedeem = await f.redeem(otherCode);
    assert.equal(limitedRedeem.status, 429);
    assert.equal(limitedRedeem.headers["Retry-After"], "60");
    assert.equal((await f.redeem(otherCode, { address: "127.0.0.2" })).status, 200);

    f.advance(5 * 60_000);
    assert.equal((await f.issue()).status, 200);
    assert.equal((await f.redeem("invalid")).status, 400);
});


test("issuing a grant requires current Teams membership and is budgeted across accounts on the same address", async () => {
    const checked = [];
    const f = fixture(async accountId => {
        checked.push(accountId);
        return accountId === "member";
    });
    for (let count = 0; count < 12; count++) {
        const denied = await f.issue("non-member-" + count);
        assert.equal(denied.status, 404);
        assert.equal(denied.body.error, "native_access_unavailable");
        assert.equal(denied.body.code, undefined);
    }
    const limited = await f.issue("member");
    assert.equal(limited.status, 429);
    assert.equal(limited.headers["Retry-After"], "60");
    assert.equal(checked.length, 12, "requests over the address budget must not reach membership storage");
    assert.equal((await f.issue("member", { address: "127.0.0.2" })).status, 200);
});

test("revoking a team account cancels issuance already waiting on a membership check", async () => {
    let finish;
    const f = fixture(() => new Promise(resolve => { finish = resolve; }));
    const issuance = f.issue("revoked");
    f.forget("revoked");
    finish(true);
    assert.equal((await issuance).status, 404);
});
