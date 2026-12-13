/* SPDX-License-Identifier: GPL-3.0-or-later */

export type ChannelOverwrite = { id: string; type: 0 | 1; allow: bigint; deny: bigint; };

// Discord combines the role overwrites before applying the member's overwrite.
export function applyChannelOverwrites(
    base: bigint, guild: string, member: string, assigned: ReadonlySet<string>, overwrites: readonly ChannelOverwrite[]
) {
    let everyone: ChannelOverwrite | undefined;
    let memberRule: ChannelOverwrite | undefined;
    let allow = 0n;
    let deny = 0n;
    for (const overwrite of overwrites) {
        if (overwrite.type === 0 && overwrite.id === guild) everyone = overwrite;
        else if (overwrite.type === 0 && assigned.has(overwrite.id)) {
            allow |= overwrite.allow;
            deny |= overwrite.deny;
        } else if (overwrite.type === 1 && overwrite.id === member) memberRule = overwrite;
    }

    if (everyone) base = (base & ~everyone.deny) | everyone.allow;
    base = (base & ~deny) | allow;
    if (memberRule) base = (base & ~memberRule.deny) | memberRule.allow;
    return base;
}
