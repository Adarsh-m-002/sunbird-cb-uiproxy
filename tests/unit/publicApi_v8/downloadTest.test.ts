jest.mock('../../../src/utils/logger', () => ({
  logError: jest.fn(),
  logInfo: jest.fn(),
  logWarn: jest.fn(),
}))

import express from 'express'
import http from 'http'
import { AddressInfo } from 'net'
import supertest from 'supertest'
import { downloadTest } from '../../../src/publicApi_v8/downloadTest'
import { logInfo, logWarn } from '../../../src/utils/logger'

const BASE = '/public/v8/downloadTest'
const GB = 1024 ** 3
const LINE = 'This is a sample line of text used to fill a large test file.\n'
const CHUNK_SIZE = Math.floor((16 * 1024 * 1024) / LINE.length) * LINE.length

function buildApp() {
  const app = express()
  app.use(BASE, downloadTest)
  return app
}

/** The bytes [start, end] of the virtual file, built independently of the implementation. */
function expectedContent(start: number, end: number): string {
  const offset = start % LINE.length
  const length = end - start + 1
  return LINE.repeat(Math.ceil((offset + length) / LINE.length)).slice(offset, offset + length)
}

async function waitFor(check: () => boolean, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > until) {
      throw new Error('waitFor timed out')
    }
    await new Promise((r) => setTimeout(r, 20))
  }
}

function logged(mock: unknown, text: string): boolean {
  return (mock as jest.Mock).mock.calls.some((args: string[]) => String(args[0]).includes(text))
}

// One server for the supertest calls, instead of supertest starting one per request.
let server: http.Server
beforeAll(() => { server = buildApp().listen(0) })
afterAll((done) => { server.close(done) })
const request = () => supertest(server)

/** Starts the app on a random port, for tests that need to control the raw socket. */
async function listen(): Promise<{ port: number, close: () => Promise<void> }> {
  const rawServer = buildApp().listen(0)
  await new Promise((r) => rawServer.once('listening', r))
  const { port } = rawServer.address() as AddressInfo
  return { close: () => new Promise((r) => rawServer.close(() => r(undefined))), port }
}

