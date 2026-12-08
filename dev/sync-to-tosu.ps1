<#
.SYNOPSIS
Sync Session Summary plugin files from this Git repo to the live tosu counter directory.

.DESCRIPTION
Copies an explicit allowlist of runtime plugin files (root assets, fonts/, js/, tools/)
to the tosu static counter directory while never touching sessions/ or recorder logs.
Supports -WhatIf for dry runs, -IncludeDev to also sync dev/, -Prune to remove stale
files inside synced subdirectories, and -RestartRecorder to gracefully restart
tools/session-recorder.py after updating tools/.

.EXAMPLE
.\dev\sync-to-tosu.ps1 -WhatIf

.EXAMPLE
.\dev\sync-to-tosu.ps1

.EXAMPLE
.\dev\sync-to-tosu.ps1 -RestartRecorder
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$Target = $(if ($env:TOSU_COUNTER_DIR) { $env:TOSU_COUNTER_DIR } else { 'D:\Users\myself\Desktop\tosu\static\Session Summary by Hermes' }),
    [switch]$IncludeDev,
    [switch]$Prune,
    [switch]$SkipCheck,
    [switch]$RestartRecorder,
    [int]$RecorderPort = 8788
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RootFiles = @(
    'index.html',
    'main.css',
    'main.js',
    'metadata.txt',
    'readme.md',
    'settings.json'
)

$SyncDirs = @('fonts', 'js', 'tools')
if ($IncludeDev) {
    $SyncDirs += 'dev'
}

function Resolve-NormalizedPath {
    param([Parameter(Mandatory)][string]$Path)
    return [System.IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
}

function Test-FilesEqual {
    param(
        [Parameter(Mandatory)][string]$PathA,
        [Parameter(Mandatory)][string]$PathB
    )
    if (-not (Test-Path -LiteralPath $PathB -PathType Leaf)) {
        return $false
    }
    $itemA = Get-Item -LiteralPath $PathA
    $itemB = Get-Item -LiteralPath $PathB
    if ($itemA.Length -ne $itemB.Length) {
        return $false
    }
    $hashA = (Get-FileHash -LiteralPath $PathA -Algorithm SHA256).Hash
    $hashB = (Get-FileHash -LiteralPath $PathB -Algorithm SHA256).Hash
    return $hashA -eq $hashB
}

function Test-IsIgnoredRelativePath {
    param([Parameter(Mandatory)][string]$RelativePath)
    $normalized = $RelativePath -replace '\\', '/'
    if ($normalized -match '(^|/)__pycache__(/|$)') { return $true }
    if ($normalized -match '\.py[co]$') { return $true }
    if ($normalized -ieq 'dev/sync-to-tosu.ps1') { return $true }
    return $false
}

function Get-SyncPlan {
    param(
        [Parameter(Mandatory)][string]$SourceRoot,
        [Parameter(Mandatory)][string]$TargetRoot,
        [Parameter(Mandatory)][string[]]$Files,
        [Parameter(Mandatory)][string[]]$Dirs
    )
    $plan = [System.Collections.Generic.List[object]]::new()

    foreach ($file in $Files) {
        $src = Join-Path $SourceRoot $file
        if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
            throw "Missing required source file: $src"
        }
        $plan.Add([PSCustomObject]@{
            RelativePath = $file
            SourcePath   = $src
            TargetPath   = Join-Path $TargetRoot $file
            Group        = 'root'
        })
    }

    foreach ($dir in $Dirs) {
        $srcDir = Join-Path $SourceRoot $dir
        if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) {
            continue
        }
        $entries = Get-ChildItem -LiteralPath $srcDir -Recurse -File
        foreach ($entry in $entries) {
            $rel = $entry.FullName.Substring($SourceRoot.Length + 1)
            if (Test-IsIgnoredRelativePath -RelativePath $rel) {
                continue
            }
            $plan.Add([PSCustomObject]@{
                RelativePath = $rel
                SourcePath   = $entry.FullName
                TargetPath   = Join-Path $TargetRoot $rel
                Group        = $dir
            })
        }
    }

    return $plan
}

