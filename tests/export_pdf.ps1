
$ErrorActionPreference = 'Stop'
$fix = Join-Path $PSScriptRoot '..\fixtures'
$w = New-Object -ComObject Word.Application
$w.Visible = $false; $w.DisplayAlerts = 0
try {
  $doc = $w.Documents.Open((Join-Path $fix '长报告.docx'))
  $doc.ExportAsFixedFormat((Join-Path $fix '审计证据汇编_真实.pdf'), 17)
  Write-Output ('EXPORTED pages=' + $doc.ComputeStatistics(2))
  $doc.Close($false)
} finally { $w.Quit() }
