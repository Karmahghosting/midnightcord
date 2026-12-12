# SPDX-License-Identifier: GPL-3.0-or-later

param([Parameter(Mandatory)] [string] $OutputDirectory)

$ErrorActionPreference = 'Stop'
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$target = Join-Path $PSScriptRoot 'target'
$platform = 'x86_64-pc-windows-msvc'
cargo build --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --release --locked --target $platform --target-dir $target
if ($LASTEXITCODE) { throw 'Échec de compilation de la visionneuse ImageZoom.' }

New-Item -ItemType Directory -Force -Path $output | Out-Null
$library = Join-Path $output 'Midnightcord-Native-Image-Viewer-x64.dll'
$compiled = Join-Path $target "$platform/release/midnightcord_native_image_viewer.dll"
Copy-Item -LiteralPath $compiled -Destination $library -Force
Get-FileHash -LiteralPath $library -Algorithm SHA256
