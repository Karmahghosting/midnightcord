# SPDX-License-Identifier: GPL-3.0-or-later

param(
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [string] $ToolDirectory
)

$ErrorActionPreference = 'Stop'
if (-not $ToolDirectory) { $ToolDirectory = Split-Path -Parent (Get-Command cl.exe -ErrorAction Stop).Source }
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$scratch = Join-Path ([IO.Path]::GetTempPath()) ("midnightcord-native-bridge-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null

try {
    $compiler = Join-Path $ToolDirectory 'cl.exe'
    $librarian = Join-Path $ToolDirectory 'lib.exe'
    $linker = Join-Path $ToolDirectory 'link.exe'
    $imports = foreach ($module in @('bcrypt', 'kernel32')) {
        $definition = Join-Path $PSScriptRoot "$module.def"
        $import = Join-Path $scratch "$module.lib"
        & $librarian /NOLOGO /MACHINE:X64 "/DEF:$definition" "/OUT:$import" | Out-Host
        if ($LASTEXITCODE) { throw "Unable to create the $module import library." }
        $import
    }
    $source = Join-Path $PSScriptRoot 'bridge.c'
    $object = Join-Path $scratch 'bridge.obj'
    & $compiler /nologo /c /TC /std:c11 /O2 /GS /W4 /WX /Zl "/Fo$object" $source | Out-Host
    if ($LASTEXITCODE) { throw 'Unable to compile the native DiscordBridge transport.' }

    $binaryName = 'Midnightcord-Discord-Bridge-x64.dll'
    $temporaryLibrary = Join-Path $scratch $binaryName
    $exports = Join-Path $scratch 'bridge.lib'
    & $linker /NOLOGO /DLL /NOENTRY /NODEFAULTLIB /MACHINE:X64 /INCREMENTAL:NO /Brepro /DYNAMICBASE /HIGHENTROPYVA /NXCOMPAT /WX "/OUT:$temporaryLibrary" "/IMPLIB:$exports" $object @imports
    if ($LASTEXITCODE) { throw 'Unable to link the native DiscordBridge transport.' }

    New-Item -ItemType Directory -Force -Path $output | Out-Null
    $library = Join-Path $output $binaryName
    Copy-Item -LiteralPath $temporaryLibrary -Destination $library -Force
    Get-FileHash -LiteralPath $library -Algorithm SHA256
} finally {
    foreach ($file in Get-ChildItem -LiteralPath $scratch -File) { Remove-Item -LiteralPath $file.FullName }
    Remove-Item -LiteralPath $scratch
}
