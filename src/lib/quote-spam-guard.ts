import crypto from 'crypto';
import { isProductionEnvironment } from './app-env';
import type { QuoteRequestInput } from './quote-intake';
import {
    FORM_TOKEN_FIELD_NAME,
    HONEYPOT_FIELD_NAME,
    TURNSTILE_FIELD_NAME,
    TURNSTILE_QUOTE_ACTION,
} from './quote-form-fields';

export {
    FORM_TOKEN_FIELD_NAME,
    HONEYPOT_FIELD_NAME,
    TURNSTILE_FIELD_NAME,
    TURNSTILE_QUOTE_ACTION,
};

export const MIN_SUBMIT_ELAPSED_MS = 2_500;
export const MAX_TOKEN_AGE_MS = 6 * 60 * 60 * 1000;

export const RATE_LIMIT_BURST_WINDOW_MS = 15 * 60 * 1000;
export const RATE_LIMIT_BURST_MAX = 3;
export const RATE_LIMIT_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RATE_LIMIT_DAILY_MAX = 10;

const MAX_NONCE_STORE_SIZE = 4_000;
const MAX_RATE_LIMIT_STORE_SIZE = 5_000;
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

// Process-scoped fallback secret so tokens still sign cleanly in local dev
// even when NEXTAUTH_SECRET is unset.
const PROCESS_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

const defaultUsedNonces = new Map<string, number>();
const defaultRateLimitStore = new Map<string, number[]>();

function resolveTokenSecret(override?: string): string {
    if (override) return override;
    return (
        process.env.NEXTAUTH_SECRET?.trim()
        || process.env.AUTH_SECRET?.trim()
        || process.env.CRON_SECRET?.trim()
        || PROCESS_FALLBACK_SECRET
    );
}

function signPayload(payload: string, secret: string): string {
    return crypto.createHmac('sha256', secret).update(payload).digest('hex').slice(0, 32);
}

/**
 * Mint an HMAC-signed token containing the render timestamp and a random nonce.
 * Embedded as a hidden field in QuoteForm so direct POSTs, instant bot submits,
 * and token replays are rejected server-side.
 */
export function createQuoteFormToken(
    nowMs = Date.now(),
    secret?: string,
    nonce = crypto.randomBytes(8).toString('hex'),
): string {
    const resolvedSecret = resolveTokenSecret(secret);
    const payload = `${Math.floor(nowMs)}.${nonce}`;
    const sig = signPayload(payload, resolvedSecret);
    return `${payload}.${sig}`;
}

export type QuoteTokenVerifyResult =
    | { ok: true; elapsedMs: number }
    | { ok: false; reason: 'missing' | 'malformed' | 'invalid_signature' | 'too_fast' | 'expired' | 'replayed' };

function pruneExpiredNonces(store: Map<string, number>, nowMs: number) {
    for (const [nonce, expiresAt] of store.entries()) {
        if (expiresAt <= nowMs) store.delete(nonce);
    }
    // If still oversized under heavy attack, evict oldest insertions.
    while (store.size > MAX_NONCE_STORE_SIZE) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
    }
}

export function verifyQuoteFormToken(
    rawToken: string | null | undefined,
    options: {
        nowMs?: number;
        minElapsedMs?: number;
        maxAgeMs?: number;
        secret?: string;
        consumeNonce?: boolean;
        nonceStore?: Map<string, number>;
    } = {},
): QuoteTokenVerifyResult {
    const token = (rawToken || '').trim();
    if (!token) return { ok: false, reason: 'missing' };

    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false, reason: 'malformed' };

    const [issuedStr, nonce, providedSig] = parts;
    const issuedAt = Number(issuedStr);
    if (!Number.isFinite(issuedAt) || !/^\d+$/.test(issuedStr) || !/^[a-f0-9]{8,64}$/i.test(nonce) || !/^[a-f0-9]{32}$/i.test(providedSig)) {
        return { ok: false, reason: 'malformed' };
    }

    const expectedSig = signPayload(`${issuedStr}.${nonce}`, resolveTokenSecret(options.secret));
    const providedBuf = Buffer.from(providedSig, 'hex');
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        return { ok: false, reason: 'invalid_signature' };
    }

    const nowMs = options.nowMs ?? Date.now();
    const minElapsedMs = options.minElapsedMs ?? MIN_SUBMIT_ELAPSED_MS;
    const maxAgeMs = options.maxAgeMs ?? MAX_TOKEN_AGE_MS;
    const elapsedMs = nowMs - issuedAt;

    if (elapsedMs < minElapsedMs) {
        return { ok: false, reason: 'too_fast' };
    }
    if (elapsedMs > maxAgeMs) {
        return { ok: false, reason: 'expired' };
    }

    const shouldConsume = options.consumeNonce ?? true;
    if (shouldConsume) {
        const store = options.nonceStore ?? defaultUsedNonces;
        if (store.size >= MAX_NONCE_STORE_SIZE) {
            pruneExpiredNonces(store, nowMs);
        }
        const existingExpiry = store.get(nonce);
        if (existingExpiry !== undefined && existingExpiry > nowMs) {
            return { ok: false, reason: 'replayed' };
        }
        store.set(nonce, issuedAt + maxAgeMs);
    }

    return { ok: true, elapsedMs };
}

