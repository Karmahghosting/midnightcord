# SPDX-License-Identifier: GPL-3.0-or-later

param(
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [string] $ToolDirectory
)

$ErrorActionPreference = 'Stop'

if (-not $ToolDirectory) {
    $ToolDirectory = Split-Path -Parent (Get-Command cl.exe -ErrorAction Stop).Source
}

$OutputDirectory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null

$compiler = Join-Path $ToolDirectory 'cl.exe'
$librarian = Join-Path $ToolDirectory 'lib.exe'
$linker = Join-Path $ToolDirectory 'link.exe'
$library = Join-Path $OutputDirectory 'Midnightcord-CloudEntropy-x64.dll'
$libraryImports = Join-Path $OutputDirectory 'Midnightcord-CloudEntropy-x64.lib'

$systemImports = foreach ($module in @('bcrypt', 'crypt32', 'kernel32')) {
    $moduleDefinition = Join-Path $PSScriptRoot "$module.def"
    $importLibrary = Join-Path $OutputDirectory "$module.lib"
    & $librarian /NOLOGO /MACHINE:X64 "/DEF:$moduleDefinition" "/OUT:$importLibrary" | Out-Host
    if ($LASTEXITCODE) { throw "Unable to create the $module import library." }
    $importLibrary
}

$objects = foreach ($module in @('entropy', 'credential', 'bookmarks')) {
    $source = Join-Path $PSScriptRoot "$module.c"
    $object = Join-Path $OutputDirectory "$module.obj"
    & $compiler /nologo /c /TC /std:c11 /O2 /GS /W4 /WX /Zl "/Fo$object" $source | Out-Host
    if ($LASTEXITCODE) { throw "Unable to compile $module.c." }
    $object
}

& $linker /NOLOGO /DLL /NOENTRY /NODEFAULTLIB /MACHINE:X64 /INCREMENTAL:NO /Brepro /DYNAMICBASE /HIGHENTROPYVA /NXCOMPAT /WX "/OUT:$library" "/IMPLIB:$libraryImports" @objects @systemImports
if ($LASTEXITCODE) { throw 'Unable to link the native entropy library.' }

Get-FileHash -LiteralPath $library -Algorithm SHA256
