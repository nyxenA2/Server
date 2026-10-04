'use strict';
// Outgoing e-mail (verification / reset / Discord link codes).
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { DEBUG_CODES } = require('./config');

const mailer = nodemailer.createTransport({
  host:   process.env.SMTP_HOST,
  port:   Number(process.env.SMTP_PORT) || 587,
  secure: false,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});

function generate6() {

  return String(crypto.randomInt(100000, 1000000));
}

async function sendMail(to, subject, text) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    if (DEBUG_CODES) {
      console.log(`[MAIL] SMTP не настроен. Письмо НЕ отправлено.\nTO: ${to}\nSUBJECT: ${subject}\nBODY:\n${text}`);
    } else {
      console.warn(`[MAIL] SMTP не настроен — письмо к ${to} не отправлено`);
    }
    return;
  }
  await mailer.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to, subject, text,
  });
}

module.exports = { mailer, generate6, sendMail };