function Find-ExtraTargetFiles {
    param(
        [Parameter(Mandatory)][string]$TargetRoot,
        [Parameter(Mandatory)][string[]]$Dirs,
        [Parameter(Mandatory)][System.Collections.Generic.HashSet[string]]$ExpectedRelPaths
    )
    $extras = [System.Collections.Generic.List[object]]::new()

    foreach ($dir in $Dirs) {
        $targetDir = Join-Path $TargetRoot $dir
        if (-not (Test-Path -LiteralPath $targetDir -PathType Container)) {
            continue
        }
        $entries = Get-ChildItem -LiteralPath $targetDir -Recurse -File
        foreach ($entry in $entries) {
            $rel = $entry.FullName.Substring($TargetRoot.Length + 1)
            if (Test-IsIgnoredRelativePath -RelativePath $rel) {
                continue
            }
            if (-not $ExpectedRelPaths.Contains($rel)) {
                $extras.Add([PSCustomObject]@{
                    RelativePath = $rel
                    TargetPath   = $entry.FullName
                })
            }
        }
    }

    return $extras
}

function Test-RecorderHealth {
    param([int]$Port)
    try {
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -Method Get -TimeoutSec 2
        return ($null -ne $resp -and $null -ne $resp.PSObject.Properties['ok'] -and [bool]$resp.ok)
    } catch {
        return $false
    }
}

function Wait-RecorderState {
    param(
        [int]$Port,
        [bool]$WantRunning,
        [int]$TimeoutSeconds = 6
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if ((Test-RecorderHealth -Port $Port) -eq $WantRunning) {
            return $true
        }
        Start-Sleep -Milliseconds 250
    }
    return ((Test-RecorderHealth -Port $Port) -eq $WantRunning)
}

function Resolve-PythonWindowless {
    foreach ($cmd in @('pyw.exe', 'pythonw.exe')) {
        $found = Get-Command $cmd -ErrorAction SilentlyContinue
        if ($found) {
            return $found.Source
        }
    }
    $py = Get-Command 'py.exe' -ErrorAction SilentlyContinue
    if ($py) {
        $exe = & $py.Source -c "import pathlib, sys; print(pathlib.Path(sys.executable).with_name('pythonw.exe'))"
        if ($exe -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
            return $exe.Trim()
        }
    }
    throw 'Could not locate pyw.exe or pythonw.exe to launch session-recorder.py'
}

