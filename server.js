// server.js — Word5 multi-sala con MONITOREO, REGISTRO, TURNOS y MODO (letras/números)
// Express + ws

import http from 'http';
import path from 'path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = '0.0.0.0';
const PORT = process.env.PORT || 8000;
const LONGITUD = 5;

// rooms: code -> {
//   players: Map(name->{ws}), admin: string|null, phase: 'lobby'|'playing',
//   secret: string|null, config: { mode: 'letters'|'numbers' },
//   turns: { order: string[], idx: number }
// }
const rooms = new Map();

// registry: code -> { code, createdAt, closedAt|null, participants:Set<string>, rounds:number, winners: Array<{player, word, at}> }
const registry = new Map();

function getRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    room = {
      players: new Map(),
      admin: null,
      phase: 'lobby',
      secret: null,
      config: { mode: 'letters' },
      turns: { order: [], idx: 0 },
    };
    rooms.set(code, room);
    if (!registry.has(code)) {
      registry.set(code, { code, createdAt: new Date().toISOString(), closedAt: null, participants: new Set(), rounds: 0, winners: [] });
    } else {
      const r = registry.get(code);
      r.closedAt = null;
    }
  }
  return room;
}

function removeRoomIfEmpty(code) {
  const r = rooms.get(code);
  if (r && r.players.size === 0) {
    rooms.delete(code);
    const rec = registry.get(code);
    if (rec) rec.closedAt = new Date().toISOString();
  }
}

// Utilidades
function generarPalabra(n = LONGITUD) {
  const letras = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const arr = letras.split('');
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, n).join('');
}
function generarNumero(n = LONGITUD) {
  const digits = '0123456789'.split('');
  for (let i = digits.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [digits[i], digits[j]] = [digits[j], digits[i]];
  }
  return digits.slice(0, n).join('');
}
function comparar(pUsuario, pSecreta) {
  const exactas = [...pUsuario].reduce((acc, ch, i) => acc + (ch === pSecreta[i] ? 1 : 0), 0);
  let acertadas = 0;
  new Set(pUsuario).forEach((letra) => {
    const a = pUsuario.split(letra).length - 1;
    const b = pSecreta.split(letra).length - 1;
    acertadas += Math.min(a, b);
  });
  return { exactas, acertadas };
}
function validaEntrada(mode, palabra) {
  if (palabra.length !== LONGITUD) return false;
  if (mode === 'letters') {
    if (!/^[A-Z]+$/.test(palabra)) return false;
  } else {
    if (!/^\d+$/.test(palabra)) return false;
  }
  if (new Set(palabra).size !== LONGITUD) return false;
  return true;
}
function nombres(room) { return [...room.players.keys()]; }
function ensureAdmin(room) { if (!room.admin) room.admin = nombres(room)[0] || null; }
function broadcastRoom(code, payload) {
  const room = rooms.get(code);
  if (!room) return;
  const msg = JSON.stringify(payload);
  for (const { ws } of room.players.values()) {
    if (ws.readyState === 1) {
      try { ws.send(msg); } catch {}
    }
  }
}

// HTTP estático + API monitoreo básica
const app = express();
app.use(express.static(path.join(__dirname, 'static')));

app.get('/api/rooms', (_req, res) => {
  const list = [];
  for (const [code, r] of rooms) {
    list.push({
      code,
      phase: r.phase,
      admin: r.admin,
      mode: r.config?.mode || 'letters',
      turn: r.turns.order[r.turns.idx] || null,
      players: nombres(r),
      playerCount: r.players.size,
    });
  }
  res.json({ rooms: list, total: list.length });
});
app.get('/api/registry', (_req, res) => {
  const list = [];
  for (const [, rec] of registry) {
    list.push({
      code: rec.code,
      createdAt: rec.createdAt,
      closedAt: rec.closedAt,
      rounds: rec.rounds,
      winners: rec.winners,
      participants: [...rec.participants],
    });
  }
  list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  res.json({ registry: list, total: list.length });
});
app.get('/health', (_req, res) => res.json({ status: 'ok', rooms: rooms.size }));