export function extractClientIp(headers: { get(name: string): string | null }): string {
    const cfIp = headers.get('cf-connecting-ip')?.trim();
    if (cfIp) return cfIp;

    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp) return realIp;

    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
        const first = forwarded.split(',')[0]?.trim();
        if (first) return first;
    }

    return 'unknown';
}

export type RateLimitResult =
    | { allowed: true }
    | { allowed: false; reason: 'burst' | 'daily' };

function pruneRateLimitStore(store: Map<string, number[]>, nowMs: number) {
    const cutoff = nowMs - RATE_LIMIT_DAILY_WINDOW_MS;
    for (const [key, timestamps] of store.entries()) {
        const fresh = timestamps.filter((t) => t > cutoff);
        if (fresh.length === 0) store.delete(key);
        else store.set(key, fresh);
    }
    while (store.size > MAX_RATE_LIMIT_STORE_SIZE) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
    }
}

export function checkQuoteRateLimit(
    ip: string,
    nowMs = Date.now(),
    store: Map<string, number[]> = defaultRateLimitStore,
): RateLimitResult {
    const key = ip.trim();
    if (!key || key === 'unknown') {
        return { allowed: true };
    }

    if (store.size >= MAX_RATE_LIMIT_STORE_SIZE) {
        pruneRateLimitStore(store, nowMs);
    }

    const dailyCutoff = nowMs - RATE_LIMIT_DAILY_WINDOW_MS;
    const burstCutoff = nowMs - RATE_LIMIT_BURST_WINDOW_MS;
    const recent = (store.get(key) || []).filter((t) => t > dailyCutoff);
    const inBurst = recent.filter((t) => t > burstCutoff);

    if (inBurst.length >= RATE_LIMIT_BURST_MAX) {
        store.set(key, recent);
        return { allowed: false, reason: 'burst' };
    }
    if (recent.length >= RATE_LIMIT_DAILY_MAX) {
        store.set(key, recent);
        return { allowed: false, reason: 'daily' };
    }

    recent.push(nowMs);
    store.set(key, recent);
    return { allowed: true };
}

export type QuoteContentValidationResult =
    | { ok: true }
    | { ok: false; kind: 'missing' | 'invalid' | 'spam'; reason: string };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+/gi;
const HEADER_INJECTION_PATTERN = /[\r\n]/;

export function validateQuoteInput(input: QuoteRequestInput): QuoteContentValidationResult {
    const name = input.name.trim();
    const email = input.email.trim();
    const phone = input.phone.trim();
    const details = input.details.trim();
    const date = (input.date || '').trim();

    if (!name || !email || !phone || !details) {
        return { ok: false, kind: 'missing', reason: 'missing_required_fields' };
    }

    if (
        HEADER_INJECTION_PATTERN.test(name)
        || HEADER_INJECTION_PATTERN.test(email)
        || HEADER_INJECTION_PATTERN.test(phone)
    ) {
        return { ok: false, kind: 'spam', reason: 'header_injection' };
    }

    if (/(?:https?:\/\/|www\.)/i.test(name)) {
        return { ok: false, kind: 'spam', reason: 'url_in_name' };
    }

    const detailUrls = details.match(URL_PATTERN) || [];
    if (detailUrls.length > 2) {
        return { ok: false, kind: 'spam', reason: 'excessive_urls' };
    }

    if (name.length > 120 || email.length > 254 || phone.length > 30 || details.length > 5000 || date.length > 120) {
        return { ok: false, kind: 'invalid', reason: 'field_too_long' };
    }

    if (!EMAIL_PATTERN.test(email)) {
        return { ok: false, kind: 'invalid', reason: 'invalid_email' };
    }

    const phoneDigits = phone.replace(/\D/g, '');
    if (phoneDigits.length < 7 || phoneDigits.length > 15) {
        return { ok: false, kind: 'invalid', reason: 'invalid_phone' };
    }

    return { ok: true };
}

// ─── Optional Cloudflare Turnstile ───────────────────────────────────

export const TURNSTILE_MAX_TOKEN_LENGTH = 2048;

export function getTurnstileSiteKey(): string | null {
    return process.env.TURNSTILE_SITE_KEY?.trim() || null;
}

export function getTurnstileSecretKey(): string | null {
    return (process.env.TURNSTILE_SECRET_KEY || process.env.TURNSTILE_SECRET)?.trim() || null;
}

