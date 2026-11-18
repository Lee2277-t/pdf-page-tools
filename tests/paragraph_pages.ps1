param([string]$Rel = "out\docx_rendered\w06.docx")
$ErrorActionPreference = "Stop"
$path = Join-Path $PSScriptRoot $Rel
$w = New-Object -ComObject Word.Application
$w.Visible = $false
$w.DisplayAlerts = 0
try {
    $d = $w.Documents.Open($path, $false, $true, $false)
    Write-Host "FILE $Rel PAGES $($d.ComputeStatistics(2))"
    for ($i = 1; $i -le $d.Paragraphs.Count; $i++) {
        $p = $d.Paragraphs.Item($i)
        $pg = $p.Range.Information(3)
        $t = ([string]$p.Range.Text).Trim()
        $snip = $t.Substring(0, [Math]::Min(26, $t.Length))
        Write-Host ("{0}`tpage {1}`t{2}" -f $i, $pg, $snip)
    }
    $d.Close($false)
} finally {
    $w.Quit()
}
