// Shared by the forge providers: webhook HMAC check and the bot test.

import crypto from 'node:crypto';

// HMAC-SHA256 of the body over the exact bytes. GitHub sends the signature with a `sha256=` prefix, Forgejo as bare hex.
export function verifyHmac(secret, raw, sig, prefix = '') {
  if (!sig || !secret) return false;
  const expected = prefix + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

// Is the author a bot: on GitHub — type Bot or the [bot] suffix; Forgejo has neither, so the bot's login is
// set explicitly (BOT_LOGIN → review.botLogin). Used for the loop guard, dedup by commit_id and thread attribution.
export const isBotUser = (type, login, botLogin) =>
  type === 'Bot' || (!!login && (login.endsWith('[bot]') || (!!botLogin && login === botLogin)));
