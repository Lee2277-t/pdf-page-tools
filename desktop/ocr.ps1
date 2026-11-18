# 扫描件 OCR：调用 Windows 自带的 OCR 引擎（离线，不用装任何东西）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File ocr.ps1 -ImagePath page.png
# 输出：最后一行 JSON {"ok":true,"text":"...","lang":"zh-Hans-CN"}
# 注意：本文件必须保存为 UTF-8 带 BOM，否则 PowerShell 5.1 会把中文读成乱码。

param(
  [Parameter(Mandatory = $true)][string]$ImagePath,
  [int]$TimeoutSeconds = 60
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

function Fail($msg) {
  Write-Output (ConvertTo-Json @{ ok = $false; error = [string]$msg } -Compress)
  exit 1
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  if (-not $asTaskGeneric) { Fail '这台电脑的 .NET 不支持异步 WinRT 调用' }

  function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    if (-not $netTask.Wait($TimeoutSeconds * 1000)) { throw '识别超时' }
    $netTask.Result
  }

  [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation.UniversalApiContract, ContentType = WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null

  if (-not (Test-Path -LiteralPath $ImagePath)) { Fail ('找不到要识别的图片：' + $ImagePath) }

  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if (-not $engine) {
    foreach ($l in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($l)
      if ($engine) { break }
    }
  }
  if (-not $engine) { Fail '这台电脑没有安装可用的 OCR 语言包（设置 → 时间和语言 → 语言）' }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

  $lines = @($result.Lines | ForEach-Object { $_.Text })
  $text = ($lines -join "`n")
  $lang = ''
  try { $lang = $engine.RecognizerLanguage.LanguageTag } catch { }
  Write-Output (ConvertTo-Json @{ ok = $true; text = $text; lang = $lang; lines = $lines.Count } -Compress)
  exit 0
}
catch {
  Fail $_.Exception.Message
}
