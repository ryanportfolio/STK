# Publish docs/data/gain.json: the percentages the public page shows.
# No token or byte totals are published; they do not carry over to another
# person's sessions.
#   outline    computed here from STK's own log (stats.jsonl).
#   read_back  copied from savetokens.tips' public snapshot, which is worked
#              out from Claude Code transcripts (STK does not read those).
# The scheduled job runs from the clean main checkout.
# Use -SnapshotOnly -OutputPath <file> to export without Git operations.
# -ReadBackSource takes a URL or a local file; an empty string skips it.

param(
    [switch]$SnapshotOnly,
    [string]$OutputPath,
    [string]$ReadBackSource = "https://savetokens.tips/data/snapshot.json"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$PublishedFile = Join-Path $RepoRoot "docs\data\gain.json"
$OutFile = $PublishedFile
if ($SnapshotOnly) {
    if (-not $OutputPath) { throw "-SnapshotOnly requires -OutputPath" }
    $OutFile = [System.IO.Path]::GetFullPath($OutputPath)
} elseif ($OutputPath) { throw "-OutputPath requires -SnapshotOnly" }

function Invoke-Git {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$GitArgs
    )

    $output = & git @GitArgs
    if ($LASTEXITCODE -ne 0) {
        throw "git $($GitArgs -join ' ') failed (exit $LASTEXITCODE)"
    }
    $output
}

function Get-Share {
    param([double]$Value)
    [math]::Round($Value, 4)
}

