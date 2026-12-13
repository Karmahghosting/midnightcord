# SPDX-License-Identifier: GPL-3.0-or-later

param(
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [string] $TargetDirectory = $env:CARGO_TARGET_DIR
)

$ErrorActionPreference = 'Stop'
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if (-not $TargetDirectory) {
    # Keep MSVC's linker paths short and isolate each checkout's compiled library.
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $checkout = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($PSScriptRoot)), 0, 6).Replace('-', '') }
    finally { $hasher.Dispose() }
    $TargetDirectory = Join-Path ([IO.Path]::GetTempPath()) "mc-dictation-$checkout"
}
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($TargetDirectory)
cargo build --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --release --locked --target x86_64-pc-windows-msvc --target-dir $target
if ($LASTEXITCODE) { throw 'VoiceDictation Windows library build failed.' }

New-Item -ItemType Directory -Force -Path $output | Out-Null
$library = Join-Path $output 'Midnightcord-Voice-Dictation-x64.dll'
$compiled = Join-Path $target 'x86_64-pc-windows-msvc/release/midnightcord_native_voice_dictation.dll'
Copy-Item -LiteralPath $compiled -Destination $library -Force
Get-FileHash -LiteralPath $library -Algorithm SHA256
