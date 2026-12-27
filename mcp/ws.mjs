// A small WebSocket server (RFC 6455) with no dependencies, for the live link to the Maddie app.
// Text messages only. Listens on 127.0.0.1, so only this computer can connect, and only pages
// from Maddie's own sites (plus localhost) may connect from a browser.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 32 * 1024 * 1024;

/** Sites whose pages may link. A browser always sends Origin; other programs on this computer may leave it off. */
const DEFAULT_ORIGINS = [
  /^https:\/\/tasteee\.github\.io$/,
  /^https:\/\/([a-z0-9-]+\.)?tasteee-maddie\.pages\.dev$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
];

export function isAllowedOrigin(origin, extra = []) {
  if (origin === undefined) return true;
  return DEFAULT_ORIGINS.some((pattern) => pattern.test(origin)) || extra.includes(origin);
}

function frame(opcode, payload) {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
    : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
  return Buffer.concat([head, payload]);
}

function wrap(socket, { onMessage, onClose }) {
  let buffer = Buffer.alloc(0);
  let parts = [];
  let closed = false;
  const connection = {
    send(text) {
      if (!closed) socket.write(frame(0x1, Buffer.from(text, 'utf8')));
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      const body = Buffer.alloc(2 + Buffer.byteLength(reason));
      body.writeUInt16BE(code, 0);
      body.write(reason, 2);
      socket.write(frame(0x8, body));
      finish();
      socket.end();
    },
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    onClose(connection);
  };
  // Pings keep the link open through sleeping tabs and idle timeouts.
  const keepAlive = setInterval(() => !closed && socket.write(frame(0x9, Buffer.alloc(0))), 25_000);

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (!masked || length > MAX_MESSAGE) return connection.close(1002, 'Bad frame');
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 0x8) return connection.close(1000);
      if (opcode === 0x9) socket.write(frame(0xa, payload));
      if (opcode === 0x1 || opcode === 0x0) {
        parts.push(payload);
        if (parts.reduce((sum, part) => sum + part.length, 0) > MAX_MESSAGE) return connection.close(1009, 'Too big');
        if (fin) {
          const text = Buffer.concat(parts).toString('utf8');
          parts = [];
          onMessage(connection, text);
        }
      }
    }
  });
  socket.on('close', finish);
  socket.on('error', finish);
  return connection;
}

/**
 * Listen for the Maddie app. If the port is taken (another AI app already runs this server),
 * keep trying every few seconds, so the link starts once that one closes.
 */
export function startLiveServer({ port, origins = [], onConnect, onMessage, onClose, log }) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Maddie MCP live link. Turn on "Live link to AI" in Maddie\'s Project menu.\n');
  });
  server.on('upgrade', (request, socket) => {
    const key = request.headers['sec-websocket-key'];
    const origin = request.headers.origin;
    const isWebSocket = String(request.headers.upgrade).toLowerCase() === 'websocket' && typeof key === 'string';
    if (!isWebSocket || !isAllowedOrigin(origin, origins)) {
      log(`refused a live link from ${origin ?? 'an unknown page'}`);
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    const connection = wrap(socket, { onMessage, onClose });
    onConnect(connection, origin);
  });
  let retry;
  let isLogged = false;
  server.on('error', (error) => {
    if (error.code !== 'EADDRINUSE') return log(`live link stopped: ${error.message}`);
    if (!isLogged) log(`port ${port} is in use (is another copy of this server running?), retrying`);
    isLogged = true;
    retry = setTimeout(listen, 5000);
  });
  server.on('listening', () => log(`live link listening on ws://127.0.0.1:${port}`));
  const listen = () => server.listen(port, '127.0.0.1');
  listen();
  return {
    close() {
      clearTimeout(retry);
      server.close();
    },
  };
}
