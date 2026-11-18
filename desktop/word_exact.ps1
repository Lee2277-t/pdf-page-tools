param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$WorkDir,
  [int]$StartPage = 1,
  [int]$EndPage = 0,
  [int]$MaxPages = 0
)
# Exact page split via local Word COM.
#
# Word on some machines (WPS virtual PDF printer installed, Office add-ins) hangs
# forever on SaveAs/ExportAsFixedFormat of any document opened from disk, while a
# freshly created document saves fine. So we never ask Word to save anything:
# Word only *reads* each page's package (Range.WordOpenXML), we lift the
# word/document.xml part out of it and swap it into a copy of the original docx.
# The copy keeps styles, theme, numbering, images and relationships intact.
#
# Range.WordOpenXML drops some section layout properties (notably w:docGrid, which
# controls line grid spacing), so the page's sectPr is replaced with a clone of the
# matching section sectPr from the source document. Without that, pages that are
# exactly full reflow onto a second page.
#
# Always starts its own hidden Word instance: never attaches to a window the user
# already has open (attaching can sit on a modal dialog, and quitting it would
# close the user's documents).
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$result = @{ ok = $false; error = ''; pages = 0; files = @() }
$word = $null
$doc = $null
$log = Join-Path $WorkDir 'steps.log'
$nsW = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

function Step([string]$s) {
  try { Add-Content -LiteralPath $log -Value (("{0:HH:mm:ss.fff} " -f (Get-Date)) + $s) -Encoding UTF8 } catch {}
}

function Read-SourceDocumentXml([string]$path) {
  $zip = [System.IO.Compression.ZipFile]::OpenRead($path)
  try {
    $entry = $zip.GetEntry('word/document.xml')
    if ($entry -eq $null) { throw '这个文件里没有 Word 正文（可能不是 .docx）' }
    $reader = New-Object System.IO.StreamReader($entry.Open(), [System.Text.Encoding]::UTF8)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
  } finally { $zip.Dispose() }
}

function Get-DocXmlFromPackage([string]$opc) {
  $x = New-Object System.Xml.XmlDocument
  $x.PreserveWhitespace = $true
  $x.LoadXml($opc)
  $ns = New-Object System.Xml.XmlNamespaceManager($x.NameTable)
  $ns.AddNamespace('pkg', 'http://schemas.microsoft.com/office/2006/xmlPackage')
  $part = $x.SelectSingleNode("/pkg:package/pkg:part[@pkg:name='/word/document.xml']", $ns)
  if ($part -eq $null) { throw 'WordOpenXML 里找不到 document.xml' }
  $data = $part.SelectSingleNode('pkg:xmlData', $ns)
  if ($data -eq $null -or $data.FirstChild -eq $null) { throw 'WordOpenXML 的 document.xml 是空的' }
  return $data.FirstChild.OuterXml
}

$pPrOrder = @('pStyle', 'keepNext', 'keepLines', 'pageBreakBefore', 'framePr', 'widowControl',
  'numPr', 'suppressLineNumbers', 'pBdr', 'shd', 'tabs', 'suppressAutoHyphens', 'kinsoku',
  'wordWrap', 'overflowPunct', 'topLinePunct', 'autoSpaceDE', 'autoSpaceDN', 'bidi',
  'adjustRightInd', 'snapToGrid', 'spacing', 'ind', 'contextualSpacing', 'mirrorIndents',
  'suppressOverlap', 'jc', 'textDirection', 'textAlignment', 'textboxTightWrap', 'outlineLvl',
  'divId', 'cnfStyle', 'rPr', 'sectPr', 'pPrChange')

function Insert-InOrder($parent, $child, $order) {
  $idx = [Array]::IndexOf($order, $child.LocalName)
  foreach ($node in $parent.ChildNodes) {
    $ni = [Array]::IndexOf($order, $node.LocalName)
    if ($ni -gt $idx) { [void]$parent.InsertBefore($child, $node); return }
  }
  [void]$parent.AppendChild($child)
}

