// Forge provider chosen by the environment: FORGE=github (default) | forgejo. The bot core (review, cards,
// digest) works with the provider object and does not know which forge is behind it.
//
//   github  — GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET (as before); GH_TOKEN — for scripts
//             in GitHub Actions (reconcile, digest, effective) instead of the App;
//   forgejo — FORGE_URL (API, e.g. from inside the cluster), FORGE_TOKEN (the bot user's token), FORGE_WEBHOOK_SECRET,
//             BOT_LOGIN (the bot user's login — the bot recognises itself by it), FORGE_PUBLIC_URL (links for humans, optional).

import { createGithubForge } from './github.mjs';
import { createForgejoForge } from './forgejo.mjs';

export const FORGE_KINDS = ['github', 'forgejo'];
const FORGEJO_REQUIRED = ['FORGE_URL', 'FORGE_TOKEN', 'FORGE_WEBHOOK_SECRET', 'BOT_LOGIN'];

export function forgeKind(env = process.env) {
  const kind = (env.FORGE || 'github').trim().toLowerCase();
  if (!FORGE_KINDS.includes(kind)) throw new Error(`FORGE=${env.FORGE}: unknown forge (expected ${FORGE_KINDS.join(' | ')})`);
  return kind;
}

// Pure over env (except the provider's own network calls). A missing required Forgejo variable is an error
// at startup, not a silent bot.
export function createForge(env = process.env) {
  if (forgeKind(env) === 'github') {
    return createGithubForge({
      appId: env.GITHUB_APP_ID,
      appKey: (env.GITHUB_APP_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
      staticToken: env.GH_TOKEN || null,
      webhookSecret: env.GITHUB_WEBHOOK_SECRET || null,
    });
  }
  const missing = FORGEJO_REQUIRED.filter((k) => !env[k]);
  if (missing.length) throw new Error(`FORGE=forgejo: not set: ${missing.join(', ')}`);
  return createForgejoForge({
    url: env.FORGE_URL,
    token: env.FORGE_TOKEN,
    webhookSecret: env.FORGE_WEBHOOK_SECRET,
    botLogin: env.BOT_LOGIN,
    publicUrl: env.FORGE_PUBLIC_URL || null,
  });
}
