'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const v8 = require('v8');
const lzbase62 = require('lzbase62');
const archiver = require('archiver');
const msgpack = require('msgpack-lite');
const zlib = require('zlib');
const { WebSocketServer } = require('./signaling-server/node_modules/ws');

try { require('dotenv').config({ path: path.join(__dirname, '.env') }); } catch (_) {}
const PORT = Number(process.env.PORT || 12081);
const WEB_ROOT = path.join(__dirname, 'dist', 'udonarium-lycoris');
const DATA_ROOT = path.join(__dirname, 'data', 'rooms');
const MEDIA_ROOT = path.join(__dirname, 'data', 'media');
const MEDIA_AUDIT_LOG = path.join(__dirname, 'data', 'media-audit.log');
// Central relay mode sends room snapshots through WebSocket.
// Large rooms can exceed 1MB even without media, so keep this safely above
// typical room JSON size. Override with MAX_SIGNAL_BYTES when needed.
const MAX_SIGNAL_BYTES = readPositiveSafeIntegerEnv('MAX_SIGNAL_BYTES', 64 * 1024 * 1024);
const MAX_MEDIA_BYTES = Number(process.env.MAX_MEDIA_BYTES || 100 * 1024 * 1024);
const MAX_MODEL_BYTES = readPositiveSafeIntegerEnv('MAX_MODEL_BYTES', 150 * 1024 * 1024);
const MAX_MEDIA_BUNDLE_ITEMS = 4096;
const MAX_MEDIA_BUNDLE_BODY_BYTES = 512 * 1024;
const MAX_MEDIA_BUNDLE_TOTAL_BYTES = readPositiveSafeIntegerEnv('MEDIA_BUNDLE_MAX_TOTAL_BYTES', 192 * 1024 * 1024);
const HEARTBEAT_MS = 30000;
const SAVE_DEBOUNCE_MS = Number(process.env.ROOM_SAVE_DEBOUNCE_MS || 3000);
const SAVE_MAX_DEBOUNCE_MS = Number(process.env.ROOM_SAVE_MAX_DEBOUNCE_MS || 15000);
const EMPTY_ROOM_LOBBY_MS = Number(process.env.EMPTY_ROOM_LOBBY_MS || 5 * 60 * 1000);
const ROOM_GC_MS = Number(process.env.ROOM_GC_MS || 24 * 60 * 60 * 1000);
const ROOM_GC_INTERVAL_MS = Number(process.env.ROOM_GC_INTERVAL_MS || 60 * 60 * 1000);
const MEDIA_GC_MS = Number(process.env.MEDIA_GC_MS || 90 * 24 * 60 * 60 * 1000);
const MEDIA_GC_INTERVAL_MS = Number(process.env.MEDIA_GC_INTERVAL_MS || ROOM_GC_INTERVAL_MS);
const MEDIA_MAX_TOTAL_BYTES = Number(process.env.MEDIA_MAX_TOTAL_BYTES || 20 * 1024 * 1024 * 1024);
const MAX_ROOM_EVENTS = Number(process.env.MAX_ROOM_EVENTS || 5000);
const EVENTS_SNAPSHOT_THRESHOLD = Number(process.env.EVENTS_SNAPSHOT_THRESHOLD || 500);
const MIN_SNAPSHOT_SAVE_INTERVAL_MS = Number(process.env.MIN_SNAPSHOT_SAVE_INTERVAL_MS || 30000);
const MIN_SNAPSHOT_EVENT_ADVANCE = Number(process.env.MIN_SNAPSHOT_EVENT_ADVANCE || 200);
// The figures of /api/status that need every room and the whole media folder are gathered in the background
// this often. The request itself reads them: with rooms carried by the server, walking the store on every
// request took seconds of the one thread, and every open tab asks every half minute.
const STATUS_MEDIA_REFRESH_MS = Number(process.env.STATUS_MEDIA_REFRESH_MS || 30 * 1000);
// Media files are read this many at a time between yields, so that a cleanup does not stop the server.
const MEDIA_SCAN_BATCH = Math.max(1, Number(process.env.MEDIA_SCAN_BATCH || 200));
const MAX_ROOM_TOMBSTONES = Number(process.env.MAX_ROOM_TOMBSTONES || 100000);
// Chat messages that a client makes for itself about its own connections.
const PERSONAL_NOTICE_TAG = 'DiceBot to-pl-system-message';
const DEV_ADMIN_TOKEN = process.env.DEV_ADMIN_TOKEN || '';
// When events since last snapshot exceed this, server requests snapshot save from clients
const ROOM_ID_PATTERN = /^(\w{6})(\w{3})(\w*)-(\w*)/i;
const MEDIA_HASH_PATTERN = /\b[a-f0-9]{64}\b/ig;

function readPositiveSafeIntegerEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (Number.isSafeInteger(value) && value > 0) return value;
  console.warn(`[config] ignoring invalid ${name}=${JSON.stringify(raw)}`);
  return fallback;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
};

const peers = new Map(); // peerId -> WebSocket
const roomStates = new Map(); // roomKey -> { roomKey, seq, events, updatedAt, saveTimer }
const devClientSessions = new Map(); // sessionId -> { sessionId, peerId, roomKey, ip, updatedAt }
let developerAnnouncements = [];
let developerAnnouncementSeq = 0;
const developerJoinTokens = new Map(); // token -> { roomId, roomName, digestPassword, roomChannelName, roomKey, expiresAt }
const developerDeletedRooms = new Map(); // roomKey -> expiresAt

let stats = {
  startedAt: new Date().toISOString(),
  connectionsTotal: 0,
  relayedSignals: 0,
  relayedDataMessages: 0,
  replayedDataMessages: 0,
  savedRooms: 0,
  savedMedia: 0,
  deletedMedia: 0,
  rejectedSignals: 0,
};

fs.mkdirSync(DATA_ROOT, { recursive: true });
fs.mkdirSync(path.dirname(MEDIA_AUDIT_LOG), { recursive: true });
fs.mkdirSync(path.join(MEDIA_ROOT, 'image'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_ROOT, 'audio'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_ROOT, 'model'), { recursive: true });
loadRoomStates();
stats.savedMedia = countSavedMedia();

function getRoomKey(peerId) {
  const match = ROOM_ID_PATTERN.exec(String(peerId || ''));
  return match ? `room:${match[2]}:${match[3]}:${match[4] || ''}` : 'lobby';
}

function getRoomKeyFromRoomInfo(roomId, roomName, digestPassword) {
  if (!roomId) return 'lobby';
  return `room:${roomId}:${lzbase62.compress(String(roomName || ''))}:${digestPassword || ''}`;
}

