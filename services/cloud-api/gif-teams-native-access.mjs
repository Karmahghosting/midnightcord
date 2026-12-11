import { createHash, randomBytes } from "node:crypto";

const BASE = "/v1/cloud/gif-teams";
const REDEEM_PATH = BASE + "/native-session/redeem";
const READ_PATH = /^\/v1\/cloud\/gif-teams(?:\/[A-Za-z0-9_-]{22}(?:\/gifs)?)?$/;
const INVITE_PATH = /^\/v1\/cloud\/gif-teams\/[A-Za-z0-9_-]{22}\/invites$/;
const SHARING_PATH = /^\/v1\/cloud\/gif-teams\/[A-Za-z0-9_-]{22}\/sharing$/;
const MANAGEMENT_PATH = /^\/v1\/cloud\/gif-teams\/[A-Za-z0-9_-]{22}(?:\/membership|\/members\/[A-Za-z0-9_-]{24})?$/;
const LINK_CODE = /^mct-(?:link|team|host|gifs|mgmt)\.[A-Za-z0-9_-]{22}$/;
const NATIVE_TOKEN = /^(mct[1-5])\.[A-Za-z0-9_-]{43}$/;
const nativeScopes = new Map([
    ["read", { code: "mct-link.", token: "mct1." }],
    ["membership", { code: "mct-team.", token: "mct2." }],
    ["invitations", { code: "mct-host.", token: "mct3." }],
    ["sharing", { code: "mct-gifs.", token: "mct4." }],
    ["management", { code: "mct-mgmt.", token: "mct5." }]
]);
const scopeByToken = new Map(Array.from(nativeScopes, ([scope, { token }]) => [token.slice(0, -1), scope]));
const CODE_LIFETIME = 5 * 60_000;
const TOKEN_LIFETIME = 20 * 60_000;
const RATE_WINDOW = 60_000;
const MAX_BUCKETS = 2_000;
const MAX_CODES = 2_000;
const MAX_SESSIONS = 4_000;
const MAX_ACCOUNT_CODES = 4;
const MAX_ACCOUNT_SESSIONS = 8;
const MAX_PENDING_ISSUES = 32;

function hash(value) {
    return createHash("sha256").update(value).digest("base64url");
}

function pruneExpired(records, timestamp) {
    for (const [key, record] of records) {
        if (record.expiresAt <= timestamp) records.delete(key);
    }
}

function consume(buckets, key, timestamp, limit) {
    const current = buckets.get(key);
    if (current && current.expiresAt > timestamp) {
        if (current.count >= limit) return current.expiresAt - timestamp;
        current.count++;
        return 0;
    }
    if (buckets.size >= MAX_BUCKETS) {
        pruneExpired(buckets, timestamp);
        if (buckets.size >= MAX_BUCKETS) return RATE_WINDOW;
    }
    buckets.set(key, { count: 1, expiresAt: timestamp + RATE_WINDOW });
    return 0;
}

function accountHasRoom(records, accountId, limit) {
    let count = 0;
    for (const record of records.values()) {
        if (record.accountId === accountId && ++count >= limit) return false;
    }
    return true;
}

function addGrant(records, prefix, byteLength, accountId, scope, expiresAt) {
    let value;
    let key;
    do {
        value = prefix + randomBytes(byteLength).toString("base64url");
        key = hash(value);
    } while (records.has(key));
    records.set(key, { accountId, scope, expiresAt });
    return value;
}

