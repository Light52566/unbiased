import { createTransport } from 'nodemailer';

import type { MagicLinkEmail } from './auth.js';

/** Sign-in email text per language (en, tr to start); English for any other language. */
export const MAGIC_LINK_TEXT = {
  en: {
    subject: 'Sign in to Unbiased',
    body: (url: string) =>
      `Open this link to sign in to Unbiased:\n\n${url}\n\n` +
      'The link works once and expires in 5 minutes. ' +
      'If you did not ask to sign in, ignore this email.',
  },
  tr: {
    subject: "Unbiased'a giriş yap",
    body: (url: string) =>
      `Unbiased'a giriş yapmak için bu bağlantıyı aç:\n\n${url}\n\n` +
      'Bağlantı bir kez çalışır ve 5 dakika içinde geçersiz olur. ' +
      'Giriş yapmak istemediysen bu e-postayı yok say.',
  },
} as const;

export type EmailLanguage = keyof typeof MAGIC_LINK_TEXT;

/** First supported language in an Accept-Language header, by the reader's order. */
export function emailLanguage(acceptLanguage: string | null): EmailLanguage {
  for (const part of acceptLanguage?.split(',') ?? []) {
    const primary = part.split(';')[0]?.trim().toLowerCase().split('-')[0];
    if (primary && primary in MAGIC_LINK_TEXT) return primary as EmailLanguage;
  }
  return 'en';
}

/** Sends magic links over SMTP (SMTP_URL, e.g. smtps://user:pass@smtp.example.org:465). */
export function smtpMagicLinkSender(smtpUrl: string, from: string) {
  const transport = createTransport(smtpUrl);
  return async ({ email, url, acceptLanguage }: MagicLinkEmail) => {
    const text = MAGIC_LINK_TEXT[emailLanguage(acceptLanguage)];
    await transport.sendMail({ from, to: email, subject: text.subject, text: text.body(url) });
  };
}
