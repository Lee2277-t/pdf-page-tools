
$ErrorActionPreference = 'Stop'
$fix = Join-Path $PSScriptRoot '..\fixtures'
$w = New-Object -ComObject Word.Application
$w.Visible = $false
$w.DisplayAlerts = 0
$rows = @()
try {
  $doc = $w.Documents.Open((Join-Path $fix '验收资料.docx'))
  $totalPages = $doc.ComputeStatistics(2)
  $i = 0
  foreach ($para in $doc.Paragraphs) {
    $i++
    $r = $para.Range
    $page = ([int]($r.Information(3)))
    $xml = $r.XML
    $lrpb = ([regex]::Matches($xml, 'lastRenderedPageBreak')).Count
    $brp = ([regex]::Matches($xml, 'type=\"page\"')).Count
    $pbb = ([regex]::Matches($xml, 'pageBreakBefore')).Count
    $txt = $para.Range.Text
    if ($txt.Length -gt 26) { $txt = $txt.Substring(0, 26) }
    $rows += [pscustomobject]@{ i = $i; page = $page; lrpb = $lrpb; brp = $brp; pbb = $pbb; style = $para.Style.NameLocal; text = ($txt -replace "[\r\n\a]",' ') }
  }
  $result = @{ total = $totalPages; paras = $rows } | ConvertTo-Json -Depth 4 -Compress
  [System.IO.File]::WriteAllText((Join-Path $fix 'pagemap.json'), $result, (New-Object System.Text.UTF8Encoding($false)))
  Write-Output "TOTAL=$totalPages PARAS=$i"
  $doc.Close($false)
} finally {
  $w.Quit()
}
