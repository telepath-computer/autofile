/** Exercise the URL adapter and real blob writer without a public network or photo. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { AddressInfo, LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { uploadBlob } from "../dist/mcp-upload.js";
import { openStore } from "./helpers/store.ts";

test("trusted URL streams bounded downloads, rechecking every hop", async t => {
  const root = await mkdtemp(join(tmpdir(), "autofile-url-"));
  const { autofile } = await openStore({ dataFolder: root, writeLockPath: join(root, "home/write.lock") });
  const previous = process.env.AUTOFILE_UPLOAD_HOSTS;
  t.after(async () => {
    if (previous === undefined) delete process.env.AUTOFILE_UPLOAD_HOSTS;
    else process.env.AUTOFILE_UPLOAD_HOSTS = previous;
    await autofile.close();
    await rm(root, { recursive: true, force: true });
  });
  const origin = "https://dl.example.test";
  const secret = "fixture-signature";
  const fields = { url: `${origin}/redirect?sig=${secret}` };
  const upload = (input = fields) => uploadBlob(autofile, input, {});
  const piece = Buffer.alloc(1024 * 1024, 0x73);
  const redirect: Record<string, string> = {
    '/redirect': 'https://asset.cdn.test/photo', '/loop': '/loop',
    '/downgrade': 'http://dl.example.test/photo', '/outside': 'https://notcdn.test/photo',
  };
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const path = req.url!.split('?')[0];
    seen.push(path);
    for (const h of ['cookie', 'authorization', 'referer', 'proxy-authorization']) assert.equal(req.headers[h], undefined);
    if (redirect[path]) {
      res.writeHead(302, { location: redirect[path], 'set-cookie': 'secret=1' }).end();
    } else if (path === '/declared') res.writeHead(200, { 'content-length': 80e6 }).end();
    else if (path === '/stall') res.write('first chunk');
    else if (path === '/encoding') res.writeHead(200, { 'content-encoding': 'gzip' }).end();
    else if (path === '/missing') res.writeHead(404).end();
    else {
      res.writeHead(200, { 'content-type': 'image/jpeg; fixture=1' });
      void pipeline(Readable.from(Array(path === '/huge' ? 65 : 28).fill(piece)), res).catch(() => {});
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  // Substitute the wire only: the production TLS request options and DNS
  // callback must approve the destination before our loopback fixture is used.
  let address = '93.184.216.34';
  t.mock.method(dns, 'lookup', (_name: string, options: object, cb: Function) => {
    assert.deepEqual(options, { family: 4 }); cb(null, address, 4);
  });
  t.mock.method(https, 'get', (url: URL, options: https.RequestOptions, cb: (r: IncomingMessage) => void) => {
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.family, 4);
    assert.deepEqual(options.headers, { 'Accept-Encoding': 'identity' });
    return http.get({ hostname: url.hostname, port: (server.address() as AddressInfo).port,
      path: url.pathname + url.search, family: 4, signal: options.signal, agent: false,
      lookup: ((name, opts, done) => options.lookup!(name, opts, (err, checked) => {
        if (!err) assert.equal(checked, address);
        done(err, err ? '' : '127.0.0.1', 4);
      })) satisfies LookupFunction,
    }, cb);
  });
  delete process.env.AUTOFILE_UPLOAD_HOSTS;
  await assert.rejects(upload(), /trusted HTTPS/);
  process.env.AUTOFILE_UPLOAD_HOSTS = 'dl.example.test,*.cdn.test';
  for (const url of ['http://dl.example.test', 'https://dl.example.test:88', 'file:///etc/passwd',
    'https://user:pass@dl.example.test', 'https://dl.example.test.evil.test', 'https://127.0.0.1']) {
    await assert.rejects(upload({ url }), /trusted HTTPS/);
  }
  for (const extra of [{ path: '/tmp/local' }, { base64: '' }]) {
    await assert.rejects(upload({ ...fields, ...extra }), /exactly one/);
  }
  for (address of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '100.64.0.1', '::1']) {
    await assert.rejects(upload(), { message: 'URL upload failed' });
  }
  assert.deepEqual(seen, []);
  address = '93.184.216.34';
  const hash = createHash('sha256');
  for (let i = 0; i < 28; i++) hash.update(piece);
  const name = hash.digest('hex') + '.jpg';
  assert.deepEqual(await upload(), { uri: 'autofile:///blobs/' + name });
  assert.deepEqual(seen, ['/redirect', '/photo']);
  for (const path of ['/loop', '/downgrade', '/outside', '/huge', '/declared', '/encoding', '/missing']) {
    await assert.rejects(upload({ url: `${origin}${path}?sig=${secret}` }), e => e instanceof Error && !e.message.includes(secret));
  }
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { assert.equal(ms, 120_000); return timeout(100); });
  await assert.rejects(upload({ url: origin + '/stall' }));
  assert.equal(seen.filter(p => p === '/loop').length, 4);
  assert.equal(seen.filter(p => p === '/photo').length, 1);
  assert.deepEqual(await readdir(join(root, 'blobs')), [name]);
});
