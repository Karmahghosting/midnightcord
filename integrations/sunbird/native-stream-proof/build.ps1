# SPDX-License-Identifier: GPL-3.0-or-later

param([Parameter(Mandatory)] [string] $OutputDirectory)

$ErrorActionPreference = 'Stop'
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$target = Join-Path $PSScriptRoot 'target'
cargo build --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --release --locked --target x86_64-pc-windows-msvc --target-dir $target
if ($LASTEXITCODE) { throw 'Échec de compilation de la bibliothèque StreamProof.' }

New-Item -ItemType Directory -Force -Path $output | Out-Null
$library = Join-Path $output 'Midnightcord-Native-Stream-Proof-x64.dll'
$compiled = Join-Path $target 'x86_64-pc-windows-msvc/release/midnightcord_native_stream_proof.dll'
Copy-Item -LiteralPath $compiled -Destination $library -Force
Get-FileHash -LiteralPath $library -Algorithm SHA256
