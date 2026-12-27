'use strict';

// Minimal signalling server for Eagle Voice Chat.
// It relays WebRTC offer/answer messages and group membership only.
// Audio itself is sent directly between browsers using encrypted WebRTC.

const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8080);
const VOICE_TOKEN = process.env.VOICE_TOKEN || '';
const PRESENCE_TTL_MS = 25_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_QUEUE = 100;

if (!VOICE_TOKEN || VOICE_TOKEN.length < 20) {
  console.error('Set VOICE_TOKEN to a random secret of at least 20 characters.');
  process.exit(1);
}

// roomId -> { presence: Map, inbox: Map, calls: Map }
const rooms = new Map();

function roomFor(id) {
  let room = rooms.get(id);
  if (!room) {
    room = { presence: new Map(), inbox: new Map(), calls: new Map() };
    rooms.set(id, room);
  }
  return room;
}

function nameKey(name) {
  return String(name).toLowerCase();
}

function validText(value, max = 160) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function queueMessage(room, targetName, message) {
  const key = nameKey(targetName);
  const queue = room.inbox.get(key) || [];
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push(message);
  room.inbox.set(key, queue);
}

function broadcastCall(room, call) {
  const members = [...call.members.values()];
  for (const name of members) {
    queueMessage(room, name, {
      type: 'group_state',
      callId: call.id,
      members,
    });
  }
}

function removePlayerFromCalls(room, playerName) {
  const key = nameKey(playerName);
  for (const [id, call] of room.calls) {
    const wasMember = call.members.delete(key);
    for (const [invitee, inviter] of call.pending.entries()) {
      if (invitee === key || inviter === key) call.pending.delete(invitee);
    }
    if (wasMember) {
      if (call.members.size === 0) {
        room.calls.delete(id);
      } else {
        broadcastCall(room, call);
      }
    }
  }
}

function cleanupRoom(room) {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  for (const [key, member] of room.presence) {
    if (member.lastSeen < cutoff) {
      room.presence.delete(key);
      room.inbox.delete(key);
      removePlayerFromCalls(room, member.name);
    }
  }
}

function authenticated(body) {
  return body && typeof body === 'object' && body.token === VOICE_TOKEN;
}