export function createGifTeamsNativeAccess({
    now = Date.now, clientAddress, readBody, send, jsonError, isAllowedOrigin, serveTeams, hasMembership = () => false
}) {
    const codes = new Map();
    const sessions = new Map();
    const issueAttempts = new Map();
    const issueAddressAttempts = new Map();
    const totalIssueAttempts = new Map();
    const pendingIssues = new Set();
    const redeemAttempts = new Map();
    const totalRedeemAttempts = new Map();

    function rateLimited(request, response, wait) {
        jsonError(request, response, 429, "rate_limited", "Trop de demandes. Réessaie dans un instant.", {
            "Retry-After": String(Math.ceil(wait / 1_000))
        });
    }

    function checkOrigin(request, response) {
        const origin = request.headers.origin;
        if (origin === undefined || isAllowedOrigin(origin)) return true;
        jsonError(request, response, 403, "origin_not_allowed", "Cette origine n’est pas autorisée.");
        return false;
    }

    async function issue(request, response, accountId, scope = "read") {
        if (!checkOrigin(request, response)) return;
        if (request.method !== "POST") {
            jsonError(request, response, 405, "method_not_allowed", "Méthode non autorisée.", { Allow: "POST" });
            return;
        }
        const format = nativeScopes.get(scope);
        if (!format) {
            jsonError(request, response, 400, "invalid_native_scope", "Portée de session Teams GIF invalide.");
            return;
        }
        const timestamp = now();
        const wait = consume(issueAddressAttempts, hash(clientAddress(request)), timestamp, 12)
            || consume(totalIssueAttempts, "global", timestamp, 240)
            || consume(issueAttempts, accountId, timestamp, 4);
        if (wait) return rateLimited(request, response, wait);
        if (pendingIssues.size >= MAX_PENDING_ISSUES) return rateLimited(request, response, 1_000);

        const pending = { accountId, revoked: false };
        pendingIssues.add(pending);
        try {
            if ((scope === "read" && !await hasMembership(accountId)) || pending.revoked) {
                jsonError(request, response, 404, "native_access_unavailable", "Accès Teams GIF indisponible pour ce compte.");
                return;
            }
        } catch {
            jsonError(request, response, 503, "native_access_unavailable", "Accès Teams GIF momentanément indisponible.");
            return;
        } finally {
            pendingIssues.delete(pending);
        }

        const issuedAt = now();
        pruneExpired(codes, issuedAt);
        if (codes.size >= MAX_CODES || !accountHasRoom(codes, accountId, MAX_ACCOUNT_CODES)) {
            jsonError(request, response, 429, "native_code_capacity", "Attends l’expiration d’un code avant d’en créer un autre.");
            return;
        }

        const expiresAt = issuedAt + CODE_LIFETIME;
        const code = addGrant(codes, format.code, 16, accountId, scope, expiresAt);
        send(request, response, 200, { code, expiresAt: new Date(expiresAt).toISOString() });
    }

    async function redeem(request, response) {
        if (request.method !== "POST") {
            jsonError(request, response, 405, "method_not_allowed", "Méthode non autorisée.", { Allow: "POST" });
            return;
        }
        const timestamp = now();
        const wait = consume(redeemAttempts, hash(clientAddress(request)), timestamp, 8)
            || consume(totalRedeemAttempts, "global", timestamp, 240);
        if (wait) return rateLimited(request, response, wait);
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
            jsonError(request, response, 415, "content_type_required", "Le corps de la demande doit être du JSON.");
            return;
        }

        let body;
        try {
            body = JSON.parse((await readBody(request, 1024)).toString("utf8"));
        } catch (error) {
            const status = error?.code === "PAYLOAD_TOO_LARGE" ? 413 : 400;
            jsonError(request, response, status, status === 413 ? "payload_too_large" : "invalid_json", "Code d’accès invalide.");
            return;
        }
        if (typeof body?.code !== "string" || !LINK_CODE.test(body.code)) {
            jsonError(request, response, 400, "invalid_native_code", "Code d’accès invalide.");
            return;
        }

        const redeemedAt = now();
        const key = hash(body.code);
        const grant = codes.get(key);
        if (!grant || grant.expiresAt <= redeemedAt) {
            codes.delete(key);
            jsonError(request, response, 404, "native_code_expired", "Ce code a expiré ou a déjà été utilisé.");
            return;
        }
        pruneExpired(sessions, redeemedAt);
        if (sessions.size >= MAX_SESSIONS || !accountHasRoom(sessions, grant.accountId, MAX_ACCOUNT_SESSIONS)) {
            jsonError(request, response, 429, "native_session_capacity", "Attends l’expiration d’une session avant d’en ouvrir une autre.");
            return;
        }

        codes.delete(key);
        const expiresAt = redeemedAt + TOKEN_LIFETIME;
        const token = addGrant(sessions, nativeScopes.get(grant.scope).token, 32, grant.accountId, grant.scope, expiresAt);
        send(request, response, 200, { token, expiresAt: new Date(expiresAt).toISOString() });
    }

    async function handle(request, response, url) {
        if (url.pathname !== BASE && !url.pathname.startsWith(BASE + "/")) return false;
        if (url.pathname === REDEEM_PATH) {
            if (checkOrigin(request, response)) await redeem(request, response);
            return true;
        }

        const token = /^Bearer (mct[1-5]\..*)$/i.exec(request.headers.authorization ?? "")?.[1];
        if (!token) return false;
        if (!checkOrigin(request, response)) return true;
        const scope = scopeByToken.get(NATIVE_TOKEN.exec(token)?.[1]);
        const key = scope ? hash(token) : "";
        const session = sessions.get(key);
        const membershipAction = scope && scope !== "read" && request.method === "POST"
            && (url.pathname === BASE || url.pathname === BASE + "/join");
        const inviteRoute = (scope === "invitations" || scope === "sharing" || scope === "management") && INVITE_PATH.test(url.pathname);
        const inviteAction = inviteRoute && (request.method === "POST" || request.method === "DELETE");
        const sharingRoute = (scope === "sharing" || scope === "management") && SHARING_PATH.test(url.pathname);
        const managementRoute = scope === "management" && MANAGEMENT_PATH.test(url.pathname);
        const managementAction = managementRoute && request.method === "DELETE";
        if (request.method !== "GET" && !membershipAction && !inviteAction && !managementAction && !(sharingRoute && request.method === "PUT")) {
            const allow = inviteRoute ? "POST, DELETE" : sharingRoute ? "GET, PUT" : managementRoute
                ? (READ_PATH.test(url.pathname) ? "GET, DELETE" : "DELETE") : "GET";
            jsonError(request, response, 405, "method_not_allowed", "Cette session n’autorise pas cette méthode sur cette route.", { Allow: allow });
            return true;
        }
        if (request.method === "GET" && !sharingRoute && !READ_PATH.test(url.pathname)) {
            jsonError(request, response, 403, "native_scope_forbidden", "Cette session n’autorise pas cette action.");
            return true;
        }

        if (!session || session.expiresAt <= now() || session.scope !== scope) {
            sessions.delete(key);
            jsonError(request, response, 401, "native_session_expired", "La session a expiré. Crée un nouveau code depuis Midnightcord.", {
                "WWW-Authenticate": "Bearer"
            });
            return true;
        }

        if (!await serveTeams(request, response, url, session.accountId)) {
            jsonError(request, response, 404, "not_found", "Team introuvable.");
        }
        return true;
    }

    function forgetAccount(accountId) {
        for (const records of [codes, sessions]) {
            for (const [key, record] of records) {
                if (record.accountId === accountId) records.delete(key);
            }
        }
        for (const pending of pendingIssues) {
            if (pending.accountId === accountId) pending.revoked = true;
        }
        issueAttempts.delete(accountId);
    }

    return { issue, handle, forgetAccount };
}