function Clear-FirstParagraphSpaceBefore($doc, $body) {
  # Word drops space-before on a paragraph that starts a page. Isolated pages get
  # the fragment as a fresh document, so the same "before" would be applied and
  # push the last line onto a second page.
  $first = $null
  foreach ($ch in $body.ChildNodes) { if ($ch.LocalName -eq 'p') { $first = $ch; break } }
  if ($first -eq $null) { return }
  $pPr = $null
  foreach ($ch in $first.ChildNodes) { if ($ch.LocalName -eq 'pPr') { $pPr = $ch; break } }
  if ($pPr -eq $null) {
    $pPr = $doc.CreateElement('w', 'pPr', $nsW)
    [void]$first.PrependChild($pPr)
  }
  $sp = $null
  foreach ($ch in $pPr.ChildNodes) { if ($ch.LocalName -eq 'spacing') { $sp = $ch; break } }
  if ($sp -eq $null) {
    $sp = $doc.CreateElement('w', 'spacing', $nsW)
    Insert-InOrder $pPr $sp $pPrOrder
  }
  [void]$sp.SetAttribute('before', $nsW, '0')
  [void]$sp.SetAttribute('beforeLines', $nsW, '0')
}

function Format-PageXml([string]$docXml, $srcSect) {
  $fd = New-Object System.Xml.XmlDocument
  $fd.PreserveWhitespace = $true
  $fd.LoadXml($docXml)
  $ns = New-Object System.Xml.XmlNamespaceManager($fd.NameTable)
  $ns.AddNamespace('w', $nsW)
  $body = $fd.SelectSingleNode('//w:body', $ns)
  if ($body -eq $null) { return $docXml }
  if ($srcSect -ne $null) {
    $fragSect = $null
    foreach ($ch in $body.ChildNodes) {
      if ($ch.LocalName -eq 'sectPr') { $fragSect = $ch }
    }
    $imported = $fd.ImportNode($srcSect, $true)
    if ($fragSect -ne $null) { [void]$body.ReplaceChild($imported, $fragSect) }
    else { [void]$body.AppendChild($imported) }
  }
  Clear-FirstParagraphSpaceBefore $fd $body
  return $fd.DocumentElement.OuterXml
}

function Write-PageDocx([string]$srcDocx, [string]$outDocx, [string]$docXml) {
  Copy-Item -LiteralPath $srcDocx -Destination $outDocx -Force
  $zip = [System.IO.Compression.ZipFile]::Open($outDocx, 'Update')
  try {
    $old = $zip.GetEntry('word/document.xml')
    if ($old -ne $null) { $old.Delete() }
    $entry = $zip.CreateEntry('word/document.xml')
    $stream = $entry.Open()
    try {
      $writer = New-Object System.IO.StreamWriter($stream, (New-Object System.Text.UTF8Encoding($false)))
      $writer.Write('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>')
      $writer.Write($docXml)
      $writer.Flush()
    } finally { $stream.Dispose() }
  } finally { $zip.Dispose() }
}

