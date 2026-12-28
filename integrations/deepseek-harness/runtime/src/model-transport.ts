import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { Readable } from 'node:stream'

const blockedV4 = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blockedV4.addSubnet(address, prefix, 'ipv4')

const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const blockedV6 = new BlockList()
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const)
  blockedV6.addSubnet(address, prefix, 'ipv6')

export function publicAddress(address: string) {
  const family = isIP(address)
  return family === 4 ? !blockedV4.check(address, 'ipv4')
    : family === 6 && globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6')
}

function transportError(code: 'MODEL_ENDPOINT_UNSAFE' | 'MODEL_REDIRECT_BLOCKED' | 'TRANSPORT' | 'PROVIDER_PROTOCOL_ERROR') {
  return Object.assign(new Error(code), { code })
}

function parseEndpoint(value: string) {
  if (value !== value.trim() || value.length > 2048 || !/^https:\/\/[^/]/i.test(value) || /[\\?#\s\p{Cc}]/u.test(value)
      || /^https:\/\/[^/]*@/i.test(value)) throw transportError('MODEL_ENDPOINT_UNSAFE')
  let url: URL
  try { url = new URL(value) } catch { throw transportError('MODEL_ENDPOINT_UNSAFE') }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/u, '')
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || (isIP(host) ? !publicAddress(host) : !host.includes('.') || /\.(?:localhost|local|internal|home\.arpa)$/iu.test(host)))
    throw transportError('MODEL_ENDPOINT_UNSAFE')
  return { url, host }
}

export function validateCustomModelBaseUrl(value: string): string {
  return parseEndpoint(value).url.href.replace(/\/+$/u, '').replace(/(?:\/chat\/completions)+$/u, '')
}

export function customModelCompletionsUrl(baseUrl: string): string {
  return `${validateCustomModelBaseUrl(baseUrl)}/chat/completions`
}

type Network = { resolve?: (host: string) => Promise<LookupAddress[]>; request?: typeof httpsRequest }

async function resolveWithSignal(resolve: () => Promise<LookupAddress[]>, signal: AbortSignal) {
  signal.throwIfAborted()
  let abort: () => void = () => {}
  try {
    return await Promise.race([resolve(), new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })])
  } finally { signal.removeEventListener('abort', abort) }
}

// The injected resolver and requester are for isolated tests. Production does
// one lookup and pins the TLS connection to the validated address list result.
export function createCustomModelFetch({ resolve = host => lookup(host, { all: true, order: 'verbatim' }), request = httpsRequest }: Network = {}) {
  return async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const { url, host } = parseEndpoint(String(input))
    const method = init.method ?? 'GET', body = init.body
    const headers = new Headers(init.headers)
    if ((method !== 'GET' && method !== 'POST') || (body != null && (method !== 'POST' || typeof body !== 'string')))
      throw transportError('TRANSPORT')
    headers.set('accept-encoding', 'identity')
    headers.delete('host')
    headers.delete('transfer-encoding')
    headers.delete('content-length')
    if (body != null) headers.set('content-length', String(Buffer.byteLength(body)))
    const signal = init.signal ?? AbortSignal.timeout(120_000)
    const literal = isIP(host)
    const addresses = literal ? [{ address: host, family: literal }] : await resolveWithSignal(() => resolve(host), signal)
    signal.throwIfAborted()
    if (!addresses.length || addresses.some(({ address, family }) => isIP(address) !== family || !publicAddress(address)))
      throw transportError('MODEL_ENDPOINT_UNSAFE')
    const pinned = addresses.find(address => address.family === 4) ?? addresses[0]!
    return new Promise((resolve, reject) => {
      const req = request(url, {
        method, headers: Object.fromEntries(headers), agent: false, rejectUnauthorized: true, signal,
        ...(literal ? {} : { servername: host }),
        lookup: (_host, options, callback) => {
          if (options.all) (callback as unknown as (error: null, addresses: LookupAddress[]) => void)(null, [pinned])
          else callback(null, pinned.address, pinned.family)
        },
      }, incoming => {
        const status = incoming.statusCode ?? 0
        const encoding = incoming.headers['content-encoding']
        if (status >= 300 && status < 400 || status < 200 || status > 599 || encoding && encoding !== 'identity') {
          incoming.destroy()
          reject(transportError(status >= 300 && status < 400 ? 'MODEL_REDIRECT_BLOCKED' : 'PROVIDER_PROTOCOL_ERROR'))
          return
        }
        try {
          const responseHeaders = new Headers()
          for (const name of ['content-type', 'retry-after']) {
            const value = incoming.headers[name]
            if (typeof value === 'string') responseHeaders.set(name, value)
          }
          const responseBody = status === 204 || status === 205 ? null : Readable.toWeb(incoming, {
            strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
          }) as ReadableStream<Uint8Array>
          if (!responseBody) incoming.resume()
          resolve(new Response(responseBody, { status, headers: responseHeaders }))
        } catch {
          incoming.destroy()
          reject(transportError('PROVIDER_PROTOCOL_ERROR'))
        }
      })
      req.once('error', () => reject(signal.aborted ? signal.reason : transportError('TRANSPORT')))
      req.end(body ?? undefined)
    })
  }
}

export const secureCustomModelFetch = createCustomModelFetch()
