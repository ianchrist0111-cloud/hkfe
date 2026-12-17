import { randomUUID } from 'node:crypto';

export interface GmailEmailMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text?: string;
}

function assertSafeHeader(value: string) {
  if (/[\r\n\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Email headers cannot contain control characters');
  }
}

function encodeSubject(subject: string) {
  assertSafeHeader(subject);
  if (/^[\x20-\x7e]*$/.test(subject)) {
    return subject;
  }

  return `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
}

function encodeMimeBody(body: string) {
  const encoded = Buffer.from(body, 'utf8').toString('base64');
  return encoded.match(/.{1,76}/g)?.join('\r\n') || '';
}

export function buildRawMimeMessage(message: GmailEmailMessage): string {
  assertSafeHeader(message.from);
  assertSafeHeader(message.to);

  const boundary = `hkfes-${randomUUID()}`;
  const text = message.text ?? message.html.replace(/<[^>]*>/g, '');
  const mimeMessage = [
    `From: ${message.from}`,
    `To: ${message.to}`,
    `Subject: ${encodeSubject(message.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodeMimeBody(text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodeMimeBody(message.html),
    `--${boundary}--`,
    '',
  ].join('\r\n');

  return Buffer.from(mimeMessage, 'utf8').toString('base64url');
}

export function createGmailSender(
  sendMessage: (raw: string) => Promise<unknown>
) {
  return async (message: GmailEmailMessage): Promise<boolean> => {
    try {
      await sendMessage(buildRawMimeMessage(message));
      return true;
    } catch {
      return false;
    }
  };
}