try {
  $srcDoc = New-Object System.Xml.XmlDocument
  $srcDoc.PreserveWhitespace = $true
  try { $srcXmlText = Read-SourceDocumentXml $InputPath }
  catch { throw '这个文件不是 .docx（可能是老的 .doc），请先在 Word 里另存为 .docx 再试' }
  $srcDoc.LoadXml($srcXmlText)
  $srcNs = New-Object System.Xml.XmlNamespaceManager($srcDoc.NameTable)
  $srcNs.AddNamespace('w', $nsW)
  $srcSects = @($srcDoc.SelectNodes('//w:sectPr', $srcNs))
  Step ("source-sections=" + $srcSects.Count)

  $word = New-Object -ComObject Word.Application
  $word.Visible = $false
  $word.DisplayAlerts = 0
  $word.ScreenUpdating = $false
  try { $word.AutomationSecurity = 3 } catch {}   # msoAutomationSecurityForceDisable
  Step 'app-started'

  $doc = $word.Documents.Open($InputPath, $false, $true, $false, '', '', $false, '', '', 0)
  Step 'original-opened'
  $doc.Repaginate()
  $pages = [int]$doc.ComputeStatistics(2)   # wdStatisticPages
  $result.pages = $pages
  Step ("pages=" + $pages)
  if ($pages -lt 1) { throw '这一份 Word 里没有可拆的页面' }

  # Section order in the XML matches Word's Sections order (last one is body-level).
  $sectSpans = New-Object System.Collections.ArrayList
  $sectCount = [int]$doc.Sections.Count
  for ($i = 1; $i -le $sectCount; $i++) {
    $sr = $doc.Sections.Item($i).Range
    [void]$sectSpans.Add(@([int]$sr.Start, [int]$sr.End))
  }

  $from = [Math]::Max(1, $StartPage)
  $to = $pages
  if ($EndPage -gt 0) { $to = [Math]::Min($EndPage, $pages) }
  if ($MaxPages -gt 0 -and ($to - $from + 1) -gt $MaxPages) { $to = $from + $MaxPages - 1 }

  $contentEnd = [int]$doc.Content.End
  $files = New-Object System.Collections.ArrayList
  for ($p = $from; $p -le $to; $p++) {
    $startPos = [int]$doc.GoTo(1, 1, $p).Start
    if ($p -lt $pages) {
      $endPos = [int]$doc.GoTo(1, 1, $p + 1).Start - 1
    } else {
      $endPos = $contentEnd
    }
    Step ("range-" + $p + " " + $startPos + "-" + $endPos)
    if ($endPos -lt $startPos) { continue }

    $srcSect = $null
    for ($k = 0; $k -lt $sectSpans.Count; $k++) {
      if ($startPos -ge $sectSpans[$k][0] -and $startPos -le $sectSpans[$k][1]) {
        if ($k -lt $srcSects.Count) { $srcSect = $srcSects[$k] }
        break
      }
    }

    $range = $doc.Range($startPos, $endPos)
    $docXml = Get-DocXmlFromPackage($range.WordOpenXML)
    $docXml = Format-PageXml $docXml $srcSect
    Step ("xml-" + $p + " " + $docXml.Length)

    $out = Join-Path $WorkDir ("p{0:D4}.docx" -f $p)
    Write-PageDocx $InputPath $out $docXml
    [void]$files.Add($out)
    Step ("saved-" + $p)
  }
  $result.files = @($files)
  $result.ok = $true
  Step 'done'
} catch {
  $result.ok = $false
  $result.error = $_.Exception.Message
  Step ("error: " + $_.Exception.Message)
} finally {
  if ($doc -ne $null) { try { $doc.Close(0) } catch {} }
  if ($word -ne $null) {
    # Quit 必须不带参数：PowerShell 5.1 会把 Quit(0) 绑到错误的重载并抛「应为 [ref]」，
    # 之前它被 catch 吞掉，于是每次拆 Word 都留下一个隐藏的 /Automation 实例。
    try { $word.Quit() } catch { Step ('quit failed: ' + $_.Exception.Message) }
  }
  # 循环里产生的 Range（$range / $sr）也各自握着文档的 COM 引用，
  # 不逐个释放并强制回收，Quit 之后那个 /Automation 实例会一直挂在后台。
  foreach ($n in 'range', 'sr', 'doc', 'word') {
    $v = Get-Variable -Name $n -ErrorAction SilentlyContinue
    if ($v -ne $null -and $v.Value -ne $null) {
      try { [Runtime.InteropServices.Marshal]::ReleaseComObject($v.Value) | Out-Null } catch {}
    }
    Remove-Variable -Name $n -ErrorAction SilentlyContinue
  }
  for ($i = 0; $i -lt 2; $i++) {
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
  }
}

$result | ConvertTo-Json -Compress -Depth 4
