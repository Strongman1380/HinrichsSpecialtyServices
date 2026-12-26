const { createHash, randomBytes } = require('node:crypto');

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const createToken = () => randomBytes(32).toString('base64url');
const hashToken = value => createHash('sha256').update(value).digest('hex');

function stripeAmountDue(invoice) {
  const amount = Math.round(Number(invoice?.balanceDue) * 100);
  return Number.isSafeInteger(amount) && amount >= 50 && amount <= 99_999_999 ? amount : 0;
}

function invoicePaymentOrigin(value, emulator = false) {
  if (!value) return '';
  try {
    const url = new URL(value);
    const local = emulator && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((!local && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return '';
    return url.origin;
  } catch { return ''; }
}

const publishedOrigin = (env = process.env) => invoicePaymentOrigin(env.INVOICE_PAYMENT_ORIGIN, env.FUNCTIONS_EMULATOR === 'true');
module.exports = { createToken, tokenPattern, hashToken, invoicePaymentOrigin, publishedOrigin, stripeAmountDue };
