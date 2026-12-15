# -StkDirectory is accepted for the CI call that still passes it; the
# publisher reads the stats log itself and no longer runs the binary.
param([string]$StkDirectory)
$ErrorActionPreference = "Stop"
$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("stk-publisher-test-" + [guid]::NewGuid())
$oldData = $env:STK_DATA_DIR
try {
    New-Item -ItemType Directory -Path $testRoot | Out-Null
    $env:STK_DATA_DIR = $testRoot
    # Reductions: 0.9, 0.6667, 0.8, 0.9 -> median 0.85. Three of four files are
    # under 32 KB. The dup record and the zero-byte file are ignored.
    @'
{"ts":1784592000,"file":"old","file_bytes":1000,"sent_bytes":100,"kind":"clamp"}
{"ts":1784592000,"client":"claude","file":"a","file_bytes":3000,"sent_bytes":1000,"kind":"clamp"}
{"ts":1784592000,"client":"codex","file":"b","file_bytes":5000,"sent_bytes":1000,"kind":"clamp"}
{"ts":1784592000,"client":"claude","file":"c","file_bytes":40000,"sent_bytes":4000,"kind":"clamp"}
{"ts":1784592000,"client":"claude","file":"a","file_bytes":3000,"sent_bytes":3000,"kind":"dup"}
{"ts":1784592000,"client":"claude","file":"e","file_bytes":0,"sent_bytes":0,"kind":"clamp"}
'@ | Set-Content -LiteralPath (Join-Path $testRoot "stats.jsonl") -Encoding ASCII
    $readBackFile = Join-Path $testRoot "read-back.json"
    '{"snapshotDate":"2026-01-02","stk":{"followedClamps":12,"keptOutMean":0.25,"readMostBackShare":0.75}}' |
        Set-Content -LiteralPath $readBackFile -Encoding ASCII
    $outputFile = Join-Path $testRoot "snapshot.json"
    $publisher = Join-Path $PSScriptRoot "publish-stats.ps1"

    & $publisher -SnapshotOnly -OutputPath $outputFile -ReadBackSource $readBackFile
    $raw = Get-Content -LiteralPath $outputFile -Raw
    $snapshot = $raw | ConvertFrom-Json
    if ($snapshot.outline.clamps -ne 4 -or
        $snapshot.outline.reduction_median -ne 0.85 -or
        $snapshot.outline.under_32kb_share -ne 0.75) { throw "Publisher got the outline figures wrong: $raw" }
    if ($snapshot.read_back.clamps -ne 12 -or
        $snapshot.read_back.kept_out_mean -ne 0.25 -or
        $snapshot.read_back.read_most_back_share -ne 0.75 -or
        $snapshot.read_back.snapshot_date -ne "2026-01-02") { throw "Publisher got the read-back figures wrong: $raw" }
    if ($raw -match 'est_tokens|bytes_avoided') { throw "Publisher wrote a raw token or byte total: $raw" }

    & $publisher -SnapshotOnly -OutputPath $outputFile -ReadBackSource ""
    $snapshot = Get-Content -LiteralPath $outputFile -Raw | ConvertFrom-Json
    if ($null -ne $snapshot.read_back -or $snapshot.outline.clamps -ne 4) { throw "Publisher mishandled a skipped read-back source" }

    Write-Host "PASS: publisher writes outline and read-back shares, and no raw totals"
} finally {
    $env:STK_DATA_DIR = $oldData
    $resolved = [System.IO.Path]::GetFullPath($testRoot)
    $expectedParent = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\')
    if ((Split-Path -Parent $resolved) -eq $expectedParent -and
        (Split-Path -Leaf $resolved).StartsWith("stk-publisher-test-")) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