function Restart-RecorderService {
    param(
        [Parameter(Mandatory)][string]$TargetRoot,
        [int]$Port
    )
    $recorderScript = Join-Path $TargetRoot 'tools\session-recorder.py'
    if (-not (Test-Path -LiteralPath $recorderScript -PathType Leaf)) {
        throw "Recorder script not found in target: $recorderScript"
    }

    if (Test-RecorderHealth -Port $Port) {
        Write-Host "Stopping running session-recorder on http://127.0.0.1:$Port ..."
        try {
            Invoke-RestMethod -Uri "http://127.0.0.1:$Port/__shutdown" -Method Post -TimeoutSec 3 | Out-Null
        } catch {
            throw "Failed to send shutdown request to http://127.0.0.1:${Port}/__shutdown: $($_.Exception.Message)"
        }
        if (-not (Wait-RecorderState -Port $Port -WantRunning $false -TimeoutSeconds 8)) {
            throw "session-recorder on port $Port did not stop within timeout."
        }
    }

    $pythonw = Resolve-PythonWindowless
    Write-Host "Starting session-recorder via $pythonw ..."
    $argList = @("`"$recorderScript`"")
    if ($Port -ne 8788) {
        $argList += @('--port', $Port)
    }
    Start-Process -FilePath $pythonw -ArgumentList $argList -WorkingDirectory $TargetRoot -WindowStyle Hidden

    if (-not (Wait-RecorderState -Port $Port -WantRunning $true -TimeoutSeconds 8)) {
        throw "session-recorder did not become healthy on http://127.0.0.1:$Port/health after restart."
    }
    Write-Host "Recorder restarted and healthy on http://127.0.0.1:$Port"
}

# ---- Main ----
$SourceRoot = Resolve-NormalizedPath (Split-Path -Parent $PSScriptRoot)
$TargetRoot = Resolve-NormalizedPath $Target

if ($SourceRoot -ieq $TargetRoot) {
    throw "Source and target directories are identical: $SourceRoot"
}
if (-not (Test-Path -LiteralPath $TargetRoot -PathType Container)) {
    throw "Target directory does not exist: $TargetRoot"
}

if (-not $SkipCheck) {
    $checkScript = Join-Path $SourceRoot 'dev\check-settings.mjs'
    if (Test-Path -LiteralPath $checkScript -PathType Leaf) {
        $node = Get-Command 'node' -ErrorAction SilentlyContinue
        if (-not $node) {
            throw 'node not found on PATH (pass -SkipCheck to bypass settings consistency check).'
        }
        Write-Host 'Running settings consistency check (dev/check-settings.mjs)...'
        & $node.Source $checkScript
        if ($LASTEXITCODE -ne 0) {
            throw 'Settings consistency check failed; aborting sync.'
        }
    }
}

$plan = Get-SyncPlan -SourceRoot $SourceRoot -TargetRoot $TargetRoot -Files $RootFiles -Dirs $SyncDirs
$expectedSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)

$copied = 0
$unchanged = 0
$toolsChanged = $false

foreach ($item in $plan) {
    [void]$expectedSet.Add($item.RelativePath)
    if (Test-FilesEqual -PathA $item.SourcePath -PathB $item.TargetPath) {
        $unchanged++
        continue
    }

    $status = if (Test-Path -LiteralPath $item.TargetPath -PathType Leaf) { 'UPDATE' } else { 'ADD' }
    $parentDir = Split-Path -Parent $item.TargetPath
    if ($PSCmdlet.ShouldProcess($item.TargetPath, "$status from $($item.RelativePath)")) {
        if (-not (Test-Path -LiteralPath $parentDir -PathType Container)) {
            New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
        }
        Copy-Item -LiteralPath $item.SourcePath -Destination $item.TargetPath -Force
    }
    Write-Host ("  [{0,-6}] {1}" -f $status, $item.RelativePath)
    $copied++
    if ($item.Group -eq 'tools') {
        $toolsChanged = $true
    }
}

$extras = Find-ExtraTargetFiles -TargetRoot $TargetRoot -Dirs $SyncDirs -ExpectedRelPaths $expectedSet
$pruned = 0
foreach ($extra in $extras) {
    if ($Prune) {
        if ($PSCmdlet.ShouldProcess($extra.TargetPath, "PRUNE extra file $($extra.RelativePath)")) {
            Remove-Item -LiteralPath $extra.TargetPath -Force
        }
        Write-Host ("  [PRUNE ] {0}" -f $extra.RelativePath)
        $pruned++
    } else {
        Write-Host ("  [EXTRA ] {0} (kept; pass -Prune to remove)" -f $extra.RelativePath)
    }
}

$modeLabel = if ($WhatIfPreference) { 'Dry run' } else { 'Sync complete' }
Write-Host ''
Write-Host ("{0} -> {1}" -f $modeLabel, $TargetRoot)
Write-Host ("  Changed: {0} | Unchanged: {1} | Pruned: {2} | sessions/ untouched" -f $copied, $unchanged, $pruned)

if ($RestartRecorder) {
    if ($PSCmdlet.ShouldProcess("http://127.0.0.1:$RecorderPort", 'Restart session-recorder.py')) {
        Restart-RecorderService -TargetRoot $TargetRoot -Port $RecorderPort
    }
} elseif ($toolsChanged) {
    Write-Host 'Note: tools/ changed. Re-run with -RestartRecorder to reload the running session-recorder.py.'
}
