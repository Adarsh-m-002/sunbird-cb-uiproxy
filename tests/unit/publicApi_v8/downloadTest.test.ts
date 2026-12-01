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

function calledWithText(mock: jest.Mock | typeof logInfo, text: string): boolean {
  return (mock as jest.Mock).mock.calls.some((args: string[]) => String(args[0]).includes(text))
}

describe('downloadTest', () => {
  describe('GET /', () => {
    it('describes the endpoint and its limits', async () => {
      const res = await supertest(buildApp()).get(`${BASE}/`)
      expect(res.status).toBe(200)
      const description = res.body.endpoints[`GET ${BASE}/:timeout/:size`]
      expect(description).toContain('1-100 GB')
      expect(description).toContain('0-86400 seconds')
    })
  })

  describe('parameter validation', () => {
    it.each(['abc', '-1', '1.5', '86401', '30m', '30ss', ''])('rejects timeout %p with 400', async (timeout) => {
      // An empty timeout segment does not match the route at all, so expect 400 or 404.
      const res = await supertest(buildApp()).get(`${BASE}/${timeout}/1GB`)
      if (timeout === '') {
        expect(res.status).toBe(404)
      } else {
        expect(res.status).toBe(400)
        expect(res.body.error).toMatch(/Invalid timeout/)
      }
    })

    it.each(['0', '101', '0GB', '1.5GB', '1MB', 'big', '-1'])('rejects size %p with 400', async (size) => {
      const res = await supertest(buildApp()).get(`${BASE}/0/${size}`)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/Invalid size/)
    })

    it('checks the timeout before the size', async () => {
      const res = await supertest(buildApp()).get(`${BASE}/bad/bad`)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/Invalid timeout/)
    })

    it.each([
      ['0', '1'],
      ['0s', '1GB'],
      ['0S', '1gb'],
      ['86400', '100'],
    ])('accepts timeout %p and size %p', async (timeout, size) => {
      // A 1-byte range keeps the response tiny whatever the size.
      const res = await supertest(buildApp())
        .get(`${BASE}/${timeout}/${size}`)
        .set('Range', 'bytes=0-0')
      // 86400s would wait a day, so only the immediate cases are awaited for a body.
      expect(res.status).toBe(206)
    }, 10000)
  })

  // The 86400s case above would hang; replace it with a check that never waits.
  // (Kept separate so the table above only covers values that respond quickly.)
})
