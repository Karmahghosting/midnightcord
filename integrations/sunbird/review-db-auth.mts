/* SPDX-License-Identifier: GPL-3.0-or-later */

import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Method = "GET" | "POST" | "PUT" | "DELETE";
type Options = { method: Method; maxBytes: number; authorization?: string; body?: string; };
export interface ReviewAuthHost {
    discord?: {
        authorize?(options: { clientId: string; redirectUri: string; scopes: string[]; responseType: "code"; }): Promise<string>;
    };
    fetchJsonStrict?(url: string, options: Options): Promise<{ readonly status: number; readonly body: Uint8Array; }>;
}

const service = "https://manti.vendicated.dev/api/reviewdb";
const redirectUri = service + "/auth";
const callback = redirectUri + "?code=";
const maxBytes = 64 * 1024;
export const reviewLimit = 250;

export function validReview(text: string) {
    return typeof text === "string" && text.length <= reviewLimit && text.trim().length > 0
        && !/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(text);
}

function reviewId(id: unknown): id is number {
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
}

export function reviewLogin(host: ReviewAuthHost) {
    if (typeof host.discord?.authorize !== "function" || typeof host.fetchJsonStrict !== "function") return;
    const authorize = host.discord.authorize.bind(host.discord);
    const send = host.fetchJsonStrict.bind(host);
    return async (account: string, profile: string, active: () => boolean) => {
        if (!isSnowflake(account) || !isSnowflake(profile) || !active()) throw new Error();

        async function request(path: string, method: Method, authorization?: string, body?: object) {
            if (!active()) throw new Error();
            const options: Options = { method, maxBytes };
            if (authorization) options.authorization = authorization;
            if (body) options.body = JSON.stringify(body);
            const response = await send(service + path, options);
            const bytes = response.body;
            try {
                if (!active() || !(bytes instanceof Uint8Array) || bytes.byteLength > maxBytes
                    || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300) throw new Error();
                if (response.status === 204 && !bytes.length) return { success: true } as Record<string, unknown>;
                const data = object(JSON.parse(decodeSunbirdCloudText(bytes)));
                if (data.success !== undefined && data.success !== true) throw new Error();
                return data;
            } finally { if (bytes instanceof Uint8Array) bytes.fill(0); }
        }

        // Match Classic's ReviewDB OAuth contract. Never forward a URL supplied by a callback.
        async function exchange() {
            const location = await authorize({
                clientId: "915703782174752809", responseType: "code", scopes: ["identify"], redirectUri
            });
            if (!active() || typeof location !== "string" || !location.startsWith(callback)) throw new Error();
            const code = location.slice(callback.length);
            if (code.length < 8 || code.length > 256 || /[^A-Za-z0-9._~-]/u.test(code)) throw new Error();
            const { token } = await request("/auth?code=" + code + "&clientMod=vencord", "GET");
            if (typeof token !== "string" || token.length < 1 || token.length > 4096 || /[^\x21-\x7E]/u.test(token)) throw new Error();
            return token;
        }

        let credential = await exchange();
        const me = await request("/users", "POST", credential);
        if (!active() || me.discordID !== account || (me.type !== 0 && me.type !== 1)) throw new Error();

        const path = "/users/" + profile + "/reviews";
        const votes = new Map<number, boolean>();
        const { votes: previous } = await request(path + "/votes", "GET", credential);
        if (!active() || (previous !== null && (!Array.isArray(previous) || previous.length > 2048))) throw new Error();
        for (const raw of previous ?? []) {
            const item = object(raw);
            if (!reviewId(item.reviewID) || typeof item.isUpvote !== "boolean" || votes.has(item.reviewID)) throw new Error();
            votes.set(item.reviewID, item.isUpvote);
        }

        async function change(route: string, method: Method, body?: object) {
            if (!credential) throw new Error();
            const result = await request(route, method, credential, body);
            if (!credential || !active() || (result.success !== true && typeof result.message !== "string")) throw new Error();
        }

        return {
            close() { credential = ""; votes.clear(); },
            publish(comment: string) {
                if (profile === account || !validReview(comment)) throw new Error();
                return change(path, "PUT", { userid: profile, comment });
            },
            voteOf(id: number) { return votes.get(id); },
            async vote(id: number, up: boolean | null) {
                if (!reviewId(id) || (up !== null && typeof up !== "boolean")) throw new Error();
                const route = "/reviews/" + id + "/vote";
                if (up === null) {
                    await change(route, "DELETE");
                    votes.delete(id);
                } else {
                    await change(route, "POST", { isUpvote: up });
                    votes.set(id, up);
                }
            }
        };
    };
}

export type ReviewSession = Awaited<ReturnType<NonNullable<ReturnType<typeof reviewLogin>>>>;
