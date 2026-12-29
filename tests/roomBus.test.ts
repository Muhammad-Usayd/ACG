import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RespStreamParser, createRoomBus, encodeRespCommand } from '../server/roomBus.ts';

describe('RoomBus and RESP2 protocol', () => {
  it('encodes RESP2 commands properly', () => {
    const encoded = encodeRespCommand(['PUBLISH', 'redline:room:ABC:evt', '{"ok":true}']);
    expect(encoded.toString('utf8')).toBe(
      '*3\r\n$7\r\nPUBLISH\r\n$20\r\nredline:room:ABC:evt\r\n$11\r\n{"ok":true}\r\n'
    );
  });

  it('parses chunked RESP2 frames including arrays, integers, and nulls', () => {
    const parser = new RespStreamParser();
    const raw = Buffer.from(
      '*3\r\n$7\r\nmessage\r\n$7\r\nchan:01\r\n$5\r\nhello\r\n:42\r\n$-1\r\n+OK\r\n',
      'utf8'
    );

    const parsed: unknown[] = [];
    for (let i = 0; i < raw.length; i += 7) {
      parsed.push(...parser.push(raw.subarray(i, i + 7)));
    }

    expect(parsed).toEqual([
      ['message', 'chan:01', 'hello'],
      42,
      null,
      'OK',
    ]);
  });

  it('returns LocalRoomBus when REDIS_URL is absent or invalid', async () => {
    const local = createRoomBus('');
    expect(local.isDistributed).toBe(false);
    await local.subscribe('test:ch', () => {});
    await local.publish('test:ch', 'msg');
    await local.unsubscribe('test:ch');
    await local.close();

    const fallback = createRoomBus('http://not-redis');
    expect(fallback.isDistributed).toBe(false);
    await fallback.close();
  });

  describe('RedisRoomBus pub/sub round-trip', () => {
    let server: net.Server;
    let port = 0;
    const subscribers = new Map<string, Set<net.Socket>>();
    const activeSockets = new Set<net.Socket>();
    const authCommands: string[][] = [];

    beforeAll(async () => {
      server = net.createServer((sock) => {
        activeSockets.add(sock);
        const parser = new RespStreamParser();
        sock.on('data', (chunk) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          for (const frame of parser.push(buf)) {
            if (!Array.isArray(frame) || frame.length === 0) continue;
            const args = frame.map((item) => String(item ?? ''));
            const cmd = args[0].toUpperCase();
            if (cmd === 'AUTH') {
              authCommands.push(args);
              sock.write('+OK\r\n');
            } else if (cmd === 'SUBSCRIBE') {
              for (const channel of args.slice(1)) {
                let set = subscribers.get(channel);
                if (!set) {
                  set = new Set();
                  subscribers.set(channel, set);
                }
                set.add(sock);
                sock.write(encodeRespCommand(['subscribe', channel, '1']));
              }
            } else if (cmd === 'UNSUBSCRIBE') {
              for (const channel of args.slice(1)) {
                subscribers.get(channel)?.delete(sock);
              }
            } else if (cmd === 'PUBLISH' && args.length >= 3) {
              const [, channel, payload] = args;
              const targets = subscribers.get(channel);
              let count = 0;
              if (targets) {
                for (const target of targets) {
                  if (!target.destroyed) {
                    target.write(encodeRespCommand(['message', channel, payload]));
                    count += 1;
                  }
                }
              }
              sock.write(`:${count}\r\n`);
            }
          }
        });
        sock.on('close', () => {
          activeSockets.delete(sock);
          for (const set of subscribers.values()) {
            set.delete(sock);
          }
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          port = typeof addr === 'object' && addr ? addr.port : 0;
          resolve();
        });
      });
    });

    afterAll(async () => {
      for (const s of activeSockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });

    it('publishes and receives messages across two RedisRoomBus instances', async () => {
      const busA = createRoomBus(`redis://:secretpass@127.0.0.1:${port}/0`);
      const busB = createRoomBus(`redis://:secretpass@127.0.0.1:${port}/0`);
      expect(busA.isDistributed).toBe(true);
      expect(busB.isDistributed).toBe(true);

      const received: string[] = [];
      await new Promise((r) => setTimeout(r, 80));

      await busB.subscribe('redline:room:TEST99:evt', (msg) => {
        received.push(msg);
      });
      await new Promise((r) => setTimeout(r, 50));

      await busA.publish('redline:room:TEST99:evt', JSON.stringify({ kind: 'ping', seq: 1 }));
      await new Promise((r) => setTimeout(r, 80));

      expect(received).toEqual([JSON.stringify({ kind: 'ping', seq: 1 })]);
      expect(authCommands.some((a) => a[0] === 'AUTH' && a[1] === 'secretpass')).toBe(true);

      await busB.unsubscribe('redline:room:TEST99:evt');
      await busA.close();
      await busB.close();
    });
  });
});
