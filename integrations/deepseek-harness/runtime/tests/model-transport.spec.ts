import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { RequestOptions, request as httpsRequest } from 'node:https'
import { describe, expect, it, vi } from 'vitest'
import { createCustomModelFetch, customModelCompletionsUrl, validateCustomModelBaseUrl } from '../src/model-transport.js'

const destination = 'https://api.example/v1/chat/completions'

describe('custom model HTTPS transport', () => {
  it.each([
    'http://api.example/v1', 'https://127.1/v1', 'https://2130706433/v1', 'https://[::ffff:127.0.0.1]/v1',
    'https://169.254.169.254/model', 'https://192.168.1.1:9443', 'https://server.local./v1',
    'https://metadata.google.internal/computeMetadata', 'https://key@api.example/v1', 'https://api.example/v1?',
    'https://api.example/v1#fragment', 'https://api.example\\@private.example/v1', 'https://api.example/v1\n',
  ])('rejects unsafe or ambiguous input %s', value => {
    expect(() => validateCustomModelBaseUrl(value)).toThrow('MODEL_ENDPOINT_UNSAFE')
  })

  it('canonicalizes a path and a complete chat URL to the same credential destination', () => {
    const base = 'https://api.example/v1'
    expect(validateCustomModelBaseUrl('https://API.Example:443/v1///')).toBe(base)
    expect(validateCustomModelBaseUrl(destination)).toBe(base)
    expect(customModelCompletionsUrl(destination + '/')).toBe(destination)
  })

  it.each([
    {address:'10.1.1.1',family:4}, {address:'100.100.100.200',family:4}, {address:'::1',family:6},
    {address:'fc00::5',family:6}, {address:'fe80::1',family:6}, {address:'2001:db8::5',family:6},
    {address:'::ffff:127.0.0.1',family:6},
  ])('rejects DNS results with unsafe address $address even if public IPs are also present', async address => {
    const request = vi.fn(), resolve = vi.fn(async () => [{address:'8.8.8.8',family:4}, address])
    await expect(createCustomModelFetch({resolve, request})(destination)).rejects.toMatchObject({code:'MODEL_ENDPOINT_UNSAFE'})
    expect(resolve).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
  })

  it('cancels before opening a connection if DNS does not return', async () => {
    const controller = new AbortController(), request = vi.fn()
    const fetcher = createCustomModelFetch({request, resolve: () => new Promise(() => {})})
    const result = fetcher(destination, {signal:controller.signal})
    controller.abort()
    await expect(result).rejects.toMatchObject({name:'AbortError'})
    expect(request).not.toHaveBeenCalled()
  })

  async function wire(handler: (request: IncomingMessage, response: ServerResponse) => void, check: (request: typeof httpsRequest) => Promise<void>) {
    const server = createServer(handler)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Synthetic listener unavailable')
      const request = ((url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
        expect(url.href).toBe(destination)
        expect(options).toMatchObject({servername:'api.example',rejectUnauthorized:true,agent:false})
        expect(options.lookup).toBeTypeOf('function')
        const callbackWithAll = vi.fn()
        options.lookup!('api.example', {all:true}, callbackWithAll)
        expect(callbackWithAll).toHaveBeenCalledWith(null, [{address:'8.8.8.8',family:4}])
        return httpRequest(`http://127.0.0.1:${address.port}/synthetic-wire`, {method:options.method,headers:options.headers,signal:options.signal}, callback)
      }) as typeof httpsRequest
      await check(request)
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  }

  const publicDns = async () => [{address:'2606:4700:4700::1111',family:6},{address:'8.8.8.8',family:4}]

  it('pins one validated address, preserves TLS hostname and streams only the selected origin', async () => {
    const requests: string[] = []
    await wire((req,res) => {
      requests.push(req.url!)
      expect(req.headers.authorization).toBe('Bearer test-synthetic')
      expect(req.headers['accept-encoding']).toBe('identity')
      res.writeHead(200, {'content-type':'text/event-stream','set-cookie':'sensitive=private'}).end('data: synthetic\n\n')
    }, async request => {
      const resolve = vi.fn(publicDns)
      const response = await createCustomModelFetch({resolve, request})(destination, {method:'POST',body:'{}',headers:{authorization:'Bearer test-synthetic'}})
      expect(response.headers.get('content-type')).toBe('text/event-stream')
      expect(response.headers.has('set-cookie')).toBe(false)
      expect(await response.text()).toBe('data: synthetic\n\n')
      expect(resolve).toHaveBeenCalledExactlyOnceWith('api.example')
      expect(requests).toEqual(['/synthetic-wire'])
    })
  })

  it('blocks redirects before I/O to a second host even when the caller asks to follow', async () => {
    const requests: string[] = []
    await wire((req,res) => {
      requests.push(req.url!)
      res.writeHead(302, {location:'https://127.0.0.1/admin'}).end('private details')
    }, async request => {
      await expect(createCustomModelFetch({resolve:publicDns, request})(destination, {redirect:'follow'})).rejects.toMatchObject({code:'MODEL_REDIRECT_BLOCKED'})
      expect(requests).toEqual(['/synthetic-wire'])
    })
  })
})
