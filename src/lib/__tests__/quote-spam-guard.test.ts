import { describe, expect, it, vi } from 'vitest';
import {
    checkQuoteRateLimit,
    createQuoteFormToken,
    extractClientIp,
    MAX_TOKEN_AGE_MS,
    MIN_SUBMIT_ELAPSED_MS,
    RATE_LIMIT_BURST_MAX,
    RATE_LIMIT_BURST_WINDOW_MS,
    RATE_LIMIT_DAILY_MAX,
    validateQuoteInput,
    verifyQuoteFormToken,
    verifyTurnstileToken,
} from '@/lib/quote-spam-guard';

const SECRET = 'test-secret-key';

describe('quote form signed tokens', () => {
    it('accepts a valid token after minimum fill time and rejects replays', () => {
        const nonceStore = new Map<string, number>();
        const issuedAt = 1_700_000_000_000;
        const token = createQuoteFormToken(issuedAt, SECRET, 'abcdef1234567890');

        const first = verifyQuoteFormToken(token, {
            nowMs: issuedAt + MIN_SUBMIT_ELAPSED_MS + 100,
            secret: SECRET,
            nonceStore,
        });
        expect(first).toEqual({ ok: true, elapsedMs: MIN_SUBMIT_ELAPSED_MS + 100 });

        const replay = verifyQuoteFormToken(token, {
            nowMs: issuedAt + MIN_SUBMIT_ELAPSED_MS + 500,
            secret: SECRET,
            nonceStore,
        });
        expect(replay).toEqual({ ok: false, reason: 'replayed' });
    });

    it('rejects submissions faster than the minimum fill time', () => {
        const issuedAt = 1_700_000_000_000;
        const token = createQuoteFormToken(issuedAt, SECRET, '1111222233334444');
        const result = verifyQuoteFormToken(token, {
            nowMs: issuedAt + 500,
            secret: SECRET,
            nonceStore: new Map(),
        });
        expect(result).toEqual({ ok: false, reason: 'too_fast' });
    });

    it('rejects expired tokens', () => {
        const issuedAt = 1_700_000_000_000;
        const token = createQuoteFormToken(issuedAt, SECRET, '1111222233334444');
        const result = verifyQuoteFormToken(token, {
            nowMs: issuedAt + MAX_TOKEN_AGE_MS + 1,
            secret: SECRET,
            nonceStore: new Map(),
        });
        expect(result).toEqual({ ok: false, reason: 'expired' });
    });

    it('rejects missing, malformed, and tampered tokens', () => {
        const issuedAt = 1_700_000_000_000;
        const token = createQuoteFormToken(issuedAt, SECRET, '1111222233334444');
        const tampered = token.replace(String(issuedAt), String(issuedAt - 10_000));

        expect(verifyQuoteFormToken('', { secret: SECRET })).toEqual({ ok: false, reason: 'missing' });
        expect(verifyQuoteFormToken('not-a-token', { secret: SECRET })).toEqual({ ok: false, reason: 'malformed' });
        expect(verifyQuoteFormToken(tampered, { nowMs: issuedAt + 5000, secret: SECRET })).toEqual({
            ok: false,
            reason: 'invalid_signature',
        });
    });
});

describe('extractClientIp', () => {
    it('prefers cf-connecting-ip, then x-real-ip, then first x-forwarded-for', () => {
        const h = (entries: Record<string, string>) => ({
            get: (name: string) => entries[name.toLowerCase()] ?? null,
        });

        expect(extractClientIp(h({
            'cf-connecting-ip': '203.0.113.10',
            'x-real-ip': '198.51.100.2',
            'x-forwarded-for': '192.0.2.1, 10.0.0.1',
        }))).toBe('203.0.113.10');

        expect(extractClientIp(h({
            'x-real-ip': '198.51.100.2',
            'x-forwarded-for': '192.0.2.1, 10.0.0.1',
        }))).toBe('198.51.100.2');

        expect(extractClientIp(h({
            'x-forwarded-for': '192.0.2.1, 10.0.0.1',
        }))).toBe('192.0.2.1');

        expect(extractClientIp(h({}))).toBe('unknown');
    });
});

