/**
 * Sending email with nodemailer.
 *
 * Set these environment variables to turn it on:
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_USER, SMTP_PASS,
 *   MAIL_FROM  (for example: Parag <no-reply@parag.live>)
 *
 * Without them sendMail() throws a clear error instead of failing quietly.
 */
const nodemailer = require("nodemailer");

let transporter = null;

function mailConfigured() {
  return Boolean(
    process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
  );
}

function getTransporter() {
  if (!mailConfigured()) {
    const error = new Error("Email is not set up (SMTP_* variables are missing).");
    error.code = "MAIL_NOT_CONFIGURED";
    throw error;
  }
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT) || 587;
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
}

async function sendMail({ to, subject, text, html }) {
  const from = process.env.MAIL_FROM || process.env.SMTP_USER;
  return getTransporter().sendMail({ from, to, subject, text, html });
}

module.exports = { sendMail, mailConfigured };