function getRequestOrigin(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

function roomFile(roomKey) {
  const safe = Buffer.from(roomKey).toString('base64url');
  return path.join(DATA_ROOT, `${safe}.json`);
}

function loadRoomStates() {
  for (const name of fs.readdirSync(DATA_ROOT)) {
    if (!name.endsWith('.json')) continue;
    try {
      const room = JSON.parse(fs.readFileSync(path.join(DATA_ROOT, name), 'utf8'));
      if (!room || !room.roomKey || !Array.isArray(room.events)) continue;
      room.saveTimer = null;
      roomStates.set(room.roomKey, room);
    } catch (error) {
      console.warn('[storage] failed to load room file', name, error.message);
    }
  }
  stats.savedRooms = roomStates.size;
}

function getRoomState(roomKey) {
  if (!roomStates.has(roomKey)) {
    roomStates.set(roomKey, { roomKey, seq: 0, snapshotSeq: 0, snapshot: null, events: [], updatedAt: new Date().toISOString(), lastEmptyAt: null, saveTimer: null, firstDirtyAt: 0, tombstones: {}, parentOf: {}, childrenOf: {} });
    stats.savedRooms = roomStates.size;
  }
  const room = roomStates.get(roomKey);
  if (room.snapshotSeq == null) room.snapshotSeq = 0;
  if (!Array.isArray(room.events)) room.events = [];
  if (room.updatedAt == null) room.updatedAt = new Date().toISOString();
  if (room.lastEmptyAt === undefined) room.lastEmptyAt = null;
  // Deletions that must outlive the event log (see noteRoomEvents) and the latest parent links seen in
  // updates, to cascade a deletion to everything that was created under it.
  if (!room.tombstones || typeof room.tombstones !== 'object' || Array.isArray(room.tombstones)) room.tombstones = {};
  if (!room.parentOf || typeof room.parentOf !== 'object' || Array.isArray(room.parentOf)) room.parentOf = {};
  if (!room.childrenOf || typeof room.childrenOf !== 'object' || Array.isArray(room.childrenOf)) room.childrenOf = {};
  return room;
}

function saveRoomStateSoon(roomKey) {
  const room = roomStates.get(roomKey);
  if (!room || roomKey === 'lobby') return;
  const now = Date.now();
  if (!room.firstDirtyAt) room.firstDirtyAt = now;
  if (now - room.firstDirtyAt >= SAVE_MAX_DEBOUNCE_MS) {
    if (room.saveTimer) clearTimeout(room.saveTimer);
    saveRoomState(roomKey);
    return;
  }
  if (room.saveTimer) clearTimeout(room.saveTimer);
  room.saveTimer = setTimeout(() => saveRoomState(roomKey), SAVE_DEBOUNCE_MS);
  room.saveTimer.unref?.();
}

function saveRoomState(roomKey, touchUpdatedAt = true, atOnce = false) {
  const room = roomStates.get(roomKey);
  if (!room || roomKey === 'lobby') return;
  if (touchUpdatedAt) room.updatedAt = new Date().toISOString();
  const serializable = { roomKey: room.roomKey, seq: room.seq, snapshotSeq: room.snapshotSeq || 0, snapshot: room.snapshot || null, events: room.events, updatedAt: room.updatedAt, lastEmptyAt: room.lastEmptyAt || null, tombstones: room.tombstones || {} };
  if (room.saveTimer) clearTimeout(room.saveTimer);
  room.saveTimer = null;
  room.firstDirtyAt = 0;
  const text = JSON.stringify(serializable);
  // A room that just went empty, and everything on shutdown, is written before the call returns. A write that is
  // still on its way for the same room is then older than this one and is dropped when it lands.
  if (atOnce) {
    room.saveSerial = (room.saveSerial || 0) + 1;
    const file = roomFile(roomKey), tmp = `${file}.${room.saveSerial}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    return;
  }
  // The write goes on off the event loop: a room of several megabytes no longer stops every other request.
  // While one write is in flight the next state is kept and written right after it.
  if (room.writing) {
    room.pendingSave = text;
    return;
  }
  room.writing = true;
  writeRoomFile(room, text);
}

function writeRoomFile(room, text) {
  room.saveSerial = (room.saveSerial || 0) + 1;
  const serial = room.saveSerial, file = roomFile(room.roomKey), tmp = `${file}.${serial}.tmp`;
  fs.promises.writeFile(tmp, text)
    .then(() => (serial === room.saveSerial ? fs.promises.rename(tmp, file) : fs.promises.unlink(tmp).catch(() => {})))
    .catch(error => {
      if (error.code !== 'ENOENT') console.warn('[storage] failed to save a room', room.roomKey, error.message);
    })
    .then(() => {
      if (room.pendingSave != null && roomStates.has(room.roomKey)) {
        const next = room.pendingSave;
        room.pendingSave = null;
        writeRoomFile(room, next);
        return;
      }
      room.writing = false;
    });
}

function appendRoomEvent(roomKey, event) {
  const room = getRoomState(roomKey);
  room.seq++;
  const stored = { seq: room.seq, at: Date.now(), ...event };
  room.events.push(stored);
  if (room.events.length > MAX_ROOM_EVENTS) room.events.splice(0, room.events.length - MAX_ROOM_EVENTS);
  room.updatedAt = new Date().toISOString();

  // Auto-request snapshot when events pile up past threshold
  const snapshotSeq = room.snapshotSeq || 0;
  const uncommitedEvents = room.seq - snapshotSeq;
  if (uncommitedEvents > EVENTS_SNAPSHOT_THRESHOLD) {
    requestSnapshotFromClients(roomKey);
  }

  saveRoomStateSoon(roomKey);
  return stored;
}

function allPeerIds() {
  const livePeerIds = Array.from(peers.keys());
  const liveRoomKeys = new Set(Array.from(peers.values()).map(ws => ws.roomKey).filter(roomKey => roomKey && roomKey !== 'lobby'));
  const now = Date.now();
  const recentEmptyRoomPeerIds = [];

  for (const room of roomStates.values()) {
    const roomKey = room.roomKey;
    if (!roomKey || roomKey === 'lobby' || liveRoomKeys.has(roomKey)) continue;
    if (!room.lastEmptyAt || now - Number(room.lastEmptyAt) > EMPTY_ROOM_LOBBY_MS) continue;
    const peerId = roomKeyToPlaceholderPeerId(roomKey);
    if (peerId) recentEmptyRoomPeerIds.push(peerId);
  }

  return livePeerIds.concat(recentEmptyRoomPeerIds).sort();
}

function roomKeyToPlaceholderPeerId(roomKey) {
  const match = /^room:([^:]+):([^:]*):(.*)$/.exec(roomKey || '');
  if (!match) return null;
  return `000000${match[1]}${match[2]}-${match[3] || ''}`;
}

const isServerCarried = ws => ws.readyState === ws.OPEN && ws.transport !== 'p2p';

function requestSnapshotFromClients(roomKey) {
  // Throttle: only request once per 5 seconds per room
  const room = getRoomState(roomKey);
  if (room._lastSnapshotRequestAt && Date.now() - room._lastSnapshotRequestAt < 5000) return;
  room._lastSnapshotRequestAt = Date.now();
  console.log(`[relay] requesting snapshot save room=${roomKey} seq=${room.seq} snapshotSeq=${room.snapshotSeq || 0} eventsBehind=${room.seq - (room.snapshotSeq || 0)}`);
  // Ask one most-up-to-date connected client. Asking everyone causes multiple huge
  // snapshot uploads and then repeated processing under load.
  let bestTarget = null;
  for (const target of peers.values()) {
    if (target.roomKey !== roomKey || !isServerCarried(target)) continue;
    if (!bestTarget || Number(target.lastSeq || 0) > Number(bestTarget.lastSeq || 0)) bestTarget = target;
  }
  if (bestTarget) send(bestTarget, { type: 'snapshot-save-request', roomKey, seq: room.seq });
}

function activePeerCountInRoom(roomKey) {
  let count = 0;
  for (const peer of peers.values()) if (peer.roomKey === roomKey) count++;
  return count;
}

function markRoomEmptyIfNeeded(roomKey) {
  if (!roomKey || roomKey === 'lobby' || activePeerCountInRoom(roomKey) > 0) return;
  // A room that a developer deleted is not brought back by its last member's socket closing after that.
  if (developerDeletedRooms.has(roomKey)) {
    const deleted = roomStates.get(roomKey);
    if (deleted && deleted.saveTimer) clearTimeout(deleted.saveTimer);
    roomStates.delete(roomKey);
    try { fs.unlinkSync(roomFile(roomKey)); } catch (error) { if (error.code !== 'ENOENT') console.warn('[storage] failed to remove a deleted room', roomKey, error.message); }
    stats.savedRooms = roomStates.size;
    return;
  }
  const room = getRoomState(roomKey);
  room.lastEmptyAt = Date.now();
  saveRoomState(roomKey, false, true);
}

function cleanupOldRooms() {
  const now = Date.now();
  for (const [roomKey, room] of roomStates.entries()) {
    if (!roomKey || roomKey === 'lobby' || activePeerCountInRoom(roomKey) > 0) continue;
    const updatedAtMs = Date.parse(room.updatedAt || '');
    if (!Number.isFinite(updatedAtMs) || now - updatedAtMs <= ROOM_GC_MS) continue;

    if (room.saveTimer) clearTimeout(room.saveTimer);
    roomStates.delete(roomKey);
    try {
      fs.unlinkSync(roomFile(roomKey));
      console.log(`[storage] deleted stale room=${roomKey}`);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[storage] failed to delete stale room', roomKey, error.message);
    }
  }
  stats.savedRooms = roomStates.size;
}

// Media identifiers sit in a room's snapshot as plain text; the event log keeps them inside packed binary data,
// where nothing could read them before either. A room is walked once per snapshot and the walk is kept, so a
// refresh only walks the rooms whose snapshot changed.
const roomMediaHashes = new Map();

function walkMediaIdentifiers(value, found) {
  const stack = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === 'string') {
      MEDIA_HASH_PATTERN.lastIndex = 0;
      let match;
      while ((match = MEDIA_HASH_PATTERN.exec(item))) found.add(match[0].toLowerCase());
    } else if (item && typeof item === 'object') {
      for (const child of Object.values(item)) if (child != null) stack.push(child);
    }
  }
}

// Everything in the snapshot except the objects is walked at once; the objects are walked step at a time by the returned function.
function mediaIdentifiersOfRoom(room, step) {
  const snapshot = room.snapshot, data = (snapshot && snapshot.data) || {};
  const objects = Array.isArray(data.objects) ? data.objects : [];
  const found = new Set();
  walkMediaIdentifiers({ at: snapshot && snapshot.at, from: snapshot && snapshot.from, data: { ...data, objects: [] } }, found);
  return {
    snapshot,
    objects,
    found,
    walk: from => {
      for (let index = from; index < Math.min(objects.length, from + step); index++) walkMediaIdentifiers(objects[index], found);
    },
  };
}

function collectReferencedMediaHashes() {
  const hashes = new Set();
  for (const [roomKey, room] of roomStates.entries()) {
    if (!room || roomKey === 'lobby' || !room.snapshot) continue;
    let held = roomMediaHashes.get(roomKey);
    if (!held || held.snapshot !== room.snapshot) {
      const { snapshot, objects, found, walk } = mediaIdentifiersOfRoom(room, Number.MAX_SAFE_INTEGER);
      walk(0);
      held = { snapshot, hashes: found };
      roomMediaHashes.set(roomKey, held);
    }
    for (const hash of held.hashes) hashes.add(hash);
  }
  for (const roomKey of Array.from(roomMediaHashes.keys())) {
    const room = roomStates.get(roomKey);
    if (!room || !room.snapshot) roomMediaHashes.delete(roomKey);
  }
  return hashes;
}

// The same walk for the refresh in the background, a slice of the objects at a time.
async function collectReferencedMediaHashesInSteps() {
  const hashes = new Set();
  for (const [roomKey, room] of Array.from(roomStates.entries())) {
    if (!room || roomKey === 'lobby' || !room.snapshot) continue;
    let held = roomMediaHashes.get(roomKey);
    if (!held || held.snapshot !== room.snapshot) {
      const { snapshot, objects, found, walk } = mediaIdentifiersOfRoom(room, MEDIA_SCAN_BATCH);
      for (let from = 0; from < objects.length; from += MEDIA_SCAN_BATCH) {
        walk(from);
        await new Promise(resolve => setImmediate(resolve));
      }
      // The snapshot may have been replaced while the walk yielded. What was walked is kept under the snapshot
      // it came from, and the newer one is walked the next time.
      if (roomStates.get(roomKey) === room) {
        held = { snapshot, hashes: found };
        roomMediaHashes.set(roomKey, held);
      } else {
        held = null;
      }
    }
    if (held) for (const hash of held.hashes) hashes.add(hash);
  }
  return hashes;
}

async function countSavedMediaInSteps() {
  let count = 0;
  for (const kind of ['image', 'audio', 'model']) {
    try {
      for (const name of await fs.promises.readdir(path.join(MEDIA_ROOT, kind))) if (/^[a-f0-9]{64}$/i.test(name)) count++;
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[media-gc] failed to count media', kind, error.message);
    }
  }
  return count;
}

const mediaFigures = { referenced: null, saved: null, at: 0 };
let mediaFiguresRefreshing = false;
async function refreshMediaFigures() {
  if (mediaFiguresRefreshing) return;
  mediaFiguresRefreshing = true;
  try {
    const referenced = await collectReferencedMediaHashesInSteps();
    const saved = await countSavedMediaInSteps();
    mediaFigures.referenced = referenced.size;
    mediaFigures.saved = saved;
    mediaFigures.at = Date.now();
  } catch (error) {
    console.warn('[media-gc] failed to gather the media figures', error.message);
  } finally {
    mediaFiguresRefreshing = false;
  }
}

function countSavedMedia() {
  let count = 0;
  for (const kind of ['image', 'audio', 'model']) {
    const dir = path.join(MEDIA_ROOT, kind);
    try {
      for (const name of fs.readdirSync(dir)) if (/^[a-f0-9]{64}$/i.test(name)) count++;
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[media-gc] failed to count media', kind, error.message);
    }
  }
  return count;
}

function safeReadMediaMeta(kind, hash) {
  try {
    const meta = JSON.parse(fs.readFileSync(mediaMetaPath(kind, hash), 'utf8'));
    return meta && typeof meta === 'object' ? meta : {};
  } catch (_) {
    return {};
  }
}

function appendMediaAudit(action, detail = {}) {
  const entry = { at: new Date().toISOString(), action, ...detail };
  try {
    fs.appendFileSync(MEDIA_AUDIT_LOG, `${JSON.stringify(entry)}\n`);
  } catch (error) {
    console.warn('[media-audit] failed to write log', error.message);
  }
  return entry;
}

function collectMediaReferences() {
  const references = new Map();
  collectReferencedMediaHashes();
  for (const [roomKey, held] of roomMediaHashes.entries()) {
    const room = roomStates.get(roomKey);
    for (const hash of held.hashes) {
      if (!references.has(hash)) references.set(hash, []);
      references.get(hash).push({
        roomKey,
        seq: room.seq || 0,
        snapshotSeq: room.snapshotSeq || 0,
        updatedAt: room.updatedAt || null,
        activePeers: activePeerCountInRoom(roomKey),
      });
    }
  }
  return references;
}

function readMediaAuditLogs(limit = 200, filter = {}) {
  let text = '';
  try {
    text = fs.readFileSync(MEDIA_AUDIT_LOG, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[media-audit] failed to read log', error.message);
    return [];
  }
  const kind = filter.kind || '';
  const hash = filter.hash || '';
  const max = Math.max(1, Math.min(Number(limit) || 200, 1000));
  const lines = text.trim().split('\n').filter(Boolean).slice(-max * 4);
  const logs = [];
  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      if (kind && item.kind !== kind) continue;
      if (hash && item.hash !== hash) continue;
      logs.push(item);
    } catch (_) { }
  }
  return logs.slice(-max).reverse();
}

async function collectMediaEntries() {
  const entries = [];
  const references = collectMediaReferences();
  for (const kind of ['image', 'audio', 'model']) {
    const dir = path.join(MEDIA_ROOT, kind);
    let names = [];
    try {
      names = await fs.promises.readdir(dir);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[media-gc] failed to read media dir', kind, error.message);
      continue;
    }

    let read = 0;
    for (const name of names) {
      if (!/^[a-f0-9]{64}$/i.test(name)) continue;
      // With tens of thousands of files the folder is read in slices, and the server serves in between.
      if (++read % MEDIA_SCAN_BATCH === 0) await new Promise(resolve => setImmediate(resolve));
      const file = path.join(dir, name);
      try {
        const stat = fs.statSync(file);
        const hash = name.toLowerCase();
        const meta = safeReadMediaMeta(kind, hash);
        const refs = references.get(hash) || [];
        entries.push({
          kind,
          hash,
          file,
          metaFile: `${file}.json`,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          atimeMs: stat.atimeMs,
          name: meta.name || hash,
          type: meta.type || '',
          bytes: Number(meta.bytes || stat.size),
          updatedAt: meta.updatedAt || null,
          createdAt: meta.createdAt || meta.updatedAt || null,
          uploadedFrom: meta.uploadedFrom || '',
          userAgent: meta.userAgent || '',
          referenced: refs.length > 0,
          references: refs,
        });
      } catch (error) {
        if (error.code !== 'ENOENT') console.warn('[media-gc] failed to stat media', file, error.message);
      }
    }
  }
  return entries;
}

function deleteMediaEntry(entry, reason) {
  try {
    const meta = safeReadMediaMeta(entry.kind, entry.hash);
    fs.unlinkSync(entry.file);
    fs.rmSync(entry.metaFile, { force: true });
    appendMediaAudit('delete', { kind: entry.kind, hash: entry.hash, reason, name: meta.name || entry.name || entry.hash, bytes: entry.size || meta.bytes || 0 });
    console.log(`[media-gc] deleted ${reason} ${entry.kind} hash=${entry.hash}`);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[media-gc] failed to delete media', entry.file, error.message);
    return false;
  }
}

function cleanupMediaCapacity(entries, referenced) {
  if (!Number.isFinite(MEDIA_MAX_TOTAL_BYTES) || MEDIA_MAX_TOTAL_BYTES <= 0) return 0;
  let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (totalBytes <= MEDIA_MAX_TOTAL_BYTES) return 0;
  let deleted = 0;
  const oldestFirst = entries.slice().sort((a, b) => a.mtimeMs - b.mtimeMs);
  const passes = [
    { reason: 'capacity-unreferenced', allow: entry => !referenced.has(entry.hash) },
    { reason: 'capacity-oldest', allow: () => true },
  ];
  for (const pass of passes) {
    for (const entry of oldestFirst) {
      if (totalBytes <= MEDIA_MAX_TOTAL_BYTES) return deleted;
      if (!pass.allow(entry)) continue;
      if (!fs.existsSync(entry.file)) continue;
      if (deleteMediaEntry(entry, pass.reason)) {
        totalBytes -= entry.size;
        deleted++;
      }
    }
  }
  return deleted;
}

let mediaCleanupRunning = false;
async function cleanupUnreferencedMedia() {
  if (mediaCleanupRunning) return;
  mediaCleanupRunning = true;
  try {
    const referenced = collectReferencedMediaHashes();
    const now = Date.now();
    let deleted = 0;

    const entries = await collectMediaEntries();
    for (const entry of entries) {
      if (referenced.has(entry.hash)) continue;
      const ageMs = now - entry.mtimeMs;
      if (ageMs <= MEDIA_GC_MS) continue;
      if (deleteMediaEntry(entry, 'expired-unreferenced')) deleted++;
    }

    deleted += cleanupMediaCapacity(entries, referenced);

    if (deleted > 0) stats.deletedMedia += deleted;
    stats.savedMedia = countSavedMedia();
    mediaFigures.saved = stats.savedMedia;
  } catch (error) {
    console.warn('[media-gc] failed to clean up media', error && error.message ? error.message : error);
  } finally {
    mediaCleanupRunning = false;
  }
}

// ===== Audio Library API =====
const AUDIO_LIBRARY_ROOT = path.join(__dirname, 'audio-library');
let audioLibraryCache = null;
let audioLibraryCacheTime = 0;
const AUDIO_LIBRARY_CACHE_TTL = 5 * 60 * 1000; // 5分キャッシュ

function buildAudioLibraryIndex() {
  const tracks = [];
  let categories = [];
  try {
    categories = fs.readdirSync(AUDIO_LIBRARY_ROOT, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[audio-library] failed to read root', error.message);
    return { tracks: [] };
  }

  for (const category of categories) {
    const catDir = path.join(AUDIO_LIBRARY_ROOT, category);
    // meta.jsonがあれば読み込む
    let meta = {};
    const metaPath = path.join(catDir, 'meta.json');
    try {
      if (fs.existsSync(metaPath)) {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (Array.isArray(meta)) {
          // 配列形式の場合はオブジェクトに変換
          const obj = {};
          for (const item of meta) {
            if (item.file) obj[item.file] = item;
          }
          meta = obj;
        }
      }
    } catch (error) {
      console.warn('[audio-library] failed to read meta.json', category, error.message);
    }

    // ディレクトリ内の音声ファイルをスキャン
    let files = [];
    try {
      files = fs.readdirSync(catDir).filter(f => /\.(mp3|ogg|wav|m4a|aac|flac)$/i.test(f));
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[audio-library] failed to read category dir', category, error.message);
      continue;
    }

    for (const file of files) {
      const m = meta[file] || {};
      const id = m.id || `${category}-${path.parse(file).name}`;
      const name = m.name || path.parse(file).name;
      const duration = m.duration || null;
      tracks.push({
        id,
        name,
        category: m.category || category,
        url: `/audio-library/${category}/${file}`,
        duration,
      });
    }
  }

  console.log(`[audio-library] index built: ${tracks.length} tracks, ${categories.length} categories`);
  return { tracks };
}

function handleAudioLibraryList(req, res) {
  const now = Date.now();
  if (audioLibraryCache && now - audioLibraryCacheTime < AUDIO_LIBRARY_CACHE_TTL) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    res.end(JSON.stringify(audioLibraryCache));
    return;
  }
  audioLibraryCache = buildAudioLibraryIndex();
  audioLibraryCacheTime = now;
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    res.end(JSON.stringify(audioLibraryCache));
}

function send(ws, message) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function broadcast(message, predicate = () => true) {
  for (const ws of peers.values()) {
    if (ws.readyState === ws.OPEN && predicate(ws)) send(ws, message);
  }
}

function broadcastPeerList() {
  const message = peerListMessage();
  for (const ws of peers.values()) send(ws, message);
}

function unregister(ws) {
  const previousRoomKey = ws.roomKey;
  if (ws.peerId && peers.get(ws.peerId) === ws) {
    peers.delete(ws.peerId);
    ws.peerId = null;
    ws.roomKey = null;
    if (ws.transport !== 'p2p') markRoomEmptyIfNeeded(previousRoomKey);
    broadcastPeerList();
  }
}

// Server communication is the default way to carry a room. A room may be made as a P2P room instead;
// its members then announce themselves here only, so that the lobby lists the room and says how it is carried.
const skyWayConfigured = () =>
  !!(process.env.SKYWAY_APP_ID || process.env.SKYWAY_APPLICATION_ID) && !!(process.env.SKYWAY_SECRET_KEY || process.env.SKYWAY_SECRET);

// A room speaks one way at a time. The members already in it decide for whoever comes next; a room whose
// state this server keeps is carried by server communication.
function roomTransport(roomKey) {
  for (const peer of peers.values()) {
    if (peer.roomKey === roomKey && peer.readyState === peer.OPEN) return peer.transport === 'p2p' ? 'p2p' : 'relay';
  }
  return roomStates.has(roomKey) ? 'relay' : null;
}

function peerListMessage() {
  const transports = {};
  for (const [peerId, peer] of peers) if (peer.transport === 'p2p') transports[peerId] = 'p2p';
  return { type: 'peers', peers: allPeerIds(), transports };
}

function register(ws, id, sinceSeq = 0, mode = 'relay') {
  if (!id || typeof id !== 'string' || id.length > 512) {
    send(ws, { type: 'error', errorType: 'invalid-id', message: 'Peer id is required' });
    return;
  }

  const transport = mode === 'p2p' ? 'p2p' : 'relay';
  const roomKey = getRoomKey(id);
  if (roomKey !== 'lobby') {
    const carried = roomTransport(roomKey);
    if (carried && carried !== transport) {
      send(ws, {
        type: 'error', errorType: 'transport-mismatch', transport: carried,
        message: carried === 'p2p' ? 'このルームはP2P方式で開かれています。' : 'このルームはサーバー通信で開かれています。',
      });
      console.log('[relay] register refused peer=' + id + ' room=' + roomKey + ' asked=' + transport + ' room=' + carried);
      return;
    }
  }

  const existing = peers.get(id);
  if (existing && existing !== ws && existing.readyState === existing.OPEN) existing.close(4000, 'replaced by reconnect');

  unregister(ws);
  ws.peerId = id;
  ws.roomKey = getRoomKey(id);
  ws.lastSeq = Number(sinceSeq || 0);
  ws.transport = transport;
  if (transport !== 'p2p' && ws.roomKey && ws.roomKey !== 'lobby') getRoomState(ws.roomKey).lastEmptyAt = null;
  peers.set(id, ws);
  console.log(`[relay] register peer=${id} room=${ws.roomKey} transport=${transport} since=${ws.lastSeq} peers=${peers.size}`);
  send(ws, { type: 'registered', id, transport, p2pAvailable: skyWayConfigured() });
  if (transport !== 'p2p') sendRoomSnapshot(ws, ws.lastSeq);
  broadcastPeerList();
}

function isPersonalNotice(event) {
  return event?.eventName === 'UPDATE_GAME_OBJECT' && event?.data?.syncData?.attributes?.tag === PERSONAL_NOTICE_TAG;
}

function decodeRelayContainer(container) {
  try {
    let bytes = Buffer.from(container?.data || '', 'base64');
    if (container?.isCompressed) bytes = zlib.gunzipSync(bytes, { maxOutputSize: MAX_SIGNAL_BYTES });
    const events = msgpack.decode(bytes);
    return Array.isArray(events) ? events : [];
  } catch (error) {
    return [];
  }
}

// The latest parent link of every identifier the room has seen, taken from the snapshot when the
// server starts and from updates afterwards.
function indexParents(room, identifier, parent) {
  const previous = room.parentOf[identifier];
  if (previous != null && previous !== parent) room.childrenOf[previous] = (room.childrenOf[previous] || []).filter(id => id !== identifier);
  if (typeof parent === 'string' && parent) {
    const list = room.childrenOf[parent] || (room.childrenOf[parent] = []);
    if (!list.includes(identifier)) list.push(identifier);
    room.parentOf[identifier] = parent;
  } else if (previous != null) {
    delete room.parentOf[identifier];
  }
}

function unindexParents(room, identifier) {
  const parent = room.parentOf[identifier];
  if (parent != null) room.childrenOf[parent] = (room.childrenOf[parent] || []).filter(id => id !== identifier);
  delete room.parentOf[identifier];
}

function descendantsOf(room, identifier) {
  if (!Object.keys(room.parentOf).length) {
    for (const context of room.snapshot?.data?.objects || []) {
      if (context?.identifier) indexParents(room, context.identifier, context.syncData?.parentIdentifier);
    }
  }
  const found = [], pending = [identifier], seen = new Set([identifier]);
  while (pending.length) {
    for (const child of room.childrenOf[pending.pop()] || []) {
      if (seen.has(child)) continue;
      seen.add(child); found.push(child); pending.push(child);
    }
  }
  return found;
}

// A deletion must outlive the event log. The log is compacted into a snapshot that only adds and
// updates objects, so a client that was away across a compaction (or one that relies on the relay
// alone, having no other member to hand over a room bundle) would keep the deleted objects for good.
// Every broadcast deletion is therefore remembered with its sequence number and handed to such
// clients. A later update of the same identifier is a deliberate re-creation and clears it.
function noteRoomEvents(roomKey, container, seq) {
  const room = getRoomState(roomKey);
  for (const event of decodeRelayContainer(container)) {
    const identifier = event?.data?.identifier;
    if (typeof identifier !== 'string' || !identifier) continue;
    if (event.eventName === 'DELETE_GAME_OBJECT') {
      for (const id of [identifier, ...descendantsOf(room, identifier)]) {
        room.tombstones[id] = seq;
        unindexParents(room, id);
      }
    } else if (event.eventName === 'UPDATE_GAME_OBJECT') {
      delete room.tombstones[identifier];
      indexParents(room, identifier, event.data.syncData?.parentIdentifier);
    }
  }
  const excess = Object.keys(room.tombstones).length - MAX_ROOM_TOMBSTONES;
  if (excess > 0) {
    for (const [identifier, at] of Object.entries(room.tombstones).sort((a, b) => a[1] - b[1]).slice(0, excess)) delete room.tombstones[identifier];
  }
}

function sendRoomSnapshot(ws, sinceSeq = 0) {
  if (!ws.roomKey || ws.roomKey === 'lobby') return;
  const room = getRoomState(ws.roomKey);
  const since = Number(sinceSeq || 0);
  const snapshotSeq = room.snapshotSeq || 0;
  // Events older than the log limit are dropped. A cursor that reaches into the dropped range belongs
  // to a client that never received them, so the snapshot, which is older than its cursor, is the base again.
  const oldestKept = room.events.length ? room.events[0].seq : room.seq + 1;
  const gap = since > snapshotSeq && since + 1 < oldestKept;
  const includeSnapshot = !!room.snapshot && (!since || since < snapshotSeq || gap);
  const baseSeq = gap ? snapshotSeq : Math.max(since, snapshotSeq);
  // Full restores also need this peer's own post-snapshot changes. Omitting
  // them loses imported tabs/objects when an older snapshot is reapplied.
  const events = room.events.filter(event => event.seq > baseSeq && (!since || gap || event.from !== ws.peerId) && !event.to);
  // Deletions after what the client has seen: its cursor, or else the snapshot that is made its base again.
  // A snapshot only adds and updates, so without them the objects deleted while this client was away would
  // stay on it for good.
  const seenUpTo = gap ? snapshotSeq : (since > 0 ? since : snapshotSeq);
  const deleted = Object.entries(room.tombstones || {})
    .filter(([, seq]) => seq > seenUpTo)
    .sort((a, b) => a[1] - b[1])
    .map(([identifier]) => identifier);
  if (!includeSnapshot && events.length < 1 && deleted.length < 1) return;
  stats.replayedDataMessages += events.length;
  console.log(`[relay] send snapshot room=${ws.roomKey} to=${ws.peerId} since=${sinceSeq} seq=${room.seq} snapshotSeq=${snapshotSeq} snapshot=${includeSnapshot ? 'yes' : 'no'} events=${events.length} deleted=${deleted.length}${gap ? ' gap' : ''}`);
  send(ws, { type: 'room-snapshot', roomKey: ws.roomKey, seq: room.seq, snapshotSeq, snapshot: includeSnapshot ? room.snapshot : null, events, deleted, ...(gap ? { resync: 'gap' } : {}) });
}

function broadcastRoomSnapshot(roomKey) {
  if (!roomKey || roomKey === 'lobby') return;
  const room = roomStates.get(roomKey);
  if (!room || !room.snapshot) return;
  for (const target of peers.values()) {
    if (isServerCarried(target) && target.roomKey === roomKey) {
      send(target, { type: 'room-snapshot', roomKey, seq: room.seq, snapshotSeq: room.snapshotSeq || 0, snapshot: room.snapshot, events: [] });
    }
  }
}

// Only persisted object updates/deletes change the projection. A client's small
// snapshot is not proof of a deletion: the ordered room log must contain it.
function projectSnapshotState(room) {
  if (room._snapshotProjection?.seq === room.seq) return room._snapshotProjection.objects;
  const objects = new Map(), children = new Map(), deleted = new Set();
  const version = context => Number(context?.majorVersion || 0) + Number(context?.minorVersion || 0);
  const put = context => {
    if (!context || typeof context.identifier !== 'string' || !context.syncData || typeof context.aliasName !== 'string' || deleted.has(context.identifier)) return;
    const previous = objects.get(context.identifier);
    if (previous && version(previous) >= version(context)) return;
    if (previous) children.get(previous.syncData?.parentIdentifier)?.delete(context.identifier);
    objects.set(context.identifier, context);
    const parent = context.syncData.parentIdentifier;
    if (!children.has(parent)) children.set(parent, new Set());
    children.get(parent).add(context.identifier);
  };
  const remove = identifier => {
    const pending = [identifier];
    while (pending.length) {
      const id = pending.pop(); if (typeof id !== 'string' || deleted.has(id)) continue;
      deleted.add(id);
      for (const child of children.get(id) || []) pending.push(child);
      const held = objects.get(id); if (held) children.get(held.syncData?.parentIdentifier)?.delete(id);
      children.delete(id); objects.delete(id);
    }
  };
  try {
    for (const context of room.snapshot?.data?.objects || []) put(context);
    for (const entry of room.events || []) {
      if (entry.seq <= (room.snapshotSeq || 0)) continue;
      let bytes = Buffer.from(entry.container?.data || '', 'base64');
      if (entry.container?.isCompressed) bytes = zlib.gunzipSync(bytes, { maxOutputLength: MAX_SIGNAL_BYTES });
      const events = msgpack.decode(bytes); if (!Array.isArray(events)) return null;
      for (const event of events) {
        if (event?.eventName === 'UPDATE_GAME_OBJECT') put(event.data);
        else if (event?.eventName === 'DELETE_GAME_OBJECT') remove(event.data?.identifier);
      }
    }
    room._snapshotProjection = { seq: room.seq, objects }; return objects;
  } catch (error) {
    console.warn('[relay] could not project snapshot log; retaining conservative snapshot guard');
    return null;
  }
}

function saveSnapshot(ws, message) {
  if (ws.transport === 'p2p') return;
  if (!ws.peerId || !ws.roomKey || ws.roomKey === 'lobby') {
    send(ws, { type: 'error', errorType: 'not-in-room', message: 'Join a room before snapshot-save' });
    return;
  }
  const room = getRoomState(ws.roomKey);
  // An object whose deletion is on record cannot return through a client's snapshot: the client that
  // still holds it was away when the deletion happened.
  if (message.snapshot && Array.isArray(message.snapshot.objects)) {
    const objects = message.snapshot.objects.filter(context => !(context?.identifier in room.tombstones) && context?.syncData?.attributes?.tag !== PERSONAL_NOTICE_TAG);
    if (objects.length !== message.snapshot.objects.length) {
      console.log('[relay] snapshot from=' + ws.peerId + ' leaves out ' + (message.snapshot.objects.length - objects.length) + ' deleted objects room=' + ws.roomKey);
      message = { ...message, snapshot: { ...message.snapshot, objects } };
    }
  }
  const oldCount = room.snapshot && room.snapshot.data && Array.isArray(room.snapshot.data.objects) ? room.snapshot.data.objects.length : 0;
  const newCount = message.snapshot && Array.isArray(message.snapshot.objects) ? message.snapshot.objects.length : 0;

  const projected = projectSnapshotState(room);
  const expectedCount = projected ? projected.size : oldCount;
  const candidates = new Map((Array.isArray(message.snapshot?.objects) ? message.snapshot.objects : []).map(context => [context?.identifier, context]));
  // Stale reconciliation may remove imported chat tabs locally, without a wire
  // deletion. Refuse to compact away their tabs/messages from the durable log.
  const incompleteChat = projected && Array.from(projected.values()).some(context => {
    if (!['chat-tab-list', 'chat-tab', 'chat'].includes(context.aliasName)) return false;
    if (context.syncData?.attributes?.tag === PERSONAL_NOTICE_TAG) return false;
    const held = candidates.get(context.identifier);
    return !held || Number(held.majorVersion || 0) + Number(held.minorVersion || 0) < Number(context.majorVersion || 0) + Number(context.minorVersion || 0);
  });

  // A partially-synced browser can otherwise overwrite the canonical room snapshot.
  // That is especially dangerous after a long session because old event history has
  // already been compacted into the snapshot. Reject obviously regressive snapshots
  // and keep the previous full snapshot + following events as the recovery base.
  if (incompleteChat || (expectedCount > 0 && newCount === 0) || (expectedCount >= 50 && newCount < Math.floor(expectedCount * 0.85))) {
    console.warn(`[relay] reject snapshot room=${ws.roomKey} from=${ws.peerId} objects=${newCount} previous=${oldCount} seq=${room.seq}`);
    send(ws, { type: 'snapshot-rejected', seq: room.seq, snapshotSeq: room.snapshotSeq || 0, reason: incompleteChat ? 'chat-state-incomplete' : 'object-count-regressed', objects: newCount, previousObjects: expectedCount });
    return;
  }

  const now = Date.now();
  const currentBehind = room.seq - (room.snapshotSeq || 0);
  if (room.snapshot && currentBehind < MIN_SNAPSHOT_EVENT_ADVANCE && room.lastSnapshotSavedAt && now - room.lastSnapshotSavedAt < MIN_SNAPSHOT_SAVE_INTERVAL_MS) {
    send(ws, { type: 'snapshot-ack', seq: room.seq, snapshotSeq: room.snapshotSeq || 0 });
    return;
  }

  room.seq += 1;
  room.snapshotSeq = room.seq;
  room.lastSnapshotSavedAt = now;
  room.snapshot = { at: now, from: ws.peerId, data: message.snapshot };
  room.events = room.events.filter(event => event.seq > room.snapshotSeq);
  room.updatedAt = new Date().toISOString();
  console.log(`[relay] save snapshot room=${ws.roomKey} from=${ws.peerId} seq=${room.seq} objects=${newCount} previous=${oldCount}`);
  saveRoomStateSoon(ws.roomKey);
  send(ws, { type: 'snapshot-ack', seq: room.seq, snapshotSeq: room.snapshotSeq });
  // Do not broadcast the full snapshot to already-connected peers. They already
  // receive live relay events; broadcasting 2000+ objects on every save freezes clients.
  // New/reconnecting peers fetch the canonical snapshot through sendRoomSnapshot().
}

function relay(ws, message) {
  if (!ws.peerId) {
    send(ws, { type: 'error', errorType: 'not-registered', message: 'Register before signaling' });
    return;
  }

  const target = peers.get(message.to);
  if (!target || target.readyState !== target.OPEN || target.roomKey !== ws.roomKey) {
    send(ws, { type: 'unavailable', id: message.to });
    return;
  }

  stats.relayedSignals++;
  send(target, { ...message, from: ws.peerId });
}

function relayData(ws, message) {
  // A P2P room is carried by SkyWay. Its members are here to be found, nothing more.
  if (ws.transport === 'p2p') return;
  if (!ws.peerId || !ws.roomKey || ws.roomKey === 'lobby') {
    send(ws, { type: 'error', errorType: 'not-in-room', message: 'Join a room before relay-data' });
    return;
  }

  if (message.to) {
    const target = peers.get(message.to);
    if (!target || target.readyState !== target.OPEN || target.roomKey !== ws.roomKey) {
      send(ws, { type: 'unavailable', id: message.to });
      return;
    }
    // Targeted relay-data is usually transient peer-to-peer payload such as image or
    // buffer sharing chunks. Persisting it bloats room history and makes late joins
    // replay huge obsolete payloads, so only broadcast room-state events are stored.
    const room = getRoomState(ws.roomKey);
    room.seq++;
    ws.lastSeq = room.seq;
    send(ws, { type: 'ack', seq: room.seq });
    stats.relayedDataMessages++;
    send(target, { type: 'relay-data', seq: room.seq, from: ws.peerId, to: message.to, container: message.container });
    return;
  }

  // A personal notice (see PERSONAL_NOTICE_TAG) is made by a client about its own connections and is shown
  // to it alone. It is neither kept in the room log nor handed to the other members, who each make their own.
  const events = decodeRelayContainer(message.container).filter(event => !isPersonalNotice(event));
  if (events.length < 1) return;
  const container = events.length === decodeRelayContainer(message.container).length
    ? message.container
    : { data: Buffer.from(msgpack.encode(events)).toString('base64'), isCompressed: false };
  const stored = appendRoomEvent(ws.roomKey, { type: 'relay-data', from: ws.peerId, container });
  noteRoomEvents(ws.roomKey, container, stored.seq);
  const outbound = { type: 'relay-data', seq: stored.seq, from: ws.peerId, container };
  ws.lastSeq = stored.seq;
  send(ws, { type: 'ack', seq: stored.seq });

  for (const target of peers.values()) {
    if (target !== ws && isServerCarried(target) && target.roomKey === ws.roomKey) {
      stats.relayedDataMessages++;
      send(target, outbound);
    }
  }
}

function relayResyncRequest(ws) {
  if (ws.transport === 'p2p') return;
  if (!ws.peerId || !ws.roomKey || ws.roomKey === 'lobby') return;
  console.log(`[relay] resync request room=${ws.roomKey} from=${ws.peerId}`);
  for (const target of peers.values()) {
    if (target !== ws && isServerCarried(target) && target.roomKey === ws.roomKey) {
      send(target, { type: 'resync-request', from: ws.peerId });
    }
  }
}

function serveStatic(req, res) {
  let rawPath;
  try {
    rawPath = decodeURIComponent(req.url.split('?')[0]);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request: malformed URI');
    return;
  }
  let urlPath = rawPath.replace(/^\/+/, '');
  if (!urlPath) urlPath = 'index.html';
  const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(WEB_ROOT, safePath);
  if (answered(res)) return;

  fs.readFile(filePath, (err, data) => {
    if (answered(res)) return;
    if (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR') {
        fs.readFile(path.join(WEB_ROOT, 'index.html'), (indexErr, indexData) => {
          if (answered(res)) return;
          if (indexErr) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.end(indexData);
        });
      } else {
        console.error('[web] static read failed', filePath, err);
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Server error');
      }
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const immutable = /\.[a-f0-9]{8,}\./i.test(path.basename(filePath));
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Cross-Origin-Opener-Policy': 'same-origin',
    });
    res.end(data);
  });
}

function serveDeveloperAdmin(req, res) {
  const filePath = path.join(__dirname, 'dev-admin.html');
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end('Developer admin panel not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function mediaPath(kind, hash) {
  return path.join(MEDIA_ROOT, kind, hash);
}

function mediaMetaPath(kind, hash) {
  return `${mediaPath(kind, hash)}.json`;
}

function isValidMediaRequest(kind, hash) {
  return (kind === 'image' || kind === 'audio' || kind === 'model') && /^[a-f0-9]{64}$/i.test(hash || '');
}

function handleMediaGet(req, res, kind, hash) {
  if (!isValidMediaRequest(kind, hash)) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Invalid media path');
    return;
  }
  const file = mediaPath(kind, hash);
  const metaFile = mediaMetaPath(kind, hash);
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end('Not found');
    return;
  }
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
    if (fs.existsSync(metaFile)) fs.utimesSync(metaFile, now, now);
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[media] failed to touch media', kind, hash, error.message);
  }
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch (_) { }
  const contentType = meta.type || (kind === 'image' ? 'image/*' : kind === 'audio' ? 'audio/*' : 'application/octet-stream');
  const fileName = meta.name || hash;
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-File-Name': encodeURIComponent(fileName),
  });
  fs.createReadStream(file).pipe(res);
}

function readRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('request-too-large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendMediaBundleJson(res, status, body, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function mediaBundleRequestError(code, detail = {}) {
  const error = new Error(code);
  error.code = code;
  Object.assign(error, detail);
  return error;
}

function parseMediaBundleRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw mediaBundleRequestError('invalid-request');
  }

  const requested = [];
  const seen = new Set();
  for (const [property, kind] of [['images', 'image'], ['audios', 'audio']]) {
    const hashes = body[property];
    if (hashes === undefined) continue;
    if (!Array.isArray(hashes)) {
      throw mediaBundleRequestError('invalid-hash-list', { property });
    }

    for (let index = 0; index < hashes.length; index++) {
      const hash = hashes[index];
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) {
        throw mediaBundleRequestError('invalid-hash', { property, index });
      }
      const normalizedHash = hash.toLowerCase();
      const key = `${kind}:${normalizedHash}`;
      if (seen.has(key)) continue;
      if (requested.length >= MAX_MEDIA_BUNDLE_ITEMS) {
        throw mediaBundleRequestError('too-many-items');
      }
      seen.add(key);
      requested.push({ kind, hash: normalizedHash });
    }
  }
  return requested;
}

function collectRequestedMediaBundleEntries(requested) {
  const entries = [];
  const missing = [];
  let totalBytes = 0;

  for (const item of requested) {
    const filePath = mediaPath(item.kind, item.hash);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        missing.push(item);
        continue;
      }
      throw error;
    }

    if (!stat.isFile()) {
      missing.push(item);
      continue;
    }
    if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
      throw new Error(`Invalid media size for ${item.kind}/${item.hash}`);
    }
    if (stat.size > MAX_MEDIA_BUNDLE_TOTAL_BYTES - totalBytes) {
      throw mediaBundleRequestError('bundle-too-large', { totalBytes, nextBytes: stat.size });
    }

    const meta = safeReadMediaMeta(item.kind, item.hash);
    const name = typeof meta.name === 'string' && meta.name
      ? meta.name.slice(0, 256)
      : item.hash;
    const type = typeof meta.type === 'string' ? meta.type.slice(0, 128) : '';
    totalBytes += stat.size;
    entries.push({
      filePath,
      kind: item.kind,
      hash: item.hash,
      name,
      type,
      size: stat.size,
    });
  }

  return { entries, missing, totalBytes };
}

async function handleMediaBundlePost(req, res) {
  const advertisedLength = Number(req.headers['content-length']);
  if (Number.isFinite(advertisedLength) && advertisedLength > MAX_MEDIA_BUNDLE_BODY_BYTES) {
    sendMediaBundleJson(res, 413, {
      ok: false,
      error: 'request-too-large',
      maxBytes: MAX_MEDIA_BUNDLE_BODY_BYTES,
    }, { Connection: 'close' });
    return;
  }

  let rawBody;
  try {
    rawBody = await readRequestBody(req, MAX_MEDIA_BUNDLE_BODY_BYTES);
  } catch (error) {
    if (error && error.message === 'request-too-large') {
      sendMediaBundleJson(res, 413, {
        ok: false,
        error: 'request-too-large',
        maxBytes: MAX_MEDIA_BUNDLE_BODY_BYTES,
      }, { Connection: 'close' });
      return;
    }
    console.warn('[media-bundle] failed to read request', error && error.message);
    sendMediaBundleJson(res, 400, { ok: false, error: 'request-read-failed' });
    return;
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch (_) {
    sendMediaBundleJson(res, 400, { ok: false, error: 'invalid-json' });
    return;
  }

  let requested;
  try {
    requested = parseMediaBundleRequest(body);
  } catch (error) {
    if (error && error.code === 'too-many-items') {
      sendMediaBundleJson(res, 413, {
        ok: false,
        error: error.code,
        maxItems: MAX_MEDIA_BUNDLE_ITEMS,
      });
      return;
    }
    sendMediaBundleJson(res, 400, {
      ok: false,
      error: error && error.code || 'invalid-request',
      ...(error && error.property ? { property: error.property } : {}),
      ...(error && Number.isInteger(error.index) ? { index: error.index } : {}),
    });
    return;
  }

  let bundle;
  try {
    bundle = collectRequestedMediaBundleEntries(requested);
  } catch (error) {
    if (error && error.code === 'bundle-too-large') {
      sendMediaBundleJson(res, 413, {
        ok: false,
        error: error.code,
        maxBytes: MAX_MEDIA_BUNDLE_TOTAL_BYTES,
      });
      return;
    }
    console.error('[media-bundle] failed to collect media', error);
    sendMediaBundleJson(res, 500, { ok: false, error: 'bundle-prepare-failed' });
    return;
  }

  const manifest = {
    version: 1,
    entries: bundle.entries.map(entry => ({
      kind: entry.kind,
      hash: entry.hash,
      name: entry.name,
      type: entry.type,
      size: entry.size,
    })),
    missing: bundle.missing,
    requested: requested.length,
    totalBytes: bundle.totalBytes,
  };

  const archive = archiver('zip', { zlib: { level: 0 } }); // store mode: 圧縮なしで生成を最速化
  let archiveFailed = false;
  const failArchive = error => {
    if (archiveFailed) return;
    archiveFailed = true;
    console.error('[media-bundle] zip stream failed', error);
    try { archive.abort(); } catch (_) { }
    if (!res.headersSent) {
      sendMediaBundleJson(res, 500, { ok: false, error: 'bundle-stream-failed' });
    } else if (!res.destroyed) {
      res.destroy(error);
    }
  };

  archive.on('warning', failArchive);
  archive.on('error', failArchive);
  req.once('aborted', () => {
    if (!res.writableEnded) {
      try { archive.abort(); } catch (_) { }
    }
  });
  res.once('close', () => {
    if (!res.writableEnded) {
      try { archive.abort(); } catch (_) { }
    }
  });

  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="media-bundle.zip"',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Media-Bundle-Bytes': String(bundle.totalBytes),
    'X-Media-Bundle-Entries': String(bundle.entries.length),
  });
  archive.pipe(res);

  try {
    archive.append(JSON.stringify(manifest), { name: '_manifest.json' });
    for (const entry of bundle.entries) {
      archive.file(entry.filePath, {
        name: `${entry.kind}/${entry.hash}`,
        store: true,
      });
    }
    await archive.finalize();
    if (!archiveFailed) {
      console.log(`[media-bundle] streamed requested=${requested.length} found=${bundle.entries.length} missing=${bundle.missing.length} bytes=${bundle.totalBytes}`);
    }
  } catch (error) {
    failArchive(error);
  }
}

function getClientIp(req) {
  const forwardedFor = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwardedFor || req.socket.remoteAddress || '';
}

function getWebSocketIp(ws) {
  return ws.clientIp || (ws._socket && ws._socket.remoteAddress) || '';
}

function requireDeveloper(req, res) {
  if (!DEV_ADMIN_TOKEN) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ ok: false, error: 'developer-mode-disabled', message: 'Set DEV_ADMIN_TOKEN to enable developer APIs.' }));
    return false;
  }

  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const token = String(req.headers['x-dev-admin-token'] || bearer || '');
  const tokenBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(DEV_ADMIN_TOKEN);
  if (tokenBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(tokenBuffer, expectedBuffer)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
    return false;
  }

  return true;
}

// A response is written once. Answers that come too late are dropped: writing again would throw, and nothing
// that a request asks for may take the whole server down with it.
const answered = res => res.headersSent || res.writableEnded || res.destroyed;

function sendJson(res, status, body) {
  if (answered(res)) return true;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(body));
  return true;
}

function getRoomDetails() {
  cleanupDeveloperDeletedRooms();
  const peerDetails = getPeerDetails();
  const activeCounts = new Map();
  const activeRooms = new Map();
  for (const peer of peerDetails) {
    const roomKey = peer.roomKey || 'lobby';
    if (developerDeletedRooms.has(roomKey)) continue;
    activeCounts.set(roomKey, (activeCounts.get(roomKey) || 0) + 1);
    if (!activeRooms.has(roomKey)) {
      activeRooms.set(roomKey, {
        roomKey,
        roomId: peer.roomId || '',
        roomName: peer.roomName || '',
        source: 'active-peer',
      });
    }
  }
  const rooms = Array.from(roomStates.values()).map(room => ({
    roomKey: room.roomKey,
    roomId: '',
    roomName: '',
    source: 'saved-state',
    peers: activeCounts.get(room.roomKey) || activePeerCountInRoom(room.roomKey),
    seq: room.seq,
    snapshotSeq: room.snapshotSeq || 0,
    hasSnapshot: !!room.snapshot,
    snapshotObjects: room.snapshot && room.snapshot.data && Array.isArray(room.snapshot.data.objects) ? room.snapshot.data.objects.length : 0,
    events: room.events.length,
    updatedAt: room.updatedAt,
    lastEmptyAt: room.lastEmptyAt || null,
    savePending: !!room.saveTimer,
  })).filter(room => !developerDeletedRooms.has(room.roomKey));
  const known = new Set(rooms.map(room => room.roomKey));
  for (const room of activeRooms.values()) {
    if (known.has(room.roomKey)) continue;
    rooms.push({
      ...room,
      peers: activeCounts.get(room.roomKey) || 0,
      seq: 0,
      snapshotSeq: 0,
      hasSnapshot: false,
      snapshotObjects: 0,
      events: 0,
      updatedAt: null,
      lastEmptyAt: null,
      savePending: false,
    });
  }
  return rooms.sort((a, b) => String(a.roomKey || '').localeCompare(String(b.roomKey || '')));
}

function publishDeveloperMessage(message) {
  const item = { id: ++developerAnnouncementSeq, createdAt: new Date().toISOString(), ...message };
  developerAnnouncements.push(item);
  if (developerAnnouncements.length > 50) developerAnnouncements = developerAnnouncements.slice(-50);
  broadcast(item);
  return item;
}

function getPeerDetails() {
  const wsPeers = Array.from(peers.values()).map(ws => ({
    source: 'websocket',
    peerId: ws.peerId || null,
    roomKey: ws.roomKey || null,
    transport: ws.transport || null,
    ip: getWebSocketIp(ws),
    lastSeq: ws.lastSeq || 0,
    readyState: ws.readyState,
    isAlive: !!ws.isAlive,
    updatedAt: null,
  }));
  const now = Date.now();
  const httpPeers = [];
  for (const [sessionId, session] of devClientSessions.entries()) {
    if (now - Number(session.updatedAt || 0) > 30000) {
      devClientSessions.delete(sessionId);
      continue;
    }
    httpPeers.push({
      source: 'http-heartbeat',
      peerId: session.peerId || null,
      roomKey: session.roomKey || null,
      roomId: session.roomId || '',
      roomName: session.roomName || '',
      digestPassword: session.digestPassword || '',
      roomChannelName: session.roomChannelName || '',
      ip: session.ip || '',
      lastSeq: null,
      readyState: null,
      isAlive: true,
      updatedAt: new Date(session.updatedAt).toISOString(),
    });
  }
  return wsPeers.concat(httpPeers).sort((a, b) => String(a.roomKey || '').localeCompare(String(b.roomKey || '')) || String(a.peerId || '').localeCompare(String(b.peerId || '')));
}

async function handleDeveloperClientApi(req, res, requestPath) {
  if (req.method === 'GET' && requestPath.startsWith('/api/dev/join-room/')) {
    cleanupDeveloperJoinTokens();
    let token;
    try { token = decodeURIComponent(requestPath.slice('/api/dev/join-room/'.length)); } catch (e) { sendJson(res, 400, { ok: false, error: 'malformed-uri' }); return true; }
    const entry = developerJoinTokens.get(token);
    if (!entry) {
      sendJson(res, 404, { ok: false, error: 'join-token-not-found' });
      return true;
    }
    developerJoinTokens.delete(token);
    sendJson(res, 200, { ok: true, entry });
    return true;
  }

  if (req.method === 'GET' && requestPath === '/api/dev/announcements') {
    const url = new URL(req.url, 'http://localhost');
    const since = Number(url.searchParams.get('since') || 0);
    sendJson(res, 200, { ok: true, seq: developerAnnouncementSeq, announcements: developerAnnouncements.filter(item => item.id > since) });
    return true;
  }

  if (req.method === 'POST' && requestPath === '/api/dev/client-heartbeat') {
    try {
      const body = JSON.parse(await readRequestBody(req, 64 * 1024) || '{}');
      const sessionId = String(body.sessionId || '').slice(0, 128);
      if (!sessionId) { sendJson(res, 400, { ok: false, error: 'session-id-required' }); return true; }
      const peerId = String(body.peerId || '').slice(0, 512);
      const roomId = String(body.roomId || '').slice(0, 64);
      const roomName = String(body.roomName || '').slice(0, 256);
      const digestPassword = String(body.digestPassword || '').slice(0, 128);
      const roomChannelName = String(body.roomChannelName || '').slice(0, 256);
      const roomKey = roomId ? getRoomKeyFromRoomInfo(roomId, roomName, digestPassword) : (peerId ? getRoomKey(peerId) : 'lobby');
      devClientSessions.set(sessionId, {
        sessionId,
        peerId,
        roomId,
        roomName,
        digestPassword,
        roomChannelName,
        roomKey,
        ip: getClientIp(req),
        updatedAt: Date.now(),
      });
      sendJson(res, 200, { ok: true });
      return true;
    } catch (error) {
      sendJson(res, 400, { ok: false, error: 'bad-request' });
      return true;
    }
  }

  return false;
}

function cleanupDeveloperJoinTokens() {
  const now = Date.now();
  for (const [token, entry] of developerJoinTokens.entries()) {
    if (Number(entry.expiresAt || 0) <= now) developerJoinTokens.delete(token);
  }
}

function cleanupDeveloperDeletedRooms() {
  const now = Date.now();
  for (const [roomKey, expiresAt] of developerDeletedRooms.entries()) {
    if (Number(expiresAt || 0) <= now) developerDeletedRooms.delete(roomKey);
  }
}

function findActiveRoomAccess(roomKey) {
  const now = Date.now();
  for (const session of devClientSessions.values()) {
    if (now - Number(session.updatedAt || 0) > 30000) continue;
    if (session.roomKey !== roomKey) continue;
    if (!session.roomId || !session.roomName || !session.digestPassword || !session.roomChannelName) continue;
    return session;
  }
  return null;
}

function findActiveRoomPeerIds(roomKey) {
  const now = Date.now();
  const peerIds = new Set();
  for (const session of devClientSessions.values()) {
    if (now - Number(session.updatedAt || 0) > 30000) continue;
    if (session.roomKey !== roomKey) continue;
    if (session.peerId) peerIds.add(session.peerId);
  }
  for (const peer of peers.values()) {
    if (peer.roomKey !== roomKey) continue;
    if (peer.peerId) peerIds.add(peer.peerId);
  }
  return Array.from(peerIds);
}

function deleteRoom(roomKey) {
  const room = roomStates.get(roomKey);
  if (room && room.saveTimer) clearTimeout(room.saveTimer);
  roomStates.delete(roomKey);
  developerDeletedRooms.set(roomKey, Date.now() + Math.max(ROOM_GC_MS, 24 * 60 * 60 * 1000));
  for (const [sessionId, session] of devClientSessions.entries()) {
    if (session.roomKey === roomKey) devClientSessions.delete(sessionId);
  }
  try { fs.unlinkSync(roomFile(roomKey)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  stats.savedRooms = roomStates.size;
}

async function handleDeveloperApi(req, res, requestPath) {
  if (!requestPath.startsWith('/api/dev/')) return false;
  if (!requireDeveloper(req, res)) return true;

  try {
    if (req.method === 'GET' && requestPath === '/api/dev/status') {
      const mediaEntries = await collectMediaEntries();
      sendJson(res, 200, {
        ok: true,
        enabled: true,
        clientIp: getClientIp(req),
        peers: getPeerDetails(),
        rooms: getRoomDetails(),
        media: {
          count: mediaEntries.length,
          bytes: mediaEntries.reduce((sum, entry) => sum + entry.size, 0),
          maxBytes: MEDIA_MAX_TOTAL_BYTES,
          gcAfterMs: MEDIA_GC_MS,
          deletedTotal: stats.deletedMedia,
        },
      });
      return true;
    }

    if (req.method === 'GET' && requestPath === '/api/dev/media') {
      const url = new URL(req.url, 'http://localhost');
      const kind = String(url.searchParams.get('kind') || 'all');
      const referenced = String(url.searchParams.get('referenced') || 'all');
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 500), 2000));
      let media = await collectMediaEntries();
      if (kind === 'image' || kind === 'audio' || kind === 'model') media = media.filter(entry => entry.kind === kind);
      if (referenced === 'yes') media = media.filter(entry => entry.referenced);
      if (referenced === 'no') media = media.filter(entry => !entry.referenced);
      if (q) media = media.filter(entry => entry.hash.includes(q) || String(entry.name || '').toLowerCase().includes(q) || String(entry.type || '').toLowerCase().includes(q));
      media.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const totalBytes = media.reduce((sum, entry) => sum + entry.size, 0);
      sendJson(res, 200, { ok: true, media: media.slice(0, limit), total: media.length, totalBytes, logs: readMediaAuditLogs(80) });
      return true;
    }

    if (req.method === 'GET' && requestPath === '/api/dev/media-logs') {
      const url = new URL(req.url, 'http://localhost');
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 200), 1000));
      const kind = String(url.searchParams.get('kind') || '');
      const hash = String(url.searchParams.get('hash') || '').toLowerCase();
      sendJson(res, 200, { ok: true, logs: readMediaAuditLogs(limit, { kind, hash }) });
      return true;
    }

    if (req.method === 'POST' && requestPath === '/api/dev/delete-media') {
      const body = JSON.parse(await readRequestBody(req, 64 * 1024) || '{}');
      const kind = String(body.kind || '');
      const hash = String(body.hash || '').toLowerCase();
      const reason = String(body.reason || 'admin-delete').slice(0, 256) || 'admin-delete';
      if (!isValidMediaRequest(kind, hash)) { sendJson(res, 400, { ok: false, error: 'invalid-media' }); return true; }
      const file = mediaPath(kind, hash);
      if (!fs.existsSync(file)) { sendJson(res, 404, { ok: false, error: 'media-not-found' }); return true; }
      const stat = fs.statSync(file);
      const entry = { kind, hash, file, metaFile: mediaMetaPath(kind, hash), size: stat.size };
      const deleted = deleteMediaEntry(entry, reason);
      if (deleted) stats.deletedMedia++;
      stats.savedMedia = countSavedMedia();
      sendJson(res, 200, { ok: true, deleted, kind, hash, reason });
      return true;
    }

    if (req.method === 'GET' && requestPath === '/api/dev/rooms') {
      sendJson(res, 200, { ok: true, rooms: getRoomDetails() });
      return true;
    }

    if (req.method === 'GET' && requestPath === '/api/dev/peers') {
      sendJson(res, 200, { ok: true, peers: getPeerDetails() });
      return true;
    }

    if (req.method === 'GET' && requestPath.startsWith('/api/dev/join-room/')) {
      cleanupDeveloperJoinTokens();
      let token;
      try { token = decodeURIComponent(requestPath.slice('/api/dev/join-room/'.length)); } catch (e) { sendJson(res, 400, { ok: false, error: 'malformed-uri' }); return true; }
      const entry = developerJoinTokens.get(token);
      if (!entry) {
        sendJson(res, 404, { ok: false, error: 'join-token-not-found' });
        return true;
      }
      developerJoinTokens.delete(token);
      sendJson(res, 200, { ok: true, entry });
      return true;
    }

    if (req.method === 'POST' && requestPath === '/api/dev/announce') {
      const body = JSON.parse(await readRequestBody(req, 64 * 1024) || '{}');
      const text = String(body.text || '').trim();
      if (!text) { sendJson(res, 400, { ok: false, error: 'text-required' }); return true; }
      const announcement = publishDeveloperMessage({
        type: 'developer-announcement',
        text,
        level: body.level || 'warning',
        startsAt: body.startsAt || null,
      });
      sendJson(res, 200, { ok: true, delivered: peers.size + devClientSessions.size, announcement });
      return true;
    }

    if (req.method === 'POST' && requestPath === '/api/dev/create-join-room') {
      const body = JSON.parse(await readRequestBody(req) || '{}');
      const roomKey = String(body.roomKey || '').slice(0, 512);
      cleanupDeveloperDeletedRooms();
      if (developerDeletedRooms.has(roomKey)) {
        sendJson(res, 410, { ok: false, error: 'room-deleted', message: 'この部屋は開発者により削除済みです。' });
        return true;
      }
      const access = findActiveRoomAccess(roomKey);
      if (!access) {
        sendJson(res, 404, { ok: false, error: 'active-room-access-not-found', message: '入室できるアクティブな部屋情報が見つかりません。部屋に誰かが入っている必要があります。' });
        return true;
      }
      cleanupDeveloperJoinTokens();
      const token = crypto.randomBytes(24).toString('base64url');
      const entry = {
        roomKey: access.roomKey,
        roomId: access.roomId,
        roomName: access.roomName,
        digestPassword: access.digestPassword,
        roomChannelName: access.roomChannelName,
        peerIds: findActiveRoomPeerIds(roomKey),
        developerName: body.developerName || '開発者',
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
      developerJoinTokens.set(token, entry);
      const relativeUrl = `/?devJoin=${encodeURIComponent(token)}`;
      const origin = getRequestOrigin(req);
      sendJson(res, 200, { ok: true, token, url: origin ? `${origin}${relativeUrl}` : relativeUrl, expiresAt: new Date(entry.expiresAt).toISOString() });
      return true;
    }

    if (req.method === 'POST' && requestPath === '/api/dev/clear-announcement') {
      developerAnnouncements = [];
      const announcement = publishDeveloperMessage({
        type: 'developer-announcement-clear',
        clear: true,
      });
      sendJson(res, 200, { ok: true, delivered: peers.size + devClientSessions.size, announcement });
      return true;
    }

    if (req.method === 'POST' && requestPath === '/api/dev/delete-room') {
      const body = JSON.parse(await readRequestBody(req, 64 * 1024) || '{}');
      const roomKey = String(body.roomKey || '');
      if (!roomKey || roomKey === 'lobby') { sendJson(res, 400, { ok: false, error: 'invalid-room-key' }); return true; }
      let kicked = 0;
      for (const ws of peers.values()) {
        if (ws.roomKey === roomKey) {
          send(ws, { type: 'developer-announcement', level: 'danger', text: 'この部屋は開発者により削除されました。接続を終了します。', createdAt: new Date().toISOString() });
          ws.close(4001, 'room deleted by developer');
          kicked++;
        }
      }
      deleteRoom(roomKey);
      publishDeveloperMessage({
        type: 'developer-room-deleted',
        roomKey,
        level: 'danger',
        text: 'この部屋は開発者により削除されました。',
      });
      sendJson(res, 200, { ok: true, roomKey, kicked });
      return true;
    }

    if (req.method === 'POST' && requestPath === '/api/dev/kick') {
      const body = JSON.parse(await readRequestBody(req, 64 * 1024) || '{}');
      const ip = String(body.ip || '').trim();
      const peerId = String(body.peerId || '').trim();
      const roomKey = String(body.roomKey || '').trim();
      if (!ip && !peerId && !roomKey) { sendJson(res, 400, { ok: false, error: 'target-required' }); return true; }
      let kicked = 0;
      for (const ws of peers.values()) {
        const matchesIp = ip && getWebSocketIp(ws) === ip;
        const matchesPeer = peerId && ws.peerId === peerId;
        const matchesRoom = roomKey && ws.roomKey === roomKey;
        if (matchesIp || matchesPeer || matchesRoom) {
          send(ws, { type: 'developer-announcement', level: 'danger', text: '開発者によりサーバーから切断されました。', createdAt: new Date().toISOString() });
          ws.close(4002, 'kicked by developer');
          kicked++;
        }
      }
      sendJson(res, 200, { ok: true, kicked });
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'not-found' });
    return true;
  } catch (error) {
    console.error('[dev-api] error', error);
    sendJson(res, 500, { ok: false, error: 'server-error', message: error.message });
    return true;
  }
}

async function handleSkyWayToken(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  const appId = process.env.SKYWAY_APP_ID || process.env.SKYWAY_APPLICATION_ID || '';
  const secret = process.env.SKYWAY_SECRET_KEY || process.env.SKYWAY_SECRET || '';
  if (!appId || !secret) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'SkyWay credentials are not configured. Set SKYWAY_APP_ID and SKYWAY_SECRET_KEY.' }));
    return;
  }

  try {
    const body = JSON.parse(await readRequestBody(req, 64 * 1024) || '{}');
    const channelName = String(body.channelName || '');
    const peerId = String(body.peerId || '');
    if (!channelName || !peerId || channelName.includes('*') || peerId.includes('*')) throw new Error('invalid-argument');

    let tokenModule;
    try {
      tokenModule = require('@skyway-sdk/token');
    } catch (_) {
      tokenModule = require('./signaling-server/node_modules/@skyway-sdk/token');
    }
    const { SkyWayAuthToken, uuidV4, nowInSec } = tokenModule;
    const lobbySize = Number(process.env.SKYWAY_LOBBY_SIZE || 4);
    const lobbyName = `udonarium-lobby-*-of-${lobbySize}`;
    const props = {
      jti: uuidV4(),
      iat: nowInSec(),
      exp: nowInSec() + Number(process.env.SKYWAY_TOKEN_TTL_SEC || 60 * 60 * 24),
      scope: {
        appId,
        rooms: [
          {
            name: channelName,
            methods: ['create', 'updateMetadata', 'close'],
            member: { name: peerId, methods: ['publish', 'subscribe', 'updateMetadata'] },
          },
          {
            name: lobbyName,
            methods: ['create', 'updateMetadata', 'close'],
            member: { name: peerId, methods: ['publish', 'subscribe', 'updateMetadata'] },
          },
        ],
        turn: { enabled: true },
      },
      version: 3,
    };
    const token = new SkyWayAuthToken(props).encode(secret);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ token }));
  } catch (err) {
    console.error('[skyway] token error', err);
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Bad request' }));
  }
}

function handleMediaPut(req, res, kind, hash) {
  if (!isValidMediaRequest(kind, hash)) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Invalid media path');
    req.resume();
    return;
  }

  const contentType = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
  const validType = kind === 'model'
    ? ['application/octet-stream', 'model/gltf-binary', 'model/gltf+json'].includes(contentType)
    : contentType.startsWith(`${kind}/`);
  if (!validType) {
    res.writeHead(415, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Expected ${kind}/*`);
    req.resume();
    return;
  }

  const finalFile = mediaPath(kind, hash);
  const metaFile = mediaMetaPath(kind, hash);
  if (fs.existsSync(finalFile)) {
    const stat = fs.statSync(finalFile);
    const meta = safeReadMediaMeta(kind, hash);
    appendMediaAudit('dedupe', { kind, hash: hash.toLowerCase(), name: meta.name || hash, bytes: stat.size, ip: getClientIp(req) });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ ok: true, exists: true, hash }));
    req.resume();
    return;
  }

  const tmp = `${finalFile}.${process.pid}.${Date.now()}.tmp`;
  const out = fs.createWriteStream(tmp);
  const sha = crypto.createHash('sha256');
  let bytes = 0;
  let rejected = false;

  req.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > (kind === 'model' ? MAX_MODEL_BYTES : MAX_MEDIA_BYTES) && !rejected) {
      rejected = true;
      req.destroy();
      out.destroy();
      fs.rm(tmp, { force: true }, () => { });
      return;
    }
    sha.update(chunk);
  });

  req.pipe(out);

  req.on('error', () => {
    fs.rm(tmp, { force: true }, () => { });
  });

  out.on('error', error => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(error.message);
    }
    fs.rm(tmp, { force: true }, () => { });
  });

  out.on('finish', () => {
    if (rejected) {
      if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Media too large');
      }
      return;
    }
    const actualHash = sha.digest('hex');
    if (actualHash.toLowerCase() !== hash.toLowerCase()) {
      fs.rm(tmp, { force: true }, () => { });
      res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Hash mismatch');
      return;
    }
    fs.renameSync(tmp, finalFile);
    let name;
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || hash)); } catch (e) { name = hash; }
    const now = new Date().toISOString();
    const meta = {
      hash,
      kind,
      type: contentType,
      name,
      bytes,
      createdAt: now,
      updatedAt: now,
      uploadedFrom: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 512),
    };
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    appendMediaAudit('save', { kind, hash: hash.toLowerCase(), name, bytes, type: contentType, ip: meta.uploadedFrom });
    console.log(`[media] save ${kind} hash=${hash} bytes=${bytes}`);
    res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ ok: true, hash, bytes }));
  });
}