function getSender(room, body) {
  const member = room.presence.get(nameKey(body.player));
  if (!member || member.session !== body.session) return null;
  return member;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function callLookup(room, callId) {
  return room.calls.get(callId);
}

function route(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    json(res, 405, { error: 'POST required' });
    return;
  }

  readJson(req).then((body) => {
    if (!authenticated(body)) {
      json(res, 401, { error: 'invalid voice token' });
      return;
    }
    if (!validText(body.room, 240) || !validText(body.player, 40) || !validText(body.session, 120)) {
      json(res, 400, { error: 'room, player and session are required' });
      return;
    }

    const room = roomFor(body.room);
    cleanupRoom(room);
    const playerKey = nameKey(body.player);

    if (req.url === '/v1/poll') {
      const previous = room.presence.get(playerKey);
      if (previous && previous.session !== body.session) {
        removePlayerFromCalls(room, previous.name);
      }
      room.presence.set(playerKey, {
        name: body.player,
        session: body.session,
        lastSeen: Date.now(),
      });
      const messages = room.inbox.get(playerKey) || [];
      room.inbox.set(playerKey, []);
      json(res, 200, {
        players: [...room.presence.values()].map((member) => member.name),
        messages,
      });
      return;
    }

    if (req.url === '/v1/goodbye') {
      const sender = getSender(room, body);
      if (sender) {
        room.presence.delete(playerKey);
        room.inbox.delete(playerKey);
        removePlayerFromCalls(room, sender.name);
      }
      json(res, 200, { ok: true });
      return;
    }

    const sender = getSender(room, body);
    if (!sender) {
      json(res, 401, { error: 'send a presence poll before signalling' });
      return;
    }

    if (req.url === '/v1/signal') {
      if (!validText(body.to, 40) || !validText(body.callId, 120) ||
          !['invite', 'answer', 'reject', 'mesh_offer', 'mesh_answer'].includes(body.type)) {
        json(res, 400, { error: 'invalid signal' });
        return;
      }
      if (body.sdp !== undefined && (typeof body.sdp !== 'string' || body.sdp.length > 180_000)) {
        json(res, 400, { error: 'invalid SDP' });
        return;
      }
      const call = callLookup(room, body.callId);
      if (!call) {
        json(res, 404, { error: 'voice call not found' });
        return;
      }
      const fromKey = nameKey(sender.name);
      const toKey = nameKey(body.to);
      if (body.type === 'invite') {
        if (call.members.size >= 32) {
          json(res, 409, { error: 'this group has reached the 32-player connection limit' });
          return;
        }
        if (!call.members.has(fromKey)) {
          json(res, 403, { error: 'only call members can invite players' });
          return;
        }
        if (call.members.has(toKey)) {
          json(res, 409, { error: 'player is already in this call' });
          return;
        }
        const recipient = room.presence.get(toKey);
        if (!recipient) {
          json(res, 404, { error: 'player is not online with voice chat enabled' });
          return;
        }
        call.pending.set(toKey, fromKey);
      } else if (body.type === 'answer' || body.type === 'reject') {
        if (call.pending.get(fromKey) !== toKey) {
          json(res, 403, { error: 'no matching invitation' });
          return;
        }
        if (body.type === 'reject') call.pending.delete(fromKey);
      } else {
        if (!call.members.has(fromKey) || !call.members.has(toKey)) {
          json(res, 403, { error: 'group link requires two current call members' });
          return;
        }
      }

      const recipient = room.presence.get(toKey);
      if (!recipient) {
        json(res, 404, { error: 'player is offline' });
        return;
      }
      queueMessage(room, recipient.name, {
        type: body.type,
        from: sender.name,
        to: recipient.name,
        callId: body.callId,
        sdp: body.sdp || null,
      });
      json(res, 200, { ok: true });
      return;
    }

    if (req.url === '/v1/call') {
      if (body.action === 'create') {
        const id = crypto.randomUUID();
        const call = {
          id,
          members: new Map([[playerKey, sender.name]]),
          pending: new Map(),
        };
        room.calls.set(id, call);
        json(res, 200, { callId: id, members: [sender.name] });
        return;
      }

      if (!validText(body.callId, 120)) {
        json(res, 400, { error: 'callId is required' });
        return;
      }
      const call = callLookup(room, body.callId);
      if (!call) {
        json(res, 404, { error: 'voice call not found' });
        return;
      }

      if (body.action === 'join') {
        if (!validText(body.member, 40) || !call.members.has(playerKey)) {
          json(res, 403, { error: 'only a call member can add an invited player' });
          return;
        }
        const memberKey = nameKey(body.member);
        if (call.pending.get(memberKey) !== playerKey) {
          json(res, 403, { error: 'there is no accepted invitation from this player' });
          return;
        }
        const online = room.presence.get(memberKey);
        if (!online) {
          call.pending.delete(memberKey);
          json(res, 404, { error: 'invited player went offline' });
          return;
        }
        call.pending.delete(memberKey);
        call.members.set(memberKey, online.name);
        broadcastCall(room, call);
        json(res, 200, { ok: true, members: [...call.members.values()] });
        return;
      }

      if (body.action === 'leave') {
        if (!call.members.has(playerKey)) {
          json(res, 200, { ok: true });
          return;
        }
        call.members.delete(playerKey);
        for (const [invitee, inviter] of call.pending.entries()) {
          if (invitee === playerKey || inviter === playerKey) call.pending.delete(invitee);
        }
        if (call.members.size === 0) {
          room.calls.delete(call.id);
          json(res, 200, { ok: true, members: [] });
        } else {
          broadcastCall(room, call);
          json(res, 200, { ok: true, members: [...call.members.values()] });
        }
        return;
      }

      json(res, 400, { error: 'unknown call action' });
      return;
    }

    json(res, 404, { error: 'route not found' });
  }).catch((error) => {
    json(res, 400, { error: error.message || 'invalid request' });
  });
}

const server = http.createServer(route);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Eagle Voice Chat signalling server listening on port ${PORT}`);
  console.log('Put it behind HTTPS before connecting from the game.');
});

