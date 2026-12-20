/* SPDX-License-Identifier: GPL-3.0-or-later */

// Check the named exports without loading a Windows DLL on the build machine.
// Called after the bundle builder has checked the PE32+ and AMD64 headers.
export function checkNarratorExports(image, pe) {
    const required = new Set(["sunbird_native_init", "sunbird_native_unload",
        ...["claim", "release", "speak_owned", "stop_owned", "voices"].map(name => "midnightcord_narrator_" + name)]);
    const optional = pe + 24;
    const sections = optional + image.readUInt16LE(pe + 20);
    const count = image.readUInt16LE(pe + 6);
    const invalid = () => { throw new Error("Table d’export VcNarrator invalide. Recompile la DLL avec native-vc-narrator/build.ps1."); };
    if (sections < optional + 120 || sections + count * 40 > image.length || count > 96
        || !image.readUInt32LE(optional + 108)) invalid();

    function offset(rva, size) {
        for (let i = 0; i < count; i++) {
            const section = sections + i * 40;
            const relative = rva - image.readUInt32LE(section + 12);
            const raw = image.readUInt32LE(section + 20) + relative;
            if (relative >= 0 && relative + size <= image.readUInt32LE(section + 16) && raw + size <= image.length) return raw;
        }
        invalid();
    }

    const directory = offset(image.readUInt32LE(optional + 112), 40);
    const names = image.readUInt32LE(directory + 24);
    if (!names || names > 4096) invalid();
    const table = offset(image.readUInt32LE(directory + 32), names * 4);
    for (let i = 0; i < names; i++) {
        const name = offset(image.readUInt32LE(table + i * 4), 1);
        const end = image.subarray(name, name + 256).indexOf(0);
        if (end < 0) invalid();
        required.delete(image.toString("latin1", name, name + end));
    }
    if (required.size) throw new Error("Recompile VcNarrator avec native-vc-narrator/build.ps1. Fonctions absentes : " + [...required].join(", "));
}
