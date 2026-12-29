import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    clearCsrfToken,
    csrfRequestInterceptor,
    csrfRetryInterceptor,
    ensureCsrfToken,
    fetchCsrfToken,
    getCsrfToken,
    setCsrfBaseUrl,
} from './csrf'

const API = 'https://api.example.test'

const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const csrfFetchCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/auth/csrf/'))

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    setCsrfBaseUrl(API)
    clearCsrfToken()
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('csrf store', () => {
    it('fetches the token from the API with credentials and keeps it in memory', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ csrfToken: 'tok-1' }))

        await expect(fetchCsrfToken()).resolves.toBe('tok-1')

        expect(fetchMock).toHaveBeenCalledWith(`${API}/api/auth/csrf/`, { credentials: 'include' })
        expect(getCsrfToken()).toBe('tok-1')
    })

    it('ensureCsrfToken fetches once when missing and reuses the stored token', async () => {
        fetchMock.mockResolvedValue(jsonResponse({ csrfToken: 'tok-1' }))

        await ensureCsrfToken()
        await ensureCsrfToken()

        expect(csrfFetchCalls(fetchMock)).toHaveLength(1)
    })

    it('shares one request between concurrent fetches', async () => {
        fetchMock.mockResolvedValue(jsonResponse({ csrfToken: 'tok-1' }))

        await Promise.all([fetchCsrfToken(), fetchCsrfToken()])

        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('rejects and stores nothing when the API fails', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({}, 500))

        await expect(fetchCsrfToken()).rejects.toThrow('500')
        expect(getCsrfToken()).toBeNull()
    })
})

describe('csrfRequestInterceptor', () => {
    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('fetches the token and sends it on %s', async (method) => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ csrfToken: 'tok-1' }))

        const request = await csrfRequestInterceptor(new Request(`${API}/api/x/`, { method }))

        expect(request.headers.get('X-CSRFToken')).toBe('tok-1')
    })

    it('leaves GET requests alone and does not fetch a token', async () => {
        const request = await csrfRequestInterceptor(new Request(`${API}/api/x/`))

        expect(request.headers.has('X-CSRFToken')).toBe(false)
        expect(fetchMock).not.toHaveBeenCalled()
    })
})

describe('csrfRetryInterceptor', () => {
    const csrf403 = () => jsonResponse({ detail: 'CSRF Failed: CSRF token missing.' }, 403)

    const send = async (response: Response) => {
        const request = await csrfRequestInterceptor(
            new Request(`${API}/api/auth/refresh/`, { method: 'POST', body: '{"a":1}' }),
        )
        return { request, result: await csrfRetryInterceptor(response, request) }
    }

    it('fetches a new token and retries once on a CSRF 403', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ csrfToken: 'old' })) // ensure, before send
            .mockResolvedValueOnce(jsonResponse({ csrfToken: 'new' })) // refresh after 403
            .mockResolvedValueOnce(jsonResponse({ ok: true })) // the retry

        const { result } = await send(csrf403())

        expect(result.status).toBe(200)
        const retry = fetchMock.mock.calls[2][0] as Request
        expect(retry.headers.get('X-CSRFToken')).toBe('new')
        expect(await retry.text()).toBe('{"a":1}')
        expect(getCsrfToken()).toBe('new')
    })

    it('does not retry again when the retry also fails', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ csrfToken: 'old' }))
            .mockResolvedValueOnce(jsonResponse({ csrfToken: 'new' }))
            .mockResolvedValueOnce(csrf403())

        const { request, result } = await send(csrf403())

        expect(result.status).toBe(403)
        expect(fetchMock).toHaveBeenCalledTimes(3)
        // a second pass over the same request does nothing
        expect(await csrfRetryInterceptor(csrf403(), request)).toHaveProperty('status', 403)
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('does not retry a 403 that is not a CSRF failure', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ csrfToken: 'old' }))

        const { result } = await send(jsonResponse({ detail: 'Forbidden' }, 403))

        expect(result.status).toBe(403)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('does not retry non-403 responses', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ csrfToken: 'old' }))

        const { result } = await send(jsonResponse({}, 401))

        expect(result.status).toBe(401)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })
})
