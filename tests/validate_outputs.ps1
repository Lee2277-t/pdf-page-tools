$ErrorActionPreference = "Continue"
$testsDir = $PSScriptRoot
$outDir = Join-Path $testsDir "out"
$report = @()

function Add-Result($file, $kind, $pages, $items, $chars, $ok, $note) {
    $script:report += [pscustomobject]@{
        file  = $file.Substring($script:outDir.Length + 1)
        kind  = $kind
        pages = $pages
        items = $items
        chars = $chars
        ok    = $ok
        note  = $note
    }
}

$word = $null
try {
    $word = New-Object -ComObject Word.Application
    $word.Visible = $false
    $word.DisplayAlerts = 0
} catch {
    Write-Host "WORD_UNAVAILABLE: $($_.Exception.Message)"
}

$wordFiles = @(Get-ChildItem -Path $outDir -Recurse -Filter *.docx | Sort-Object FullName)
if ($word) {
    foreach ($f in $wordFiles) {
        $doc = $null
        try {
            $doc = $word.Documents.Open($f.FullName, $false, $true, $false)
            $pages = [int]$doc.ComputeStatistics(2)
            $paras = [int]$doc.Paragraphs.Count
            $text = [string]$doc.Content.Text
            Add-Result $f.FullName "docx" $pages $paras $text.Length $true ""
        } catch {
            Add-Result $f.FullName "docx" 0 0 0 $false $_.Exception.Message
        } finally {
            if ($doc) { try { $doc.Close($false) } catch {} }
        }
    }
    try { $word.Quit() } catch {}
    [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null
} else {
    foreach ($f in $wordFiles) { Add-Result $f.FullName "docx" 0 0 0 $false "Word COM 不可用" }
}

$ppt = $null
try {
    $ppt = New-Object -ComObject PowerPoint.Application
} catch {
    Write-Host "PPT_UNAVAILABLE: $($_.Exception.Message)"
}

$pptFiles = @(Get-ChildItem -Path $outDir -Recurse -Filter *.pptx | Sort-Object FullName)
if ($ppt) {
    foreach ($f in $pptFiles) {
        $pres = $null
        try {
            # Open(FileName, ReadOnly=-1, Untitled=0, WithWindow=0)
            $pres = $ppt.Presentations.Open($f.FullName, -1, 0, 0)
            $slides = [int]$pres.Slides.Count
            $chars = 0
            foreach ($s in $pres.Slides) {
                foreach ($sh in $s.Shapes) {
                    try { if ($sh.HasTextFrame -eq -1 -and $sh.TextFrame.HasText -eq -1) { $chars += ([string]$sh.TextFrame.TextRange.Text).Length } } catch {}
                }
            }
            Add-Result $f.FullName "pptx" $slides $slides $chars $true ""
        } catch {
            Add-Result $f.FullName "pptx" 0 0 0 $false $_.Exception.Message
        } finally {
            if ($pres) { try { $pres.Close() } catch {} }
        }
    }
    try { $ppt.Quit() } catch {}
    [System.Runtime.InteropServices.Marshal]::ReleaseComObject($ppt) | Out-Null
} else {
    foreach ($f in $pptFiles) { Add-Result $f.FullName "pptx" 0 0 0 $false "PowerPoint COM 不可用" }
}

$jsonPath = Join-Path $testsDir "validate-report.json"
$report | ConvertTo-Json -Depth 4 | Set-Content -Path $jsonPath -Encoding UTF8
$bad = @($report | Where-Object { -not $_.ok })
Write-Host "VALIDATED docx=$($wordFiles.Count) pptx=$($pptFiles.Count) failed=$($bad.Count)"
$report | Format-Table -AutoSize file, kind, pages, items, chars, ok, note
Write-Host "REPORT $jsonPath"
