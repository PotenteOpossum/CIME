import nodemailer from "nodemailer";
import path from "node:path";
import { appendSecureLine, readSecureLines } from "../security/secureFiles.js";

export function useMailOutbox() {
  return process.env.CIME_MAIL_MODE === "outbox";
}

export function accountMailConfigured() {
  return Boolean(process.env.SMTP_URL) || useMailOutbox();
}

export async function sendAccountMail(email, purpose, url, dataDir) {
  const subject =
    purpose === "verify"
      ? "Verify your CIME account"
      : "Reset your CIME password";
  const text = `${subject}\n\n${url}\n\nIf you did not request this, you can ignore this email.`;
  if (process.env.SMTP_URL && !useMailOutbox()) {
    const transport = nodemailer.createTransport(process.env.SMTP_URL);
    await transport.sendMail({
      from: process.env.MAIL_FROM || "CIME <noreply@example.com>",
      to: email,
      subject,
      text,
    });
    return {};
  }
  if (process.env.NODE_ENV === "production" && !useMailOutbox())
    throw new Error("Production requires SMTP_URL or CIME_MAIL_MODE=outbox");
  // Links carry account tokens and the recipient address: one encrypted record per line.
  appendSecureLine(outboxPath(dataDir), JSON.stringify({ email, purpose, url, created_at: new Date().toISOString() }));
  // Production links stay in the private server outbox, never in API responses.
  return process.env.NODE_ENV === "production"
    ? {}
    : { developmentActionUrl: url };
}

export function outboxPath(dataDir) {
  return path.join(dataDir, "mail", "outbox.jsonl");
}

export function readOutbox(dataDir) {
  return readSecureLines(outboxPath(dataDir)).map((line) => JSON.parse(line));
}