function createAppHandler() {
  const route = async (req, res) => {
  const requestPath = req.url.split('?')[0];
  if (await handleDeveloperClientApi(req, res, requestPath)) return;
  if (await handleDeveloperApi(req, res, requestPath)) return;

  if (requestPath === '/dev-admin' || requestPath === '/dev-admin/') {
    serveDeveloperAdmin(req, res);
    return;
  }

  if (requestPath === '/v1/status') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (requestPath === '/v1/skyway2023/token') {
    handleSkyWayToken(req, res);
    return;
  }

  if (requestPath === '/api/media/bundle') {
    if (req.method !== 'POST') {
      sendMediaBundleJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'POST' });
      return;
    }
    await handleMediaBundlePost(req, res);
    return;
  }

  const mediaMatch = requestPath.match(/^\/api\/media\/(image|audio|model)\/([a-f0-9]{64})$/i);
  if (mediaMatch) {
    const [, kind, hash] = mediaMatch;
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'HEAD') req.method = 'GET';
      handleMediaGet(req, res, kind, hash);
      return;
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      handleMediaPut(req, res, kind, hash);
      return;
    }
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }

  if (req.url === '/health' || req.url === '/api/status') {
    const rooms = {};
    for (const ws of peers.values()) rooms[ws.roomKey || 'unregistered'] = (rooms[ws.roomKey || 'unregistered'] || 0) + 1;
    const roomDetails = Array.from(roomStates.values()).map(room => ({
      roomKey: room.roomKey,
      seq: room.seq,
      snapshotSeq: room.snapshotSeq || 0,
      hasSnapshot: !!room.snapshot,
      snapshotObjects: room.snapshot && room.snapshot.data && Array.isArray(room.snapshot.data.objects) ? room.snapshot.data.objects.length : 0,
      snapshotFrom: room.snapshot ? room.snapshot.from : null,
      events: room.events.length,
      updatedAt: room.updatedAt,
      lastEmptyAt: room.lastEmptyAt || null,
      savePending: !!room.saveTimer,
      dirtyForMs: room.firstDirtyAt ? Date.now() - room.firstDirtyAt : 0,
    }));
    // The two figures that need every room and the whole media folder are gathered in the background
    // (refreshMediaFigures); the request only reads them.
    const media = {
      saved: mediaFigures.saved != null ? mediaFigures.saved : stats.savedMedia,
      referenced: mediaFigures.referenced != null ? mediaFigures.referenced : 0,
      figuresAt: mediaFigures.at || null,
      gcAfterMs: MEDIA_GC_MS,
      deletedTotal: stats.deletedMedia,
    };
    const memoryUsage = process.memoryUsage();
    const totalMemory = os.totalmem();
    const freeMemory = os.freemem();
    const usedMemory = Math.max(0, totalMemory - freeMemory);
    const heapLimit = v8.getHeapStatistics().heap_size_limit;
    const system = {
      memory: {
        total: totalMemory,
        free: freeMemory,
        used: usedMemory,
        usedRatio: totalMemory > 0 ? usedMemory / totalMemory : 0,
        rss: memoryUsage.rss,
        heapUsed: memoryUsage.heapUsed,
        heapTotal: memoryUsage.heapTotal,
        heapLimit,
        heapUsedRatio: heapLimit > 0 ? memoryUsage.heapUsed / heapLimit : 0,
        external: memoryUsage.external,
        arrayBuffers: memoryUsage.arrayBuffers,
      },
      cpu: {
        loadavg: os.loadavg(),
        cores: os.cpus().length,
        loadRatio1m: os.cpus().length > 0 ? os.loadavg()[0] / os.cpus().length : 0,
      },
      uptimeSec: Math.floor(process.uptime()),
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ ok: true, peers: peers.size, rooms, roomDetails, media, system, ...stats }));
    return;
  }

  // ===== Room Media Bundle (ZIP一括ダウンロード) =====
  const bundleMatch = requestPath.match(/^\/api\/room\/([^/]+)\/bundle$/);
  if (bundleMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const roomKey = decodeURIComponent(bundleMatch[1]);
    const room = roomStates.get(roomKey);
    if (!room || roomKey === 'lobby') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'room-not-found' }));
      return;
    }

    // ルームの全hashを抽出
    const text = JSON.stringify({ snapshot: room.snapshot || null, events: room.events || [] });
    const hashes = new Set();
    let m;
    MEDIA_HASH_PATTERN.lastIndex = 0;
    while ((m = MEDIA_HASH_PATTERN.exec(text))) hashes.add(m[0].toLowerCase());

    // 存在するメディアファイルを収集
    const entries = [];
    for (const hash of hashes) {
      for (const kind of ['image', 'audio', 'model']) {
        const filePath = path.join(MEDIA_ROOT, kind, hash);
        try {
          const stat = fs.statSync(filePath);
          if (stat.isFile()) {
            const meta = safeReadMediaMeta(kind, hash);
            entries.push({ path: filePath, name: `${kind}/${hash}`, kind, hash, meta });
          }
        } catch (_) {}
      }
    }

    if (entries.length === 0) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, total: 0 }));
      return;
    }

    // ZIPストリーム配信
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="media-bundle.zip"',
      'Cache-Control': 'no-cache',
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const archive = archiver('zip', { zlib: { level: 0 } }); // store mode: 圧縮なしで生成を最速化
    let bundleFailed = false;
    const failBundle = (err) => {
      if (bundleFailed) return;
      bundleFailed = true;
      console.error('[bundle] zip error', err);
      try { archive.abort(); } catch (_) {}
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'bundle-stream-failed' }));
      } else if (!res.destroyed) {
        res.destroy(err);
      }
    };
    archive.on('warning', failBundle);
    archive.on('error', failBundle);
    req.once('aborted', () => { try { archive.abort(); } catch (_) {} });
    res.once('close', () => { if (!res.writableEnded) { try { archive.abort(); } catch (_) {} } });
    archive.pipe(res);

    try {
      // メタデータJSONを先頭に追加（クライアント側で画像/音声を区別するため）
      const manifest = entries.map(e => ({
        kind: e.kind,
        hash: e.hash,
        name: e.meta.name || e.hash,
        type: e.meta.type || '',
      }));
      archive.append(JSON.stringify(manifest), { name: '_manifest.json' });

      for (const entry of entries) {
        archive.file(entry.path, { name: `${entry.kind}/${entry.hash}` });
      }
      await archive.finalize();
    } catch (error) {
      failBundle(error);
    }
    return;
  }

  // ===== Audio Library API =====
  if (requestPath === '/api/audio-library' && req.method === 'GET') {
    handleAudioLibraryList(req, res);
    return;
  }

  // ===== Audio Library 静的配信 =====
  if (requestPath.startsWith('/audio-library/')) {
    const subPath = requestPath.substring('/audio-library/'.length);
    const safeSub = path.normalize(subPath).replace(/^(\.\.[/\\])+/, '');
    const filePath = path.join(AUDIO_LIBRARY_ROOT, safeSub);
    // ディレクトリトラバーサル対策
    if (!filePath.startsWith(AUDIO_LIBRARY_ROOT)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(data);
    });
    return;
  }

  if (req.url === '/signaling') {
    res.writeHead(426, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Use WebSocket' }));
    return;
  }

  serveStatic(req, res);
};

  return async (req, res) => {
    try {
      await route(req, res);
    } catch (error) {
      console.error('[http] request failed', req.method, req.url, error);
      if (!answered(res)) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Server error');
      }
    }
  };
}

