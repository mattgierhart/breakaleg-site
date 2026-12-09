// @implements BR-037, FEA-061: what a director can do to their own shows. Shared by the portal API and tools/castpack.mjs.

import { displayCode } from '../code.js';
import { checkScript, ScriptError } from './script.js';
import { putShow, statusOf } from './store.js';

export const SITE = 'https://break-a-leg.app';
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // KV values hold up to 25 MiB
export const MAX_UPLOAD_FILES = 40;

const ALLOWED = [
  { type: 'application/pdf', ext: ['pdf'], kind: 'pdf' },
  { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: ['docx'], kind: 'word' },
  { type: 'application/msword', ext: ['doc'], kind: 'word' },
  { type: 'image/jpeg', ext: ['jpg', 'jpeg'], kind: 'photo' },
  { type: 'image/png', ext: ['png'], kind: 'photo' },
  { type: 'image/heic', ext: ['heic'], kind: 'photo' },
];

export function kindOf(name, type) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  const hit = ALLOWED.find((a) => a.type === type) || ALLOWED.find((a) => a.ext.includes(ext));
  return hit ? hit.kind : null;
}

async function storedLineage(kv, show) {
  if (show.lineageID) return show.lineageID;
  const text = await kv.get(`script:${show.id}`);
  if (!text) return null;
  try { const f = JSON.parse(text); return f.lineageID || (f.history && f.history.asPrinted && f.history.asPrinted.id) || null; } catch { return null; }
}

/**
 * Publishes a .breakaleg script to a show. First script: the show goes live. Later: only the same script
 * (same lineageID) is accepted, and families get it as "Director's changes" (ScriptFile.merge in the app).
 */
export async function publishScript(kv, show, text, { now = new Date(), allowNewDraft = false } = {}) {
  const checked = checkScript(text);
  const current = await storedLineage(kv, show);
  if (current && current !== checked.lineageID && !allowNewDraft) {
    throw new ScriptError('new_draft', 'This is a different script from the one your cast has. Make changes to your current script in the app and upload that file, or upload the new draft as a PDF and we will set it up.');
  }
  await kv.put(`script:${show.id}`, checked.text);
  const next = {
    ...show,
    version: (Number.isInteger(show.version) ? show.version : 0) + 1,
    status: 'live', lineageID: checked.lineageID, characters: checked.characters, scenes: checked.scenes,
    updatedAt: now.toISOString(), scriptAt: now.toISOString(),
  };
  if (!next.name || next.name === 'New show') next.name = checked.title || next.name;
  await putShow(kv, next);
  return next;
}

export async function downloads(kv, showId) {
  const n = parseInt((await kv.get(`count:${showId}`)) ?? '0', 10);
  return Number.isFinite(n) ? n : 0;
}

/** What the portal shows for one show. Never includes the script or other directors' data. */
export async function summary(kv, show, now = new Date()) {
  return {
    id: show.id, name: show.name || '', partner: show.partner || '', code: displayCode(show.code),
    link: `${SITE}/show/${show.code}`, status: statusOf(show, now), version: show.version || 0,
    updatedAt: show.updatedAt || show.createdAt || null, scriptAt: show.scriptAt || show.updatedAt || null, endsAt: show.endsAt || null, offBook: show.offBook || '',
    characters: show.characters ?? null, scenes: show.scenes ?? null, downloads: await downloads(kv, show.id),
    uploads: (show.uploads || []).map((u) => ({ name: u.name, kind: u.kind, size: u.size, at: u.at })),
  };
}

/** Adds PDF, Word or photo files to the set-up queue. files: [{ name, type, bytes: ArrayBuffer }] */
export async function queueUploads(kv, show, files, { now = new Date(), byEmail = '' } = {}) {
  if (!files.length) throw new ScriptError('no_files', 'Choose a PDF or Word file, or photos of the pages.');
  const existing = show.uploads || [];
  if (existing.length + files.length > MAX_UPLOAD_FILES) throw new ScriptError('too_many', `Up to ${MAX_UPLOAD_FILES} files for one show.`);
  const added = [];
  let n = existing.reduce((m, u) => Math.max(m, u.n || 0), 0);
  for (const f of files) {
    const kind = kindOf(f.name, f.type);
    if (!kind) throw new ScriptError('bad_type', `${f.name} is not a PDF, Word file or photo.`);
    if (f.bytes.byteLength > MAX_UPLOAD_BYTES) throw new ScriptError('too_big', `${f.name} is over 20 MB. Save a smaller PDF, or upload pages as photos.`);
    if (f.bytes.byteLength === 0) throw new ScriptError('empty', `${f.name} is empty.`);
    n += 1;
    await kv.put(`upload:${show.id}:${n}`, f.bytes);
    added.push({ n, name: String(f.name).slice(0, 120), type: f.type || '', kind, size: f.bytes.byteLength, at: now.toISOString() });
  }
  const next = { ...show, uploads: [...existing, ...added], updatedAt: now.toISOString() };
  if (!next.status || next.status === 'awaiting_script') next.status = 'setting_up';
  await putShow(kv, next);
  await kv.put(`queue:${show.id}`, JSON.stringify({ showId: show.id, name: next.name, ownerEmail: next.ownerEmail || byEmail, files: next.uploads, at: now.toISOString() }));
  await addToQueueIndex(kv, show.id);
  return { show: next, added };
}

export async function addToQueueIndex(kv, showId) {
  let list = [];
  try { list = JSON.parse((await kv.get('queue-index')) || '[]'); } catch { list = []; }
  if (!list.includes(showId)) list.push(showId);
  await kv.put('queue-index', JSON.stringify(list));
}

export async function clearQueue(kv, show) {
  for (const u of show.uploads || []) { try { await kv.delete(`upload:${show.id}:${u.n}`); } catch { /* best effort */ } }
  try { await kv.delete(`queue:${show.id}`); } catch { /* best effort */ }
  let list = [];
  try { list = JSON.parse((await kv.get('queue-index')) || '[]'); } catch { list = []; }
  await kv.put('queue-index', JSON.stringify(list.filter((x) => x !== show.id)));
  const next = { ...show, uploads: [] };
  await putShow(kv, next);
  return next;
}

/** Name, group and end date: the only show details a director edits by hand. */
export async function editShow(kv, show, { name, partner, endsOn }, { now = new Date() } = {}) {
  const next = { ...show };
  if (typeof name === 'string' && name.trim()) next.name = name.trim().slice(0, 120);
  if (typeof partner === 'string') next.partner = partner.trim().slice(0, 120);
  if (endsOn === null || endsOn === '') next.endsAt = null;
  else if (typeof endsOn === 'string') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(endsOn) || !Number.isFinite(Date.parse(`${endsOn}T00:00:00Z`))) throw new ScriptError('bad_date', 'Use a date like 2027-03-16.');
    // Families in the US: keep the code working through the whole day, Hawaii included (UTC-10).
    next.endsAt = new Date(Date.parse(`${endsOn}T23:59:59Z`) + 10 * 3600 * 1000).toISOString();
  }
  next.updatedAt = now.toISOString();
  await putShow(kv, next);
  return next;
}
