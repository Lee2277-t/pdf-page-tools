// light-ocr worker for PDFPageTools desktop.
// Runs inside the vendored plain Node.exe (NOT Electron: light-ocr's native
// ONNX Runtime addon crashes the Electron process), reads newline-delimited
// JSON requests on stdin and writes newline-delimited progress and results on stdout.
//
//   <- {"type":"ready","version":"0.5.9"}
//   -> {"id":1,"op":"image","path":"C:/temp/page.png"}
//   <- {"id":1,"ok":true,"result":{"text":"...","lineCount":26,"elapsedMs":700}}

import { readFile } from 'node:fs/promises'
import readline from 'node:readline'
import { createEngine, getVersion, hasPdfSupport, recognizeDocument } from '@arcships/light-ocr'

let engine = null
let version = null

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function lineData({ text, box, confidence }) {
  return { text: text ?? '', box, confidence }
}

async function recognizePdf(request) {
  if (!hasPdfSupport()) throw new Error('当前 light-ocr 运行时不支持 PDF，请重新准备含 PDF 支持的 OCR 运行时')
  const pages = []
  const options = { dpi: request.dpi || 200, pageRange: request.pageRange, engine }
  for await (const page of recognizeDocument(request.path, options)) {
    const { index, width, height } = page
    const { rotation, mediaBox, cropBox, dpi, scale } = page.source.appliedTransforms.pdf
    pages.push({ index, width, height, rotation, mediaBox, cropBox, dpi, scale, lines: page.lines.map(lineData) })
    send({ id: request.id, progress: { page: index + 1, index } })
  }
  return { pages, version }
}

async function main() {
  engine = await createEngine()
  version = getVersion()
  send({ type: 'ready', version })

  const input = readline.createInterface({ input: process.stdin, terminal: false })
  let chain = Promise.resolve()
  input.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed === '') return
    let request
    try {
      request = JSON.parse(trimmed)
    } catch (error) {
      send({ type: 'fatal', error: `bad request: ${errorMessage(error)}` })
      return
    }
    chain = chain
      .then(async () => {
        if (request.op === 'pdf') return recognizePdf(request)
        if (request.op !== 'image') throw new Error('未知的 OCR 请求，请检查操作类型')
        const started = Date.now()
        const bytes = await readFile(request.path)
        const result = await engine.recognizeEncoded(bytes)
        const lines = Array.isArray(result?.lines)
          ? result.lines.map(lineData).filter((line) => line.text.trim() !== '')
          : []
        return { text: lines.map((line) => line.text).join('\n'), lines,
          lineCount: lines.length, elapsedMs: Date.now() - started, version }
      })
      .then((value) => send({ id: request.id, ok: true, result: value }))
      .catch((error) => send({ id: request.id, ok: false, error: request.op === 'pdf'
        ? `无法识别 PDF，请检查文件、页码范围和 DPI：${errorMessage(error)}`
        : errorMessage(error) }))
  })
  input.on('close', () => chain.then(() => engine.close()))
}

process.on('uncaughtException', (error) => {
  send({ type: 'fatal', error: errorMessage(error) })
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  send({ type: 'fatal', error: errorMessage(error) })
  process.exit(1)
})

main().catch((error) => {
  send({ type: 'fatal', error: errorMessage(error) })
  process.exit(1)
})