describe('downloadTest', () => {
  describe('GET /', () => {
    it('describes the endpoint and its limits', async () => {
      const res = await request().get(`${BASE}/`)
      expect(res.status).toBe(200)
      const description = res.body.endpoints[`GET ${BASE}/:timeout/:size`]
      expect(description).toContain('1-100 GB')
      expect(description).toContain('0-86400 seconds')
    })
  })

  describe('parameter validation', () => {
    it.each(['abc', '-1', '1.5', '86401', '30m', '30ss'])('rejects timeout %p with 400', async (timeout) => {
      const res = await request().get(`${BASE}/${timeout}/1GB`)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/Invalid timeout/)
    })

    it.each(['0', '101', '0GB', '1.5GB', '1MB', 'big', '-1'])('rejects size %p with 400', async (size) => {
      const res = await request().get(`${BASE}/0/${size}`)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/Invalid size/)
    })

    it('checks the timeout before the size', async () => {
      const res = await request().get(`${BASE}/bad/bad`)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/Invalid timeout/)
    })

    it.each([
      ['0', '1', 1],
      ['0s', '1GB', 1],
      ['0S', '1gb', 1],
      ['0', '100', 100],
      ['0', '100GB', 100],
    ])('accepts timeout %p and size %p', async (timeout, size, gb) => {
      // A 1-byte range keeps the response tiny whatever the size.
      const res = await request()
        .get(`${BASE}/${timeout}/${size}`)
        .set('Range', 'bytes=0-0')
      expect(res.status).toBe(206)
      expect(res.headers['content-range']).toBe(`bytes 0-0/${gb * GB}`)
      expect(res.headers['content-disposition']).toBe(`attachment; filename="bigfile-${gb}GB.txt"`)
    })
  })

  describe('Range handling', () => {
    const size = GB

    it('returns 206 with the requested bytes and headers', async () => {
      const res = await request().get(`${BASE}/0/1GB`).set('Range', 'bytes=0-99')
      expect(res.status).toBe(206)
      expect(res.headers['content-range']).toBe(`bytes 0-99/${size}`)
      expect(res.headers['content-length']).toBe('100')
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
      expect(res.headers['accept-ranges']).toBe('bytes')
      expect(res.headers['x-stream-delay']).toBe('0')
      expect(res.text).toBe(expectedContent(0, 99))
    })

    it('starts mid-line for an offset that is not on a line boundary', async () => {
      const res = await request().get(`${BASE}/0/1GB`).set('Range', 'bytes=1000-1199')
      expect(res.status).toBe(206)
      expect(res.text).toBe(expectedContent(1000, 1199))
    })

    it('returns the last N bytes for a suffix range', async () => {
      const res = await request().get(`${BASE}/0/1GB`).set('Range', 'bytes=-70')
      expect(res.status).toBe(206)
      expect(res.headers['content-range']).toBe(`bytes ${size - 70}-${size - 1}/${size}`)
      expect(res.text).toBe(expectedContent(size - 70, size - 1))
    })

    it('returns the whole file for a suffix larger than the file', async () => {
      // Only the headers matter here, so drop the connection instead of reading 1 GB.
      const { port, close } = await listen()
      try {
        const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
          const req = http.get({ headers: { Range: `bytes=-${size * 2}` }, path: `${BASE}/0/1GB`, port }, (r) => {
            resolve(r)
            req.destroy()
          })
          req.on('error', reject)
        })
        expect(res.statusCode).toBe(206)
        expect(res.headers['content-range']).toBe(`bytes 0-${size - 1}/${size}`)
      } finally {
        await close()
      }
    })

    it('runs to the end of the file for an open-ended range', async () => {
      const res = await request().get(`${BASE}/0/1GB`).set('Range', `bytes=${size - 10}-`)
      expect(res.status).toBe(206)
      expect(res.headers['content-range']).toBe(`bytes ${size - 10}-${size - 1}/${size}`)
      expect(res.text).toBe(expectedContent(size - 10, size - 1))
    })

    it('clamps an end past the end of the file', async () => {
      const res = await request().get(`${BASE}/0/1GB`).set('Range', `bytes=${size - 5}-${size + 1000}`)
      expect(res.status).toBe(206)
      expect(res.headers['content-range']).toBe(`bytes ${size - 5}-${size - 1}/${size}`)
      expect(res.text).toHaveLength(5)
    })

    it('produces correct content across chunk boundaries', async () => {
      // Spans more than one CHUNK_SIZE push and starts mid-line.
      const start = 7
      const end = start + CHUNK_SIZE + 500
      const res = await request().get(`${BASE}/0/1GB`).set('Range', `bytes=${start}-${end}`)
      expect(res.status).toBe(206)
      expect(res.text.length).toBe(end - start + 1)
      expect(res.text === expectedContent(start, end)).toBe(true)
    })

    it.each([
      'bytes=-',
      'bytes=abc',
      'bytes=10-5',
      'bytes=0-1,5-6',
      'items=0-10',
      `bytes=${GB}-`,
    ])('returns 416 for invalid range %p', async (range) => {
      const res = await request().get(`${BASE}/0/1GB`).set('Range', range)
      expect(res.status).toBe(416)
      expect(res.headers['content-range']).toBe(`bytes */${size}`)
    })
  })

  describe('full download', () => {
    it('streams exactly size bytes with status 200 and no Content-Range', async () => {
      const { port, close } = await listen()
      try {
        const result = await new Promise<{ status?: number, headers: http.IncomingHttpHeaders, bytes: number }>(
          (resolve, reject) => {
            http.get({ path: `${BASE}/0/1GB`, port }, (res) => {
              let bytes = 0
              res.on('data', (c: Buffer) => { bytes += c.length })
              res.on('end', () => resolve({ bytes, headers: res.headers, status: res.statusCode }))
            }).on('error', reject)
          })
        expect(result.status).toBe(200)
        expect(result.headers['content-length']).toBe(String(GB))
        expect(result.headers['content-range']).toBeUndefined()
        expect(result.bytes).toBe(GB)
        await waitFor(() => logged(logInfo, 'streamed 1GB'))
      } finally {
        await close()
      }
    }, 30000)
  })

  describe('delay', () => {
    it('waits the given number of seconds before responding', async () => {
      const started = Date.now()
      const res = await request().get(`${BASE}/1s/1GB`).set('Range', 'bytes=0-9')
      expect(res.status).toBe(206)
      expect(res.headers['x-stream-delay']).toBe('1')
      expect(Date.now() - started).toBeGreaterThanOrEqual(950)
    })

    it('accepts the maximum timeout and cancels the wait when the client disconnects', async () => {
      const { port, close } = await listen()
      try {
        const req = http.get({ path: `${BASE}/86400/1GB`, port })
        req.on('error', () => undefined)
        req.on('response', () => { throw new Error('should not respond during the wait') })
        await new Promise((r) => setTimeout(r, 100))
        req.destroy()
        await waitFor(() => logged(logInfo, 'client disconnected during the 86400s wait for 1GB'))
        expect(logged(logInfo, 'streaming')).toBe(false)
      } finally {
        await close()
      }
    })
  })

  describe('client disconnect mid-stream', () => {
    it('logs a warning and stops streaming', async () => {
      const { port, close } = await listen()
      try {
        await new Promise<void>((resolve) => {
          const req = http.get({ path: `${BASE}/0/100GB`, port }, (res) => {
            res.once('data', () => {
              req.destroy()
              resolve()
            })
          })
          req.on('error', () => undefined)
        })
        await waitFor(() => logged(logWarn, 'stream of 100GB stopped after'))
        expect(logged(logInfo, 'streamed 100GB')).toBe(false)
      } finally {
        await close()
      }
    })
  })
})