const appHandler = createAppHandler();

// A write to a response that was already answered is a fault of one request, not of the server.
process.on('uncaughtException', error => {
  if (error && error.code === 'ERR_HTTP_HEADERS_SENT') {
    console.error('[http] a response was already answered', error.message);
    return;
  }
  console.error('[fatal]', error);
  process.exit(1);
});

// Try HTTPS with self-signed cert (SkyWay 2023 requires secure context for WebRTC)
const certPath = path.join(DATA_ROOT, '..', 'server-cert.pem');
const keyPath = path.join(DATA_ROOT, '..', 'server-key.pem');
let server;
let httpsPort = null;

if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
  try {
    const sslOpts = {
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
    };
    server = https.createServer(sslOpts, appHandler);
    httpsPort = PORT;
    // Also start HTTP on PORT+1 for redirect/backward compat
    const httpServer = http.createServer(appHandler);
    httpServer.listen(PORT + 1, '0.0.0.0', () => {
      console.log(`  HTTP:      http://0.0.0.0:${PORT + 1}`);
    });
  } catch (e) {
    console.warn('Failed to read SSL certs, falling back to HTTP:', e.message);
    server = http.createServer(appHandler);
  }
} else {
  server = http.createServer(appHandler);
}

const wss = new WebSocketServer({ server, path: '/signaling', maxPayload: MAX_SIGNAL_BYTES });

