/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t } from "@api/i18n";
import { Button } from "@components/Button";
import { Card } from "@components/Card";
import { Flex } from "@components/Flex";
import { Heading } from "@components/Heading";
import { Link } from "@components/Link";
import { Paragraph } from "@components/Paragraph";
import type { UpdateEntry } from "@shared/updateInfo";
import { ModalCloseButton, ModalContent, ModalFooter, ModalHeader, ModalRoot, ModalSize, openModal } from "@utils/modal";
import { React, useEffect, useState } from "@webpack/common";
import type { ReactNode } from "react";

export const REPOSITORY_URL = "https://github.com/Karmahghosting/midnightcord";

export function getReleaseTag(hash: string | undefined) {
    return hash && /^v?\d+\.\d+\.\d+$/.test(hash) ? hash : undefined;
}

// Only render text from GitHub. The full release link opens the original formatting.
function formatReleaseNotes(body: string) {
    return body
        .replace(/^\*\*Full Changelog\*\*:[^\n]*$/gm, "")
        .replace(/^ {0,3}#{1,6}[ \t]+/gm, "")
        .replace(/^([ \t]*)[-*+][ \t]+/gm, "$1• ")
        .replace(/!?\[([^\]\n]+)\]\([^\n)]*\)/g, "$1")
        .replace(/\*\*([^*\n]+)\*\*|\x60([^\x60\n]+)\x60/g, "$1$2")
        .trim();
}

function getPresentation(entry: UpdateEntry) {
    const tag = getReleaseTag(entry.hash);
    const url = tag && entry.releaseUrl === REPOSITORY_URL + "/releases/tag/" + tag
        ? entry.releaseUrl : undefined;
    const notes = entry.releaseNotes ? formatReleaseNotes(entry.releaseNotes) : "";
    return { tag, url, notes };
}

function NotesBody({ notes, compact = false }: { notes: string; compact?: boolean; }) {
    return (
        <div style={{
            color: "var(--text-default)",
            fontSize: 13,
            lineHeight: 1.5,
            marginTop: 8,
            maxHeight: compact ? 180 : undefined,
            overflowY: compact ? "auto" : undefined,
            overflowWrap: "anywhere",
            whiteSpace: "pre-wrap"
        }}>
            {notes}
        </div>
    );
}

function ReleaseLink({ url }: { url: string; }) {
    return <Link href={url} style={{ fontSize: 13 }}>{t("View release on GitHub")}</Link>;
}

export function ReleaseNotesCard({ entry }: { entry: UpdateEntry; }) {
    const { tag, url, notes } = getPresentation(entry);
    if (!notes && !url) return null;

    return (
        <Card style={{ padding: "12px 16px", marginBottom: 12 }}>
            <Flex style={{ alignItems: "baseline", justifyContent: "space-between", flexWrap: "wrap" }} gap="8px">
                <Heading tag="h3" style={{ fontSize: 14, margin: 0 }}>{t("Release notes")}{tag ? " · " + tag : ""}</Heading>
                {url ? <ReleaseLink url={url} /> : null}
            </Flex>
            {notes ? <NotesBody notes={notes} compact /> : null}
        </Card>
    );
}

function ReleaseNotesDetails({ entry }: { entry: UpdateEntry | null; }) {
    const { notes, url } = entry ? getPresentation(entry) : { notes: "", url: undefined };
    return (
        <>
            {notes ? <NotesBody notes={notes} /> : <Paragraph>{t("Release notes are unavailable")}</Paragraph>}
            {url ? <div style={{ marginTop: 12 }}><ReleaseLink url={url} /></div> : null}
        </>
    );
}

function openNotesModal(title: string, key: string, content: ReactNode, onClose?: () => void): string {
    return openModal(props => (
        <ModalRoot {...props} size={ModalSize.MEDIUM} aria-label={title}>
            <ModalHeader>
                <Heading tag="h2" style={{ flex: 1, margin: 0 }}>{title}</Heading>
                <ModalCloseButton onClick={props.onClose} />
            </ModalHeader>
            <ModalContent style={{ padding: 16 }}>
                {content}
            </ModalContent>
            <ModalFooter>
                <Button onClick={props.onClose}>{t("Close")}</Button>
            </ModalFooter>
        </ModalRoot>
    ), { modalKey: key, onCloseCallback: onClose });
}

export function openReleaseNotesModal(entry: UpdateEntry, onClose?: () => void): string {
    const title = t("What's new") + " · " + entry.hash;
    return openNotesModal(title, "midnightcord-post-update-notes", <ReleaseNotesDetails entry={entry} />, onClose);
}

async function getReleaseNotes(tag: string): Promise<UpdateEntry | null> {
    try {
        const result = await VencordNative.updater.getReleaseNotes(tag);
        return result.ok && result.value?.hash === tag ? result.value : null;
    } catch {
        return null;
    }
}

function RequestedNotes({ request }: { request: Promise<UpdateEntry | null>; }) {
    const [entry, setEntry] = useState<UpdateEntry | null>();

    useEffect(() => {
        let active = true;
        void request.then(notes => {
            if (active) setEntry(notes);
        });
        return () => { active = false; };
    }, [request]);

    return entry === undefined
        ? <Paragraph role="status">{t("Loading...")}</Paragraph>
        : <ReleaseNotesDetails entry={entry} />;
}

export function openReleaseNotesForTag(tag: string): string {
    const title = t("Release notes") + " · " + tag;
    return openNotesModal(title, "midnightcord-release-notes-" + tag, <RequestedNotes request={getReleaseNotes(tag)} />);
}