# Median of 1 - sent_bytes / file_bytes over clamp records, plus the share of
# clamps that hit a file under 32 KB.
function Get-OutlineFigures {
    param([string]$StatsFile)

    if (-not (Test-Path -LiteralPath $StatsFile)) { throw "stats log not found: $StatsFile" }
    $reductions = New-Object System.Collections.Generic.List[double]
    $small = 0
    # Open with write sharing: the hooks append to this log while it is read.
    $stream = New-Object System.IO.FileStream($StatsFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
    $reader = New-Object System.IO.StreamReader($stream)
    try {
    while ($null -ne ($line = $reader.ReadLine())) {
        if ($line -notmatch '"kind"\s*:\s*"clamp"') { continue }
        if ($line -notmatch '"file_bytes"\s*:\s*(\d+)') { continue }
        $fileBytes = [double]$Matches[1]
        if ($line -notmatch '"sent_bytes"\s*:\s*(\d+)') { continue }
        $sentBytes = [double]$Matches[1]
        if ($fileBytes -le 0) { continue }
        $ratio = $sentBytes / $fileBytes
        if ($ratio -gt 1) { $ratio = 1.0 }
        $reductions.Add(1.0 - $ratio)
        if ($fileBytes -lt 32768) { $small++ }
    }
    } finally { $reader.Dispose(); $stream.Dispose() }
    if ($reductions.Count -eq 0) { throw "no clamp records in $StatsFile; nothing to publish" }
    $reductions.Sort()
    $n = $reductions.Count
    $median = if ($n % 2) { $reductions[($n - 1) / 2] } else { ($reductions[$n / 2 - 1] + $reductions[$n / 2]) / 2 }
    [ordered]@{
        clamps           = $n
        reduction_median = Get-Share $median
        under_32kb_share = Get-Share ($small / $n)
    }
}

function Get-ReadBackFigures {
    param([string]$Source)

    if (-not $Source) { return $null }
    if ($Source -match '^https?://') {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $snap = Invoke-RestMethod -Uri $Source -TimeoutSec 20
    } else {
        $snap = Get-Content -LiteralPath $Source -Raw | ConvertFrom-Json
    }
    $s = $snap.stk
    if (-not $snap.snapshotDate -or $null -eq $s -or $null -eq $s.keptOutMean -or $null -eq $s.readMostBackShare -or $null -eq $s.followedClamps) {
        throw "read-back snapshot lacks the stk figures"
    }
    [ordered]@{
        snapshot_date        = [string]$snap.snapshotDate
        clamps               = [long]$s.followedClamps
        kept_out_mean        = Get-Share $s.keptOutMean
        read_most_back_share = Get-Share $s.readMostBackShare
        source               = $Source
    }
}

Push-Location $RepoRoot
try {
    if (-not $SnapshotOnly) {
    # Pull remote changes before generating data. If a push loses a race, the
    # next run rebases the unpublished snapshot and retries automatically.
    $branch = (Invoke-Git -GitArgs @("branch", "--show-current") | Out-String).Trim()
    if ($branch -ne "main") {
        throw "stats publisher must run from main; current branch is '$branch'"
    }

    $trackedChanges = Invoke-Git -GitArgs @("status", "--porcelain", "--untracked-files=no")
    if ($trackedChanges) {
        throw "tracked working-tree changes found; refusing to publish"
    }

    Invoke-Git -GitArgs @("fetch", "origin", "main") | Out-Host
    Invoke-Git -GitArgs @("rebase", "origin/main") | Out-Host
    }

    $dataDir = if ($env:STK_DATA_DIR) { $env:STK_DATA_DIR } else { Join-Path $env:LOCALAPPDATA "stk" }
    $outline = Get-OutlineFigures -StatsFile (Join-Path $dataDir "stats.jsonl")

    # The last published file, for two uses: keep its read_back block when the
    # source cannot be reached, and skip the commit when no figure moved.
    $previous = $null
    if (Test-Path -LiteralPath $PublishedFile) {
        try { $previous = Get-Content -LiteralPath $PublishedFile -Raw | ConvertFrom-Json } catch { }
    }

    $readBack = $null
    try {
        $readBack = Get-ReadBackFigures -Source $ReadBackSource
    } catch {
        Write-Warning "read-back figures unavailable ($($_.Exception.Message)); keeping the last published ones"
        if ($previous -and $previous.read_back) { $readBack = $previous.read_back }
    }

    $figures = [ordered]@{ outline = $outline; read_back = $readBack }
    if (-not $SnapshotOnly -and $previous) {
        $before = [ordered]@{ outline = $previous.outline; read_back = $previous.read_back } | ConvertTo-Json -Depth 4 -Compress
        if ($before -eq ($figures | ConvertTo-Json -Depth 4 -Compress)) {
            # A snapshot committed by an earlier run whose push failed still has to go out.
            $ahead = [int]((Invoke-Git -GitArgs @("rev-list", "--count", "origin/main..HEAD") | Out-String).Trim())
            if ($ahead -gt 0) {
                Invoke-Git -GitArgs @("push", "origin", "main") | Out-Host
                Write-Host "figures unchanged; pushed $ahead pending snapshot commit(s)."
                return
            }
            Write-Host "figures unchanged; nothing to publish."
            return
        }
    }

    $snapshot = [ordered]@{
        generated_at = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
        outline      = $outline
        read_back    = $readBack
    }

    New-Item -ItemType Directory -Force -Path (Split-Path $OutFile) | Out-Null
    $json = $snapshot | ConvertTo-Json -Depth 4
    Set-Content -Path $OutFile -Value $json -Encoding UTF8
    if ($SnapshotOnly) {
        Write-Host "Snapshot written to $OutFile (no Git changes or publication)."
        return
    }

    # --- commit + push only if the snapshot changed ---
    $status = Invoke-Git -GitArgs @("status", "--porcelain", "--", "docs/data/gain.json")
    if (-not $status) {
        Write-Host "gain.json unchanged; nothing to publish."
        return
    }

    Invoke-Git -GitArgs @("add", "docs/data/gain.json") | Out-Null
    Invoke-Git -GitArgs @("commit", "-m", "chore: stats snapshot $($snapshot.generated_at)") | Out-Null
    Invoke-Git -GitArgs @("push", "origin", "main") | Out-Host
    Write-Host "Published snapshot $($snapshot.generated_at)."
} finally {
    Pop-Location
}
