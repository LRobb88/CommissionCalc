// One source of truth per product in Dropbox:
//   Proofs/                     the current proof for each product, under the artist's file name
//                               (e.g. TESTJOB1226-TEE_layout.pdf). A new version saves over it.
//   Proofs/Approved/            once the client approves, that same file moves here as APPROVED_<name>.
// No _V2/_V3 copies are kept. Dropbox's own version history still holds earlier versions if needed.

const db = require('./db');
const dropbox = require('./dropbox');
const wf = require('./workflow');

const APPROVED = 'Approved';

// The artist's name without any version tag or APPROVED prefix: "TESTJOB-TEE_layout_v2.pdf" → "TESTJOB-TEE_layout.pdf".
function baseName(name) {
  const m = String(name || 'proof').match(/^(.*?)(\.[A-Za-z0-9]{1,5})?$/);
  const base = (m[1] || 'proof').replace(/^APPROVED[_\s-]+/i, '').replace(/[\s_-]*v\d+$/i, '').trim() || 'proof';
  return `${base}${m[2] || ''}`;
}
const approvedName = (name) => `APPROVED_${baseName(name)}`;

const proofsFolder = (r) => `${r.dropbox_folder || dropbox.jobFolder(r.job_name)}/${dropbox.cfg.proofsSubfolder}`;
const samePath = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();

// Latest version of every product in the request, with whether it's approved.
async function latestVersions(requestId) {
  return db.q(
    `SELECT DISTINCT ON (v.item_id) v.*, r.action FROM proof_versions v JOIN request_items i ON i.id = v.item_id AND i.dropped_at IS NULL
     LEFT JOIN responses r ON r.version_id = v.id
     WHERE v.request_id = $1 ORDER BY v.item_id, v.version DESC`,
    [requestId]
  );
}

// Pick the file name for a new upload covering `itemIds`. Normally the artist's base name,
// so it overwrites the previous version. If another product's current proof already uses that
// exact name, add " (2)" so we never overwrite a different product's live proof.
async function targetName(request, itemIds, uploadedName) {
  const root = proofsFolder(request);
  const want = baseName(uploadedName);
  const others = (await latestVersions(request.id)).filter((v) => !itemIds.includes(v.item_id));
  const otherFiles = others.length
    ? await db.q('SELECT * FROM files WHERE id = ANY($1::int[]) AND replaced_at IS NULL', [others.map((v) => v.file_id)])
    : [];
  const taken = new Set(otherFiles.map((f) => String(dropbox.filePath(f) || '').toLowerCase()));
  let name = want;
  for (let n = 2; taken.has(`${root}/${dropbox.safeName(name)}`.toLowerCase()); n++) {
    name = want.replace(/(\.[A-Za-z0-9]{1,5})?$/, ` (${n})$1`);
  }
  return name;
}

// After a new version is saved for `itemIds`: earlier versions are marked replaced in the app.
// The artist's own files are never deleted. The one exception is a stale APPROVED_ file in
// Proofs/Approved — the app made it by renaming, and it no longer matches the current proof.
async function afterNewVersion(request, itemIds, newFile) {
  newFile = await unapprove(request, newFile);
  const latest = await latestVersions(request.id);
  const stillLive = new Set(latest.filter((v) => !itemIds.includes(v.item_id)).map((v) => v.file_id));
  const older = await db.q(
    `SELECT DISTINCT f.* FROM proof_versions v JOIN files f ON f.id IN (v.file_id, v.approved_file_id)
     WHERE v.item_id = ANY($1::int[]) AND f.id <> $2 AND f.replaced_at IS NULL`,
    [itemIds, newFile.id]
  );
  for (const f of older) {
    if (stillLive.has(f.id)) continue;
    try {
      const p = dropbox.filePath(f) || '';
      const isApprovedCopy = /\/approved\/approved_[^/]*$/i.test(p);
      if (isApprovedCopy && !samePath(p, dropbox.filePath(newFile))) await dropbox.remove(f);
    } catch (e) {
      console.error('Could not remove replaced proof', f.id, e.message);
    }
    await db.q('UPDATE files SET replaced_at = now() WHERE id = $1', [f.id]);
  }
  await settleApproved(request);
}

// Move every current proof file whose products are all approved into Proofs/Approved/APPROVED_<name>
// (replacing any older APPROVED file of the same name). Runs after approvals and new uploads, so a
// file shared by several products moves once the last of them is approved (or moves on to a new version).
async function settleApproved(request) {
  const latest = await latestVersions(request.id);
  const byFile = new Map();
  latest.forEach((v) => byFile.set(v.file_id, [...(byFile.get(v.file_id) || []), v]));
  const folder = `${proofsFolder(request)}/${APPROVED}`;
  for (const [fileId, versions] of byFile) {
    if (versions.some((v) => v.action !== 'approved')) continue;
    const file = await db.one('SELECT * FROM files WHERE id = $1', [fileId]);
    if (!file || file.replaced_at) continue;
    const current = dropbox.filePath(file) || '';
    const name = approvedName(file.name);
    const target = `${folder}/${dropbox.safeName(name)}`;
    try {
      if (!samePath(current, target) && (current || file.link_url)) {
        await dropbox.ensureFolder(folder);
        await dropbox.removePath(target);
        const loc = await dropbox.relocate(file, folder, name, current ? 'move' : 'copy');
        await db.q('UPDATE files SET dropbox_path = $2, local_path = $3, name = $4, pre_approval_path = $5 WHERE id = $1',
          [file.id, loc.dropbox_path || null, loc.local_path || null, name, current || null]);
      }
      await db.q('UPDATE proof_versions SET approved_file_id = $2 WHERE id = ANY($1::int[])', [versions.map((v) => v.id), file.id]);
    } catch (e) {
      console.error('Moving approved proof failed', e.message);
      await wf.log(request.id, { actor: 'System', kind: 'system', body: `Couldn't move the approved proof into Proofs/Approved: ${e.message}` });
    }
  }
}
const onApproved = (request) => settleApproved(request);

// A revision of an approved proof: the artist's link now follows the file into Proofs/Approved as
// APPROVED_<name>. Move it back to where it was saved before approval, under its original name,
// so nothing labelled APPROVED is ever an unapproved proof.
async function unapprove(request, file) {
  const p = dropbox.filePath(file) || '';
  if (!/\/approved\/approved_[^/]*$/i.test(p)) return file;
  const prev = await db.one(
    'SELECT pre_approval_path FROM files WHERE lower(dropbox_path) = lower($1) AND pre_approval_path IS NOT NULL ORDER BY id DESC LIMIT 1', [p]);
  const back = prev ? prev.pre_approval_path : `${proofsFolder(request)}/${baseName(file.name)}`;
  try {
    const loc = await dropbox.relocate(file, dropbox.parentOf(back), back.split('/').pop(), 'move');
    const name = (loc.dropbox_path || back).split('/').pop();
    await db.q('UPDATE files SET dropbox_path = $2, name = $3 WHERE id = $1 OR lower(dropbox_path) = lower($4)', [file.id, loc.dropbox_path || back, name, p]);
    await wf.log(request.id, { actor: 'System', kind: 'system', body: `Moved ${name} back out of Proofs/Approved for the new version.` });
    return await db.one('SELECT * FROM files WHERE id = $1', [file.id]);
  } catch (e) {
    console.error('unapprove move failed', e.message);
    return file;
  }
}

module.exports = { baseName, approvedName, targetName, afterNewVersion, onApproved, settleApproved, APPROVED };
