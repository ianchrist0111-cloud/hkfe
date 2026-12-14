process.env.NODE_ENV = 'test';
process.env.EMAIL_SERVICE = 'resend';
process.env.RESEND_API_KEY = 'test-resend-key';
process.env.EMAIL_FROM = 'HKFES Trading <noreply@example.com>';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../config/env';
import { initializeEmailTransporter, sendEmail } from '../services/emailService';

describe('Resend email delivery', () => {
  it('sends email using the configured Resend API credentials and sender', async () => {
    const originalFetch = globalThis.fetch;
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    globalThis.fetch = async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return new Response(JSON.stringify({ id: 'email_test_123' }), { status: 200 });
    };

    try {
      const delivered = await sendEmail({
        to: 'user@example.com',
        subject: 'Your verification code',
        html: '<p>123456</p>',
        text: '123456',
      });

      assert.equal(delivered, true);
      assert.equal(requestUrl, 'https://api.resend.com/emails');
      assert.equal(new Headers(requestInit?.headers).get('authorization'), 'Bearer test-resend-key');
      assert.deepEqual(JSON.parse(String(requestInit?.body)), {
        from: 'HKFES Trading <noreply@example.com>',
        to: 'user@example.com',
        subject: 'Your verification code',
        html: '<p>123456</p>',
        text: '123456',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reports provider rejection as a failed delivery', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('sender is not verified', { status: 422 });

    try {
      assert.equal(await sendEmail({
        to: 'user@example.com',
        subject: 'Your verification code',
        html: '<p>123456</p>',
      }), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('requires both Resend credentials and a sender address', () => {
    const previousKey = ENV.RESEND_API_KEY;
    const previousFrom = ENV.EMAIL_FROM;
    ENV.RESEND_API_KEY = '';
    ENV.EMAIL_FROM = '';

    try {
      assert.throws(
        () => initializeEmailTransporter(),
        /Set RESEND_API_KEY and EMAIL_FROM/
      );
    } finally {
      ENV.RESEND_API_KEY = previousKey;
      ENV.EMAIL_FROM = previousFrom;
    }
  });

  it('does not report console logging as successful delivery in production', async () => {
    const previousService = ENV.EMAIL_SERVICE;
    const previousNodeEnv = ENV.NODE_ENV;
    ENV.EMAIL_SERVICE = 'console';
    ENV.NODE_ENV = 'production';

    try {
      assert.equal(await sendEmail({
        to: 'user@example.com',
        subject: 'Your verification code',
        html: '<p>123456</p>',
      }), false);
    } finally {
      ENV.EMAIL_SERVICE = previousService;
      ENV.NODE_ENV = previousNodeEnv;
    }
  });
});
