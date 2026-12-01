import express from 'express'
import { pipeline, Readable } from 'stream'
import { logInfo, logWarn } from '../utils/logger'

// Test API for large-download / gateway timeout issues.
// Waits `timeout` seconds, then streams `size` GB of generated text. Nothing is
// written to disk and memory stays at ~CHUNK_SIZE whatever the size.
// Usage: GET /public/v8/downloadTest/:timeout/:size  e.g. /public/v8/downloadTest/30s/7GB
export const downloadTest = express.Router()

const GB = 1024 ** 3
const MIN_GB = 1
const MAX_GB = 100
const MIN_TIMEOUT_S = 0
const MAX_TIMEOUT_S = 24 * 60 * 60 // 1 day

/** Parses "7", "7GB" or "7gb" into a whole number of GB in range, or returns null. */
function parseSizeGB(param: string): number | null {
  const match = /^(\d+)(gb)?$/i.exec(param)
  if (!match) {
    return null
  }
  const gb = Number(match[1])
  return gb >= MIN_GB && gb <= MAX_GB ? gb : null
}

/** Parses "300" or "300s" into a whole number of seconds in range, or returns null. */
function parseTimeoutSeconds(param: string): number | null {
  const match = /^(\d+)(s)?$/i.exec(param)
  if (!match) {
    return null
  }
  const s = Number(match[1])
  return s >= MIN_TIMEOUT_S && s <= MAX_TIMEOUT_S ? s : null
}

const LINE = 'This is a sample line of text used to fill a large test file.\n'
// ~16 MB of whole lines, plus one extra line so a chunk can start at any offset within a line.
const CHUNK_SIZE = Math.floor((16 * 1024 * 1024) / LINE.length) * LINE.length
let pattern: Buffer | null = null
function getPattern(): Buffer {
  // Built lazily so the ~16 MB buffer is only allocated if this API is used.
  if (!pattern) {
    pattern = Buffer.from(LINE.repeat(CHUNK_SIZE / LINE.length + 1))
  }
  return pattern
}

/**
 * A stream of the repeated sample text covering bytes [start, end] of a virtual file.
 * Because the content is a repeated line, any byte offset can be produced directly,
 * which makes Range requests cheap.
 */
function createContentStream(start: number, end: number): Readable {
  const buf = getPattern()
  let pos = start
  return new Readable({
    highWaterMark: CHUNK_SIZE,
    read() {
      if (pos > end) {
        this.push(null)
        return
      }
      const offset = pos % LINE.length
      const n = Math.min(CHUNK_SIZE, end - pos + 1)
      pos += n
      this.push(buf.subarray(offset, offset + n))
    },
  })
}

interface IByteRange {
  start: number
  end: number
}

/** Parses a single "bytes=a-b" Range header. Returns the range, 'invalid', or null for none. */
function parseRange(header: string | undefined, size: number): IByteRange | 'invalid' | null {
  if (!header) {
    return null
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (match[1] === '' && match[2] === '')) {
    return 'invalid'
  }
  let start: number
  let end: number
  if (match[1] === '') {
    // Suffix range: last N bytes.
    start = Math.max(0, size - Number(match[2]))
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  return start <= end && start < size ? { start, end } : 'invalid'
}

downloadTest.get('/', (_req, res) => {
  res.json({
    endpoints: {
      'GET /public/v8/downloadTest/:timeout/:size':
        `Stream ${MIN_GB}-${MAX_GB} GB of generated data (e.g. 7 or 7GB). ` +
        `timeout = ${MIN_TIMEOUT_S}-${MAX_TIMEOUT_S} seconds (e.g. 30 or 30s) to wait before streaming starts.`,
    },
  })
})

downloadTest.get('/:timeout/:size', (req, res) => {
  const timeoutS = parseTimeoutSeconds(req.params.timeout)
  if (timeoutS === null) {
    res.status(400).json({
      error: `Invalid timeout. Use a whole number of seconds from ${MIN_TIMEOUT_S} to ${MAX_TIMEOUT_S}, e.g. 30 or 30s.`,
    })
    return
  }
  const gb = parseSizeGB(req.params.size)
  if (gb === null) {
    res.status(400).json({
      error: `Invalid size. Use a whole number of GB from ${MIN_GB} to ${MAX_GB}, e.g. 7 or 7GB.`,
    })
    return
  }

  const size = gb * GB
  const label = `${gb}GB`
  const range = parseRange(req.headers.range, size)
  if (range === 'invalid') {
    res.set('Content-Range', `bytes */${size}`)
    res.status(416).end()
    return
  }
  const { start, end } = range || { start: 0, end: size - 1 }

  res.status(range ? 206 : 200).set({
    'Accept-Ranges': 'bytes',
    'Content-Disposition': `attachment; filename="bigfile-${label}.txt"`,
    'Content-Length': String(end - start + 1),
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Stream-Delay': String(timeoutS),
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
  })

  // Wait `timeout` seconds before sending anything (no headers, no body),
  // then stream the whole body until the requested size has been sent.
  const delay = setTimeout(() => {
    const started = Date.now()
    logInfo(`downloadTest: waited ${timeoutS}s, streaming ${label} (bytes ${start}-${end})`)
    pipeline(createContentStream(start, end), res, (err) => {
      const secs = ((Date.now() - started) / 1000).toFixed(1)
      if (err) {
        logWarn(`downloadTest: stream of ${label} stopped after ${secs}s: ${err.message}`)
      } else {
        logInfo(`downloadTest: streamed ${label} in ${secs}s`)
      }
    })
  }, timeoutS * 1000)

  // Client/gateway gave up while we were waiting: don't start streaming.
  res.on('close', () => {
    if (!res.headersSent) {
      clearTimeout(delay)
      logInfo(`downloadTest: client disconnected during the ${timeoutS}s wait for ${label}`)
    }
  })
})
