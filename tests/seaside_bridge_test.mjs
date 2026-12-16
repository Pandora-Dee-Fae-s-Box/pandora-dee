import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Polyfills for the browser IIFE under Node.
globalThis.atob = (s) => Buffer.from(s, 'base64').toString('binary');
globalThis.Blob = class Blob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } };

// Load the module.
const code = readFileSync('app/modules/seaside_bridge.js', 'utf8');
eval(code);

const { SeasideBridge } = globalThis;

let lastFetch = null;
let nextResponse = null;

globalThis.fetch = async (url, init) => {
  lastFetch = { url, init };
  const body = nextResponse?.body ?? '{}';
  const status = nextResponse?.status ?? 200;
  const headers = new Map(Object.entries(nextResponse?.headers ?? {}));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => headers.get(k) ?? null,
      has: (k) => headers.has(k),
    },
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
  };
};

function reset(response) {
  lastFetch = null;
  nextResponse = response;
}

// ---------- routes ----------
reset({ body: { api: [{ path: '/api/relay', about: 'relay' }] } });
const bridge = new SeasideBridge('http://seaside.test:8080', { token: 'tk' });
const routes = await bridge.routes();
assert.deepEqual(routes.api[0].path, '/api/relay');
assert.equal(lastFetch.url, 'http://seaside.test:8080/api/');
assert.equal(lastFetch.init.headers.Authorization, 'Bearer tk');

// ---------- desk + makePictures ----------
const deskState = {
  media: {
    engines: {
      images: [{ id: 'dt', name: 'Draw Things', kind: 'a1111', url: 'http://mac:7860', enabled: true, steps: 20 }],
      songs: [],
    },
  },
};
assert.ok(bridge.imageEngine(deskState, 'a1111'));
const imageEngine = bridge.imageEngine(deskState, 'a1111');

reset({
  body: { images: [Buffer.from('fake-png').toString('base64')] },
  headers: { 'X-Relay-Status': '200' },
});
const pics = await bridge.makePictures({ prompt: 'a black cat', width: 512, height: 512 }, { engine: imageEngine });
assert.equal(pics.length, 1);
assert.equal(lastFetch.url, 'http://seaside.test:8080/api/relay');
const relayBody = JSON.parse(lastFetch.init.body);
assert.equal(relayBody.url, 'http://mac:7860/sdapi/v1/txt2img');
const relayPayload = JSON.parse(relayBody.body);
assert.equal(relayPayload.prompt, 'a black cat');

// ---------- makeSong ----------
const songDesk = {
  media: {
    engines: {
      images: [],
      songs: [{ id: 'mlx', name: 'MLX Music', kind: 'mlx-serve', url: 'http://mac:11235', enabled: true }],
    },
  },
};
assert.ok(bridge.songEngine(songDesk, 'mlx-serve'));
const songEngine = bridge.songEngine(songDesk, 'mlx-serve');

reset({ body: { id: 'job-42' } });
const song = await bridge.makeSong({ title: 'Moon Waltz', style: 'jazz piano', lyrics: '[Verse]\nMoonlight', seconds: 45 }, { engine: songEngine });
assert.equal(song.id, 'job-42');
assert.equal(lastFetch.url, 'http://seaside.test:8080/api/music/fetch-song');
const songBody = JSON.parse(lastFetch.init.body);
assert.equal(songBody.url, 'http://mac:11235/v1/audio/music-generations');
assert.equal(songBody.body.title, 'Moon Waltz');

console.log('ALL PASS');
