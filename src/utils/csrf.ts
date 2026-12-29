/**
 * In-memory CSRF token for the cookie-authenticated Django API.
 *
 * The API (api.*) and the SPA (app.*) are on different hosts, so the SPA cannot read the
 * csrftoken cookie with document.cookie. Instead GET /api/auth/csrf/ returns the token in
 * the JSON body and we keep it here, sending it back as the X-CSRFToken header.
 */
let csrfToken: string | null = null
let pending: Promise<string> | null = null
let apiBaseUrl = ''

export function setCsrfBaseUrl(url: string): void {
    apiBaseUrl = url.replace(/\/+$/, '')
}

export function getCsrfToken(): string | null {
    return csrfToken
}

export function clearCsrfToken(): void {
    csrfToken = null
}

/** Always asks the API for a token (also sets the csrftoken cookie); concurrent calls share one request. */
export function fetchCsrfToken(): Promise<string> {
    pending ??= (async () => {
        const response = await fetch(`${apiBaseUrl}/api/auth/csrf/`, { credentials: 'include' })
        if (!response.ok) throw new Error(`CSRF token request failed (${response.status})`)
        const body = (await response.json()) as { csrfToken?: string }
        if (!body.csrfToken) throw new Error('CSRF token missing from response')
        csrfToken = body.csrfToken
        return body.csrfToken
    })().finally(() => {
        pending = null
    })
    return pending
}

/** Returns the stored token, fetching it first if missing. */
export async function ensureCsrfToken(): Promise<string> {
    return csrfToken ?? fetchCsrfToken()
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

// Unsent copies of in-flight state-changing requests, so a CSRF failure can be replayed once.
// An entry is removed when the response arrives, so a retried request is never retried again.
const replayable = new WeakMap<Request, Request>()

/** Request interceptor: attach X-CSRFToken to POST/PUT/PATCH/DELETE, fetching the token if missing. */
export async function csrfRequestInterceptor(request: Request): Promise<Request> {
    if (!STATE_CHANGING_METHODS.has(request.method.toUpperCase())) return request
    request.headers.set('X-CSRFToken', await ensureCsrfToken())
    replayable.set(request, request.clone())
    return request
}

/** Response interceptor: on a 403 CSRF failure, fetch a fresh token and retry the request exactly once. */
export async function csrfRetryInterceptor(response: Response, request: Request): Promise<Response> {
    const original = replayable.get(request)
    replayable.delete(request)
    if (!original || response.status !== 403) return response

    const body = await response.clone().text().catch(() => '')
    if (!/CSRF/i.test(body)) return response

    original.headers.set('X-CSRFToken', await fetchCsrfToken())
    return fetch(original)
}

