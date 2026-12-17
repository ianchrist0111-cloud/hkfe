import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildRawMimeMessage, createGmailSender } from '../services/gmailEmail';

const sampleMessage = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'Verification code',
  text: 'Your code is 123456.',
  html: '<p>Your code is <strong>123456</strong>.</p>',
};

describe('Gmail MIME message', () => {
  it('creates a base64url encoded multipart message with plain text and HTML', () => {
    const raw = buildRawMimeMessage(sampleMessage);
    assert.match(raw, /^[A-Za-z0-9_-]+$/);

    const mime = Buffer.from(raw, 'base64url').toString('utf8');
    const boundary = mime.match(/boundary="([^"]+)"/)?.[1];
    assert.ok(boundary);
    assert.match(mime, /From: sender@example\.com\r\n/);
    assert.match(mime, /To: recipient@example\.com\r\n/);
    assert.match(mime, /Subject: Verification code\r\n/);
    assert.ok(mime.includes(`Content-Type: multipart/alternative; boundary="${boundary}"`));
    assert.ok(mime.includes(`--${boundary}--`));

    const parts = mime.split(`--${boundary}`);
    const textPart = parts.find((part) => part.includes('Content-Type: text/plain;'));
    const htmlPart = parts.find((part) => part.includes('Content-Type: text/html;'));
    assert.ok(textPart);
    assert.ok(htmlPart);
    assert.ok(textPart.includes(Buffer.from(sampleMessage.text).toString('base64')));
    assert.ok(htmlPart.includes(Buffer.from(sampleMessage.html).toString('base64')));
  });

  it('rejects header line breaks to prevent MIME header injection', () => {
    assert.throws(() => buildRawMimeMessage({
      ...sampleMessage,
      subject: 'Subject\r\nBcc: attacker@example.com',
    }));
  });
});

describe('Gmail message sending', () => {
  it('passes the MIME message to the Gmail API and returns true on success', async () => {
    let sentRaw: string | undefined;
    const send = createGmailSender(async (raw) => {
      sentRaw = raw;
      return { id: 'message-id' };
    });

    assert.equal(await send(sampleMessage), true);
    assert.ok(sentRaw);
    assert.match(Buffer.from(sentRaw, 'base64url').toString('utf8'), /Subject: Verification code/);
  });

  it('returns false when the Gmail API rejects the send', async () => {
    const send = createGmailSender(async () => {
      throw new Error('Gmail rejected the request');
    });

    assert.equal(await send(sampleMessage), false);
  });
});
