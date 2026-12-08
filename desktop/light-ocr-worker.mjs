// light-ocr worker for PDFPageTools desktop.
// Runs inside the vendored plain Node.exe (NOT Electron: light-ocr's native
// ONNX Runtime addon crashes the Electron process), reads newline-delimited
// JSON requests on stdin and writes one JSON response per line on stdout.
//
//   <- {"type":"ready","version":"0.5.9"}
//   -> {"id":1,"op":"image","path":"C:/temp/page.png"}
//   <- {"id":1,"ok":true,"result":{"text":"...","lineCount":26,"elapsedMs":700}}

import { readFile } from 'node:fs/promises'
import readline from 'node:readline'
import { createEngine, getVersion } from '@arcships/light-ocr'

let engine = null
let version = null

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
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
        const started = Date.now()
        const bytes = await readFile(request.path)
        const result = await engine.recognizeEncoded(bytes)
        const lines = Array.isArray(result?.lines)
          ? result.lines.map((item) => item.text ?? '').filter((text) => text.trim() !== '')
          : []
        return { text: lines.join('\n'), lineCount: lines.length, elapsedMs: Date.now() - started, version }
      })
      .then((value) => send({ id: request.id, ok: true, result: value }))
      .catch((error) => send({ id: request.id, ok: false, error: errorMessage(error) }))
  })
  input.on('close', () => process.exit(0))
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