const server = http.createServer(app);

// WebSocket
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  let nombre = null;
  let code = null; // sala

  const enviar = (obj) => { try { ws.send(JSON.stringify(obj)); } catch {} };

  // JOIN
  ws.once('message', (buf) => {
    let data; try { data = JSON.parse(buf.toString()); } catch { enviar({ type: 'error', message: 'JSON inválido' }); ws.close(); return; }
    if (data.type !== 'join' || !data.name || !data.code) { enviar({ type: 'error', message: "Falta 'join' con {name, code}" }); ws.close(); return; }

    nombre = String(data.name).trim();
    code = String(data.code).trim().toUpperCase();
    if (!nombre) { enviar({ type: 'error', message: 'Nombre vacío' }); ws.close(); return; }
    if (!/^[A-Z0-9]{3,8}$/.test(code)) { enviar({ type: 'error', message: 'Código inválido (3-8 alfanumérico)' }); ws.close(); return; }

    const room = getRoom(code);
    if (room.players.has(nombre)) { enviar({ type: 'error', message: 'Nombre en uso en esta sala' }); ws.close(); return; }

    room.players.set(nombre, { ws });
    ensureAdmin(room);
    if (room.phase === 'lobby' && !room.turns.order.includes(nombre)) {
      room.turns.order.push(nombre);
    }

    const rec = registry.get(code);
    if (rec) rec.participants.add(nombre);

    // incluye "me" para que el cliente sepa quién es
    enviar({
  type: 'system',
  event: 'welcome',
  role: (nombre === room.admin ? 'admin' : 'player'),
  phase: room.phase,
  players: nombres(room),
  admin: room.admin,
  code,
  mode: room.config.mode,              // si tenés modo
  turn: room.turns?.order?.[room.turns.idx] || null, // si ya manejás turnos
  me: nombre                           // <-- CLAVE
});


    broadcastRoom(code, { type: 'system', event: 'join', player: nombre, players: nombres(room), admin: room.admin, phase: room.phase, code, mode: room.config.mode, turn: room.turns.order[room.turns.idx] || null });

    // Mensajes
    ws.on('message', (buf2) => {
      let msg; try { msg = JSON.parse(buf2.toString()); } catch { enviar({ type: 'error', message: 'JSON inválido' }); return; }
      const r = rooms.get(code); if (!r) { enviar({ type: 'error', message: 'Sala inexistente' }); return; }

      // Admin: configurar modo antes de iniciar
      if (msg.type === 'set_mode') {
        if (nombre !== r.admin) { enviar({ type: 'error', message: 'Sólo el admin puede configurar' }); return; }
        const m = (msg.mode === 'numbers') ? 'numbers' : 'letters';
        if (r.phase !== 'lobby') { enviar({ type: 'error', message: 'Sólo en lobby' }); return; }
        r.config.mode = m;
        broadcastRoom(code, { type: 'system', event: 'lobby_update', players: nombres(r), admin: r.admin, phase: r.phase, code, mode: r.config.mode, turn: r.turns.order[r.turns.idx] || null });
        return;
      }

      // Admin: iniciar partida
      if (msg.type === 'start_game') {
        if (nombre !== r.admin) { enviar({ type: 'error', message: 'Sólo el admin puede iniciar' }); return; }
        if (r.phase === 'playing') { enviar({ type: 'error', message: 'La partida ya está en juego' }); return; }
        if (r.players.size < 1) { enviar({ type: 'error', message: 'Se requiere al menos 1 jugador' }); return; }
        r.turns.order = nombres(r);
        r.turns.idx = 0;
        r.phase = 'playing';
        r.secret = (r.config.mode === 'numbers') ? generarNumero() : generarPalabra();
        broadcastRoom(code, { type: 'system', event: 'game_started', code, mode: r.config.mode });
        broadcastRoom(code, { type: 'system', event: 'turn_update', player: r.turns.order[r.turns.idx], code });
        return;
      }

      // Intento (respeta turnos)
      if (msg.type === 'guess') {
        if (r.phase !== 'playing') { enviar({ type: 'error', message: 'La partida no ha comenzado' }); return; }
        const actual = r.turns.order[r.turns.idx];
        if (nombre !== actual) { enviar({ type: 'error', message: 'No es tu turno' }); return; }

        const palabra = String(msg.word || '').toUpperCase();
        if (!validaEntrada(r.config.mode, palabra)) {
          enviar({ type: 'error', message: r.config.mode === 'numbers' ? 'Número inválido. 5 dígitos diferentes' : 'Palabra inválida. 5 letras diferentes' });
          return;
        }
        const { exactas, acertadas } = comparar(palabra, r.secret);

        if (exactas === LONGITUD) {
          // privado al jugador su intento + resultado
          enviar({ type: 'result_self', player: nombre, word: palabra, correctas: acertadas, exactas });
          broadcastRoom(code, { type: 'winner', player: nombre, word: r.secret, code });
          const rec2 = registry.get(code);
          if (rec2) {
            rec2.rounds += 1;
            rec2.winners.push({ player: nombre, word: r.secret, at: new Date().toISOString() });
          }
          r.phase = 'lobby';
          r.secret = null;
          broadcastRoom(code, { type: 'system', event: 'lobby_update', players: nombres(r), admin: r.admin, phase: r.phase, code, mode: r.config.mode, turn: null });
          return;
        }

        // privado al jugador (incluye su palabra)
        enviar({ type: 'result_self', player: nombre, word: palabra, correctas: acertadas, exactas });
        // para el resto sin la palabra
        for (const [n, p] of r.players.entries()) {
          if (n === nombre) continue;
          try { p.ws.send(JSON.stringify({ type: 'result', player: nombre, correctas: acertadas, exactas })); } catch {}
        }

        // siguiente turno
        if (r.turns.order.length > 0) {
          r.turns.idx = (r.turns.idx + 1) % r.turns.order.length;
          broadcastRoom(code, { type: 'system', event: 'turn_update', player: r.turns.order[r.turns.idx], code });
        }
        return;
      }

      // Admin: promover
      if (msg.type === 'promote_admin') {
        if (nombre !== r.admin) { enviar({ type: 'error', message: 'Sólo el admin puede promover' }); return; }
        const target = String(msg.to || '').trim();
        if (!r.players.has(target)) { enviar({ type: 'error', message: 'Jugador no encontrado' }); return; }
        r.admin = target;
        broadcastRoom(code, { type: 'system', event: 'lobby_update', players: nombres(r), admin: r.admin, phase: r.phase, code, mode: r.config.mode, turn: r.turns.order[r.turns.idx] || null });
        return;
      }

      enviar({ type: 'error', message: 'Mensaje desconocido' });
    });
  });

  ws.on('close', () => {
    if (!nombre || !code) return;
    const r = rooms.get(code);
    if (!r) return;
    if (r.players.has(nombre)) {
      r.players.delete(nombre);
      // quitar de turnos
      const i = r.turns.order.indexOf(nombre);
      if (i !== -1) {
        const wasCurrent = (i === r.turns.idx);
        r.turns.order.splice(i, 1);
        if (r.turns.order.length === 0) {
          r.turns.idx = 0;
        } else if (i < r.turns.idx || (wasCurrent && r.turns.idx === r.turns.order.length)) {
          r.turns.idx = r.turns.idx % r.turns.order.length;
        } else if (wasCurrent) {
          r.turns.idx = r.turns.idx % r.turns.order.length;
          broadcastRoom(code, { type: 'system', event: 'turn_update', player: r.turns.order[r.turns.idx], code });
        }
      }

      if (r.admin === nombre) {
        r.admin = nombres(r)[0] || null;
      }
      broadcastRoom(code, { type: 'system', event: 'leave', player: nombre, players: nombres(r), admin: r.admin, phase: r.phase, code, mode: r.config.mode, turn: r.turns.order[r.turns.idx] || null });
      if (r.players.size === 0) {
        r.phase = 'lobby';
        r.secret = null;
        removeRoomIfEmpty(code);
      }
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Word5 multi-sala + monitoreo + turnos en http://localhost:${PORT}`);
});
