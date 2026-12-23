import { readFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { redactSensitiveText, redactUrl } from '../../dist/core/ring-buffer.js';
import { redactPii, redactProdUrl } from '../../dist/recorder/index.js';
import { generatePlaywrightTest } from '../../dist/repro/index.js';
import type { AxTapeV1 } from '../../dist/core/index.js';

describe('Phase 3: axtape/recorder size gate, write-only boundary, and PII redaction', () => {
  it('stays <= 2.5 KB Brotli and contains zero WebSocket/eval/innerHTML/remote-control symbols', () => {
    const minPath = path.resolve(process.cwd(), 'dist/recorder/recorder.min.js');
    const code = readFileSync(minPath, 'utf8');
    const brotli = brotliCompressSync(Buffer.from(code, 'utf8'), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    });

    expect(brotli.byteLength).toBeLessThanOrEqual(2560);
    expect(code).not.toContain('WebSocket');
    expect(code).not.toContain('innerHTML');
    expect(code).not.toContain('eval(');
    expect(code).not.toContain('new Function');
    expect(code).not.toContain('axtape-pill');
  });

  it('redacts emails, JWTs, Bearer tokens, card numbers, phone numbers, and query values', () => {
    expect(redactPii('Email john.doe@corp.io failed')).toBe('Email [REDACTED] failed');
    expect(redactPii('Bearer eyJhbGciOiJIUzI1NiJ9.eyJ1IjoxfQ.sig123')).toBe('[REDACTED]');
    expect(redactPii('Card 4532 1234 5678 9012 declined')).toBe('Card [REDACTED] declined');
    expect(redactPii('Call 010-1234-5678 for help')).toBe('Call [REDACTED] for help');
    expect(redactProdUrl('https://app.example.com/?a=1#/users/7?q=x')).toBe(
      'https://app.example.com/?a=[REDACTED]#/users/7',
    );
    expect(redactProdUrl('https://app.example.com/#access_token=abc')).toBe('https://app.example.com/');
    expect(redactProdUrl('https://app.example.com/pay?api_key=sk_live_123&uid=42')).toBe(
      'https://app.example.com/pay?api_key=[REDACTED]&uid=[REDACTED]',
    );
  });

  it.each([redactProdUrl, redactUrl])('keeps no token that a login puts behind a hash route (%o)', redact => {
    const page = 'https://app.example.com/';
    expect(redact(`${page}#/callback#access_token=SECRET&expires_in=9`)).toBe(`${page}#/callback`);
    expect(redact(`${page}#/callback&code=SECRET`)).not.toContain('SECRET');
    expect(redact(`${page}#/id_token=SECRET`)).toBe(`${page}#/id_token`);
    expect(redact(`${page}#/access_token=SECRET&state=x`)).toBe(`${page}#/access_token`);
    expect(redact(`${page}#!/users/7?token=SECRET`)).toBe(`${page}#!/users/7`);
  });

  it.each([redactPii, redactSensitiveText])('does not block the page on a long text, nor cut a token in two (%o)', redact => {
    const startedAt = performance.now();
    expect(redact(`Failed: data:image/png;base64,${'iVBORw0KGgo'.repeat(20_000)}`)).toBe('Failed:');
    expect(performance.now() - startedAt).toBeLessThan(500);
    const token = `eyJ${'a'.repeat(2_400)}.eyJ${'b'.repeat(2_400)}`;
    expect(redact(`Denied ${token}.${'c'.repeat(300)} for x`)).toBe('Denied');
    expect(redact(`Denied ${token.slice(0, 4_000)}.${'c'.repeat(300)} for x`)).toBe('Denied [REDACTED] for x');
  });

  it('generates clean standalone Playwright regression spec with zero axtape imports', () => {
    const sampleTape: AxTapeV1 = {
      schema: 'axtape@1',
      id: 'bt_sample_1',
      createdAt: '2026-12-18T00:00:00.000Z',
      source: 'prod-recorder',
      note: 'Checkout CTA occluded',
      env: {
        url: 'http://127.0.0.1:4173/checkout',
        userAgentFamily: 'iOS Safari 18',
        viewport: { width: 390, height: 844, dpr: 3 },
      },
      events: [
        {
          t: 100,
          kind: 'input',
          target: { selector: '#email', tag: 'input' },
          length: 14,
          redacted: true,
        },
        {
          t: 250,
          kind: 'click',
          target: { selector: '#pay-btn', tag: 'button', label: 'Pay Now' },
          point: { x: 100, y: 810 },
        },
      ],
      anomalies: [
        {
          code: 'CLICK_OCCLUDED',
          severity: 'error',
          target: { selector: '#pay-btn', tag: 'button' },
          blocker: { selector: '#sticky-banner', tag: 'div' },
          detail: '#pay-btn occluded by #sticky-banner',
        },
      ],
    };

    const spec = generatePlaywrightTest(sampleTape);
    expect(spec).toContain("import { test, expect } from '@playwright/test';");
    expect(spec).toContain('width: 390, height: 844');
    expect(spec).toContain("#pay-btn");
    expect(spec).toContain('click({ trial: true })');
    expect(spec).not.toContain('@axtape/');
  });
});