describe('checkQuoteRateLimit', () => {
    it('enforces burst and daily per-IP limits', () => {
        const store = new Map<string, number[]>();
        const start = 1_700_000_000_000;

        for (let i = 0; i < RATE_LIMIT_BURST_MAX; i++) {
            expect(checkQuoteRateLimit('203.0.113.5', start + i * 1000, store)).toEqual({ allowed: true });
        }
        expect(checkQuoteRateLimit('203.0.113.5', start + 5000, store)).toEqual({ allowed: false, reason: 'burst' });

        // Different IP is unaffected.
        expect(checkQuoteRateLimit('203.0.113.6', start + 5000, store)).toEqual({ allowed: true });

        // After burst window passes, daily cap still applies.
        let t = start + RATE_LIMIT_BURST_WINDOW_MS + 10_000;
        let allowed = RATE_LIMIT_BURST_MAX;
        while (allowed < RATE_LIMIT_DAILY_MAX) {
            expect(checkQuoteRateLimit('203.0.113.5', t, store)).toEqual({ allowed: true });
            allowed++;
            t += RATE_LIMIT_BURST_WINDOW_MS + 10_000;
        }
        expect(checkQuoteRateLimit('203.0.113.5', t, store)).toEqual({ allowed: false, reason: 'daily' });
    });

    it('skips rate limiting when IP is unknown', () => {
        const store = new Map<string, number[]>();
        for (let i = 0; i < 20; i++) {
            expect(checkQuoteRateLimit('unknown', 1_700_000_000_000 + i, store)).toEqual({ allowed: true });
        }
    });
});

describe('validateQuoteInput', () => {
    const valid = {
        name: 'Jane Homeowner',
        email: 'jane@example.com',
        phone: '(570) 555-0199',
        service: 'general',
        details: 'Need drywall repair and painting in two bedrooms. Reference: https://example.com/photo',
        date: 'Next week',
    };

    it('accepts legitimate quote requests including 1–2 links', () => {
        expect(validateQuoteInput(valid)).toEqual({ ok: true });
    });

    it('flags missing fields, invalid emails, and too-short phones', () => {
        expect(validateQuoteInput({ ...valid, name: '   ' })).toMatchObject({ ok: false, kind: 'missing' });
        expect(validateQuoteInput({ ...valid, email: 'not-an-email' })).toMatchObject({ ok: false, kind: 'invalid' });
        expect(validateQuoteInput({ ...valid, phone: '123' })).toMatchObject({ ok: false, kind: 'invalid' });
    });

    it('flags obvious spam payloads (URL in name, excessive URLs, header injection)', () => {
        expect(validateQuoteInput({ ...valid, name: 'Buy now https://scam.example' })).toMatchObject({
            ok: false,
            kind: 'spam',
            reason: 'url_in_name',
        });
        expect(validateQuoteInput({
            ...valid,
            details: 'Check https://a.test https://b.test https://c.test',
        })).toMatchObject({
            ok: false,
            kind: 'spam',
            reason: 'excessive_urls',
        });
        expect(validateQuoteInput({ ...valid, email: 'a@b.com\r\nBcc: victim@example.com' })).toMatchObject({
            ok: false,
            kind: 'spam',
            reason: 'header_injection',
        });
    });
});

describe('verifyTurnstileToken', () => {
    it('succeeds when Cloudflare returns success: true', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ success: true }),
        });
        const result = await verifyTurnstileToken('valid-token', '203.0.113.10', {
            secret: 'secret-key',
            fetchImpl: fetchMock as unknown as typeof fetch,
        });
        expect(result).toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fails when token is missing or Cloudflare rejects it', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ success: false, 'error-codes': ['invalid-input-response'] }),
        });
        expect(await verifyTurnstileToken('', '203.0.113.10', {
            secret: 'secret-key',
            fetchImpl: fetchMock as unknown as typeof fetch,
        })).toEqual({ ok: false, reason: 'missing_turnstile_token' });

        expect(await verifyTurnstileToken('bad-token', '203.0.113.10', {
            secret: 'secret-key',
            fetchImpl: fetchMock as unknown as typeof fetch,
        })).toEqual({ ok: false, reason: 'turnstile_invalid-input-response' });
    });
});
