// GitHub App auth — zero dependency (node:crypto). Signs an App JWT (RS256) and exchanges it for
// an installation access token scoped to the App's installation.

import crypto from 'node:crypto';
import { brand } from './config.mjs';

function b64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

// App JWT, valid ~9 min. iss = App ID. iat backdated 60s for clock skew.
export function appJwt(appId, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const data = `${header}.${payload}`;
  const sig = crypto.createSign('RSA-SHA256').update(data).sign(privateKeyPem);
  return `${data}.${b64url(sig)}`;
}

async function ghApp(jwt, path, init = {}) {
  const r = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': brand().userAgent,
      ...(init.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`GH App ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
}

// Resolve the installation that covers `ownerRepo` (the docs repo), then mint a token for it.
// That token can read every repo the App is installed on and write to docs.
export async function installationToken(appId, privateKeyPem, ownerRepo) {
  const jwt = appJwt(appId, privateKeyPem);
  const [owner, repo] = ownerRepo.split('/');
  const inst = await ghApp(jwt, `/repos/${owner}/${repo}/installation`);
  const tok = await ghApp(jwt, `/app/installations/${inst.id}/access_tokens`, { method: 'POST' });
  return tok.token;
}
