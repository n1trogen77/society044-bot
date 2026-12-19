'use strict';

const crypto = require('node:crypto');
const { getOne } = require('./db');

function validUid(uid) {
  return typeof uid === 'string' && /^\d{8,9}$/.test(uid);
}

function enabled() {
  return /^[a-zA-Z0-9_-]{32,128}$/.test(process.env.PO_POSTBACK_SECRET || '');
}

async function linkTag(id) {
  if (!enabled()) return null;
  const row = await getOne(`
    INSERT INTO partner_link_tags (tg_user_id, tag) VALUES ($1,$2)
    ON CONFLICT (tg_user_id) DO UPDATE SET tg_user_id=EXCLUDED.tg_user_id
    RETURNING tag
  `, [String(id), crypto.randomBytes(16).toString('hex')]);
  return row.tag;
}

function trackedLink(link, tag) {
  if (!tag || !link) return link;
  const url = new URL(link);
  if (url.searchParams.has('sub_id1')) return link;
  url.searchParams.set('sub_id1', tag);
  return url.href;
}

function cents(value) {
  if (typeof value !== 'string' || !/^\d{1,9}(?:\.\d{1,2}0*)?$/.test(value)) return 0;
  const [whole, fraction=''] = value.split('.');
  return Number(whole)*100 + Number((fraction+'00').slice(0,2));
}

// Registration is evidence of attribution only. Never count it as a deposit.
// A shared secret is a bearer credential. Keep the entire callback URL private.
function endpoint(onCredit) {
  return async (req, res) => {
    if (!enabled() || req.method !== 'GET') return res.sendStatus(404);
    const {key,uid,tag,usd,event} = req.query;
    const secret=Buffer.from(process.env.PO_POSTBACK_SECRET);
    if (typeof key !== 'string' || Buffer.byteLength(key)!==secret.length ||
        !crypto.timingSafeEqual(Buffer.from(key),secret)) return res.sendStatus(403);
    const registration = event === 'registration';
    const amount=cents(usd);
    if (!validUid(uid) || (registration ? usd !== undefined :
        !['first','repeat'].includes(event) || !amount)) return res.sendStatus(400);
    try {
      // Only a missing macro can take this path. Never reinterpret a different
      // real tag (or duplicate query parameters) as an untagged payment.
      if (!registration && (tag === undefined || tag === '' || tag === '{SUB_ID1}')) {
        const legacy = await getOne(`
          UPDATE partner_legacy_referrals
          SET untagged_cents=GREATEST(COALESCE(untagged_cents,0),$2)
          WHERE po_uid=$1 RETURNING verified_tg_id
        `, [uid,amount]);
        if (!legacy) return res.sendStatus(204);
        if (legacy.verified_tg_id) await onCredit(uid,legacy.verified_tg_id);
        return res.status(200).send('OK');
      }
      if (typeof tag!=='string' || !/^[0-9a-f]{32}$/.test(tag)) return res.sendStatus(204);
      if (registration) {
        await getOne(`
          INSERT INTO partner_registrations (po_uid,tag)
          SELECT $1, tag FROM partner_link_tags WHERE tag=$2
          ON CONFLICT (po_uid) DO NOTHING RETURNING po_uid
        `, [uid,tag]);
        return res.status(200).send('OK');
      }
      // Max rather than sum makes duplicated and reordered events harmless.
      const saved=await getOne(`
        INSERT INTO partner_credits (po_uid,tag,largest_usd_cents)
        SELECT $1, tag, $3 FROM partner_link_tags WHERE tag=$2
        ON CONFLICT (po_uid) DO UPDATE SET largest_usd_cents =
          GREATEST(partner_credits.largest_usd_cents, EXCLUDED.largest_usd_cents)
        WHERE partner_credits.tag=EXCLUDED.tag RETURNING po_uid
      `,[uid,tag,amount]);
      if (saved) await onCredit(uid);
      return res.status(200).send('OK');
    } catch {
      console.error('[Partner] Event processing failed');
      return res.sendStatus(503);
    }
  };
}

module.exports={enabled,linkTag,trackedLink,endpoint,validUid};
