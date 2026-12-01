// Outgoing email (password resets) through any SMTP account: Hostinger mail, Gmail app password, Amazon SES...
// Configure in .env: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM.
// For automated tests, MAIL_OUTBOX=/path/file.jsonl writes messages to a file instead of sending them.
import fs from 'node:fs';
import nodemailer from 'nodemailer';

const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM, MAIL_OUTBOX } = process.env;
let transport = null;
if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
  const port = Number(SMTP_PORT) || 465;
  transport = nodemailer.createTransport({ host: SMTP_HOST, port, secure: port === 465, auth: { user: SMTP_USER, pass: SMTP_PASS } });
}
export const mailEnabled = !!(transport || MAIL_OUTBOX);

export async function sendMail(to, subject, text) {
  if (MAIL_OUTBOX) { fs.appendFileSync(MAIL_OUTBOX, `${JSON.stringify({ to, subject, text })}\n`); return; }
  if (!transport) throw new Error('Email is not set up on this server yet — ask an admin for a reset link.');
  await transport.sendMail({ from: MAIL_FROM || SMTP_USER, to, subject, text });
}
