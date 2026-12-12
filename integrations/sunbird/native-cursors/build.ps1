# SPDX-License-Identifier: GPL-3.0-or-later

param([Parameter(Mandatory)] [string] $OutputDirectory)

$ErrorActionPreference = 'Stop'
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$target = Join-Path $PSScriptRoot 'target'
$manifest = Join-Path $PSScriptRoot 'Cargo.toml'
$platform = 'x86_64-pc-windows-msvc'
$release = Join-Path $target "$platform/release"

cargo build --manifest-path $manifest --release --locked --target $platform --target-dir $target --bin midnightcord-cursor-worker
if ($LASTEXITCODE) { throw 'Échec de compilation du gardien CursorMacOS.' }

$previousWorker = $env:MIDNIGHTCORD_CURSOR_WORKER_EXE
try {
    $env:MIDNIGHTCORD_CURSOR_WORKER_EXE = (Resolve-Path -LiteralPath (Join-Path $release 'midnightcord-cursor-worker.exe')).Path
    cargo build --manifest-path $manifest --release --locked --target $platform --target-dir $target --lib --features controller
    if ($LASTEXITCODE) { throw 'Échec de compilation de la bibliothèque CursorMacOS.' }
} finally {
    $env:MIDNIGHTCORD_CURSOR_WORKER_EXE = $previousWorker
}

New-Item -ItemType Directory -Force -Path $output | Out-Null
$library = Join-Path $output 'Midnightcord-Native-Cursors-x64.dll'
$compiled = Join-Path $release 'midnightcord_native_cursors.dll'
Copy-Item -LiteralPath $compiled -Destination $library -Force
Get-FileHash -LiteralPath $library -Algorithm SHA256