wss.on('connection', (ws, req) => {
  ws.peerId = null;
  ws.roomKey = null;
  ws.lastSeq = 0;
  ws.transport = null;
  ws.isAlive = true;
  ws.clientIp = getClientIp(req);
  stats.connectionsTotal++;

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      stats.rejectedSignals++;
      send(ws, { type: 'error', errorType: 'bad-json', message: 'Invalid JSON' });
      return;
    }

    switch (message.type) {
      case 'register': register(ws, message.id, message.sinceSeq, message.mode); break;
      case 'list': send(ws, peerListMessage()); break;
      case 'sync-request': sendRoomSnapshot(ws, Number(message.sinceSeq || 0)); break;
      case 'resync-request': relayResyncRequest(ws); break;
      case 'snapshot-save': saveSnapshot(ws, message); break;
      case 'offer':
      case 'answer':
      case 'ice': relay(ws, message); break;
      case 'relay-data': relayData(ws, message); break;
      case 'ping': send(ws, { type: 'pong', t: message.t }); break;
      default:
        stats.rejectedSignals++;
        send(ws, { type: 'error', errorType: 'unknown-type', message: `Unknown type: ${message.type}` });
    }
  });

  ws.on('close', (code, reason) => {
    if (code && code !== 1000) console.warn(`[ws] closed peer=${ws.peerId || '?'} code=${code} reason=${reason ? reason.toString() : ''}`);
    unregister(ws);
  });
  ws.on('error', error => {
    console.warn(`[ws] error peer=${ws.peerId || '?'} ${error && error.message ? error.message : error}`);
    unregister(ws);
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      unregister(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS).unref();

setInterval(cleanupOldRooms, ROOM_GC_INTERVAL_MS).unref();
setInterval(cleanupUnreferencedMedia, MEDIA_GC_INTERVAL_MS).unref();
setInterval(refreshMediaFigures, STATUS_MEDIA_REFRESH_MS).unref();
cleanupOldRooms();
void cleanupUnreferencedMedia();

process.on('SIGTERM', () => {
  for (const roomKey of roomStates.keys()) saveRoomState(roomKey, false, true);
  process.exit(0);
});

server.listen(httpsPort || PORT, '0.0.0.0', () => {
  const scheme = httpsPort ? 'https' : 'http';
  console.log(`Udonarium Lycoris self-hosted server on ${scheme}://0.0.0.0:${httpsPort || PORT}`);
  console.log(`  Web UI:    ${scheme}://0.0.0.0:${httpsPort || PORT}`);
  console.log(`  Relay WS:  ${scheme === 'https' ? 'wss' : 'ws'}://0.0.0.0:${httpsPort || PORT}/signaling`);
  console.log(`  Status:    ${scheme}://0.0.0.0:${httpsPort || PORT}/api/status`);
  console.log(`  Storage:   ${DATA_ROOT}`);
  void refreshMediaFigures();
  try {
    const archiverVersion = require('archiver/package.json').version;
    const archiverType = typeof archiver;
    console.log(`  archiver:  v${archiverVersion} (${archiverType})`);
    if (archiverType !== 'function') {
      console.error('  ⚠ archiver is not a function! ZIP sync will crash. Need archiver@5.x.');
    }
  } catch (e) {
    console.log(`  archiver:  unknown (${e.message})`);
  }
});
