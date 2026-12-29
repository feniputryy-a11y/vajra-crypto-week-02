// Bind-by-receipt helper for predicted-crypto-week-02.
// Dry-run by default: prints the nonce and the exact order that WOULD be
// placed, without any network call.
// Live bind requires ALL of: --live flag, PREDICTED_API_KEY,
// MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE (env only,
// never hardcoded, never committed).
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

// RFC 4648 base32, lowercase, no padding.
export function toLowerBase32(bytes) {
  let out = ''; let buffer = 0; let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += BASE32[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

// Deterministic bind nonce: mf1:<40-char lowercase base32>.
// Re-verify this exact derivation against the official starter at the
// live gate before placing the real bind order (see REVIEW.md).
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`, 'utf8')
    .digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

export function bindOrder(nonce) {
  // Far-below-touch resting BTC-USD limit ($1 vs ~$97k market): in-class
  // symbol for the crypto race, but priced so it can never fill. Its only
  // job is to produce the signed receipt that binds agent <-> submission.
  return {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
}

async function main() {
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-week-02';
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim() || '';
  const agentId = process.env.PREDICTED_AGENT_ID?.trim() || '';
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || '';
  const live = process.argv.includes('--live');
  if (!live) {
    const nonce = accountId && agentId
      ? computeBindNonce(slug, accountId, agentId)
      : 'mf1:<needs MAKEFUN_ACCOUNT_ID and PREDICTED_AGENT_ID>';
    console.log(JSON.stringify({
      mode: 'dry-run', slug, nonce, order: bindOrder(nonce),
      note: 'no network call made; live bind needs --live plus env ids/key',
    }, null, 2));
    return;
  }
  const apiKey = process.env.PREDICTED_API_KEY?.trim() ?? '';
  if (!apiKey || !accountId || !agentId || !handle) {
    throw new Error('--live requires PREDICTED_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE');
  }
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const nonce = computeBindNonce(slug, accountId, agentId);
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(bindOrder(nonce)),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 300)}`);
  const accepted = JSON.parse(body);
  if (!accepted.order || !accepted.receipt) throw new Error('Expected { order, receipt } in response');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
  writeFileSync(outPath, `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
  console.log(`Wrote PREDICTED.json for @${handle} (${nonce}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