/** Active only when both site and secret keys are configured. */
export function isTurnstileConfigured(): boolean {
    return Boolean(getTurnstileSiteKey() && getTurnstileSecretKey());
}

function extractHostname(rawUrl: string | undefined): string | null {
    const trimmed = rawUrl?.trim();
    if (!trimmed) return null;
    try {
        const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
        return new URL(withScheme).hostname.toLowerCase() || null;
    } catch {
        return null;
    }
}

function isLocalHostname(hostname: string): boolean {
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/**
 * Resolve allowed frontend hostnames for Turnstile siteverify.
 *
 * Uses explicit `TURNSTILE_HOSTNAMES` (comma-separated) when configured,
 * otherwise derives hostnames from `NEXT_PUBLIC_SITE_URL` and `NEXTAUTH_URL`
 * (including apex + `www.` for public domains). Local hostnames are always
 * excluded in production.
 */
export function resolveExpectedTurnstileHostnames(options: {
    configuredHostnames?: string;
    siteUrl?: string;
    nextAuthUrl?: string;
    isProduction?: boolean;
} = {}): Set<string> {
    const isProduction = options.isProduction ?? isProductionEnvironment();
    const rawList = options.configuredHostnames ?? process.env.TURNSTILE_HOSTNAMES ?? '';
    const hosts = new Set<string>();

    const explicit = rawList
        .split(',')
        .map((h) => extractHostname(h))
        .filter((h): h is string => Boolean(h));

    if (explicit.length > 0) {
        for (const host of explicit) {
            if (isProduction && isLocalHostname(host)) continue;
            hosts.add(host);
        }
        return hosts;
    }

    const derived = [
        extractHostname(options.siteUrl ?? process.env.NEXT_PUBLIC_SITE_URL),
        extractHostname(options.nextAuthUrl ?? process.env.NEXTAUTH_URL),
    ].filter((h): h is string => Boolean(h));

    for (const host of derived) {
        if (isProduction && isLocalHostname(host)) continue;
        hosts.add(host);
        if (!isLocalHostname(host)) {
            if (host.startsWith('www.')) {
                hosts.add(host.slice(4));
            } else if (host.split('.').length === 2) {
                hosts.add(`www.${host}`);
            }
        }
    }

    return hosts;
}

export type TurnstileVerifyResult =
    | { ok: true; skipped?: boolean }
    | { ok: false; reason: string };

export async function verifyTurnstileToken(
    rawToken: string | null | undefined,
    remoteIp?: string,
    options: {
        secret?: string;
        expectedAction?: string;
        expectedHostnames?: ReadonlySet<string>;
        fetchImpl?: typeof fetch;
    } = {},
): Promise<TurnstileVerifyResult> {
    const secret = options.secret ?? getTurnstileSecretKey();
    const siteKey = options.secret ? 'override' : getTurnstileSiteKey();
    if (!secret || !siteKey) {
        return { ok: true, skipped: true };
    }

    const token = (rawToken || '').trim();
    if (!token) {
        return { ok: false, reason: 'missing_turnstile_token' };
    }
    if (token.length > TURNSTILE_MAX_TOKEN_LENGTH) {
        return { ok: false, reason: 'turnstile_token_too_long' };
    }

    const expectedHostnames = options.expectedHostnames ?? resolveExpectedTurnstileHostnames();
    if (expectedHostnames.size === 0) {
        return { ok: false, reason: 'turnstile_no_expected_hostnames' };
    }

    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp && remoteIp !== 'unknown') {
        body.set('remoteip', remoteIp);
    }

    const doFetch = options.fetchImpl ?? fetch;
    try {
        const res = await doFetch(TURNSTILE_VERIFY_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            return { ok: false, reason: `turnstile_http_${res.status}` };
        }
        const data = (await res.json()) as {
            success?: boolean;
            action?: string;
            hostname?: string;
            'error-codes'?: string[];
        };
        if (data?.success !== true) {
            const codes = Array.isArray(data?.['error-codes']) ? data['error-codes'].join(',') : 'rejected';
            return { ok: false, reason: `turnstile_${codes}` };
        }

        const expectedAction = options.expectedAction ?? TURNSTILE_QUOTE_ACTION;
        if (expectedAction && data.action !== expectedAction) {
            return { ok: false, reason: 'turnstile_action_mismatch' };
        }

        const returnedHostname = typeof data.hostname === 'string' ? data.hostname.trim().toLowerCase() : '';
        if (!returnedHostname || !expectedHostnames.has(returnedHostname)) {
            return { ok: false, reason: 'turnstile_hostname_mismatch' };
        }

        return { ok: true };
    } catch (error) {
        console.error('verifyTurnstileToken', error);
        return { ok: false, reason: 'turnstile_network_error' };
    }
}
