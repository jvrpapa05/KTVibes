// karaoke-server: parallel video downloads for a TV that reaches the server through the public name.
//
// Through the Pangolin tunnel every single connection is held to about 70 KB/s, but several at once add up (four
// gave ~280 KB/s, measured 2026-12-01). A <video> element streams over one connection, so a song's video stalls.
// This service worker answers the video's range requests itself: it fetches the bytes as small pieces, several at
// once, and hands them back in order, while fetching the pieces just ahead. It is registered only when the page was
// opened through a public name (tv.js); on the LAN nothing changes.
//
// Only videos are handled (/media/<id>/video*.mp4 and /scenery/*.mp4); the audio stems are small enough for one
// connection. Anything unexpected (no range, a server answer that isn't 206, an error) falls back to a plain fetch.

const PIECE = 256 * 1024;   // bytes per request: small, so the first one arrives quickly even at 70 KB/s
// Pieces downloading at once, over all videos; the video read most recently goes first, so a hidden one can't crowd it
// out. 4 leaves 2 of a browser's 6 HTTP/1.1 connections for the audio; over HTTP/2 (the public name, through Traefik)
// there's no such limit and tv.js asks for 16. It comes in the worker's own address (/sw.js?parallel=16), so a worker
// the browser stopped and started again still knows it (1.47.1: a message alone was lost, and 16 was over the old cap).
const MAX_PARALLEL = 24;
const clampParallel = n => (n >= 1 && n <= MAX_PARALLEL ? Math.round(n) : null);
let PARALLEL = clampParallel(Number(new URL(location.href).searchParams.get('parallel'))) || 4;
const TRIES = 3;            // a piece that fails (a dropped connection, a 5xx from the tunnel) is asked for again
const WINDOW = 16;          // pieces in one answer to the video (4 MB); the video then asks for the next range
const AHEAD = 32;           // pieces kept downloading ahead of what the video is reading (8 MB)
const KEEP_BEHIND = 4;      // pieces kept behind the read position (small seeks back)
const HEAD = 16;            // a file's first pieces (4 MB, where the index of a faststart MP4 is) are kept while the file is:
                            // the three scenery films serve every lyric-video song, each from a different place
const FORGET_AFTER = 120e3; // ms: a song video nobody has read for this long is dropped from memory
const FORGET_SCENERY = 30 * 60e3;  // ... and a scenery film

const files = new Map();    // url -> {url, total, type, pieces: Map(index -> {promise, started, index, file}), used}
let queue = [], active = 0; // pieces waiting to start, and pieces downloading, over all videos

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  const n = clampParallel(Number(event.data?.parallel));
  if (n) { PARALLEL = n; pump(); }
  // the TV reports what the worker really uses
  event.ports?.[0]?.postMessage({parallel: PARALLEL});
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== location.origin || !/^\/(media\/[^/]+\/video(-30|-hi)?\.mp4|scenery\/[^/]+\.mp4)$/.test(url.pathname)) return;
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range') || '');
  if (!range) return;
  event.respondWith(answer(url.href, Number(range[1]), range[2] === '' ? null : Number(range[2])).catch(() => fetch(request)));
});

function file(url) {
  let f = files.get(url);
  if (!f) files.set(url, f = {url, total: null, type: 'video/mp4', pieces: new Map(), used: Date.now(), at: 0});
  f.used = Date.now();
  for (const [other, g] of files) if (Date.now() - g.used > (other.includes('/scenery/') ? FORGET_SCENERY : FORGET_AFTER)) files.delete(other);
  return f;
}

// One piece: [index*PIECE, (index+1)*PIECE-1], as bytes. At most PARALLEL download at once (see pump).
function piece(url, f, index) {
  let p = f.pieces.get(index);
  if (p) return p.promise;
  let resolve, reject;
  p = {promise: new Promise((ok, no) => { resolve = ok; reject = no; }), started: false, index, file: f};
  p.run = async () => {
    p.started = true; active++;
    try {
      const start = index * PIECE, end = f.total ? Math.min(start + PIECE, f.total) - 1 : start + PIECE - 1;
      for (let attempt = 1; ; attempt++) {
        try {
          const response = await fetch(url, {headers: {range: `bytes=${start}-${end}`}, cache: 'no-store'});
          if (response.status !== 206) throw Object.assign(new Error(`status ${response.status}`), {retry: response.status >= 500});
          const total = Number((response.headers.get('content-range') || '').split('/')[1]);
          if (!total) throw new Error('no length');
          if (f.total && f.total !== total) { f.pieces.clear(); f.total = total; throw new Error('the file changed'); }
          f.total = total; f.type = response.headers.get('content-type') || f.type;
          resolve(new Uint8Array(await response.arrayBuffer()));
          break;
        } catch (error) {
          // a network error (TypeError) or a 5xx is worth another go; a 404 or a changed file is not
          if (attempt >= TRIES || !(error instanceof TypeError || error.retry)) throw error;
          await new Promise(ok => setTimeout(ok, 500 * attempt));
        }
      }
    } catch (error) {
      f.pieces.delete(index); reject(error);
    } finally {
      active--; pump();
    }
  };
  p.promise.catch(() => {});
  f.pieces.set(index, p); queue.push(p); pump();
  return p.promise;
}

// Start waiting pieces: the most recently read video first; within a video, from where it reads now (`at`) onwards.
function pump() {
  queue = queue.filter(p => !p.started && files.get(p.file.url) === p.file && p.file.pieces.get(p.index) === p);
  const order = p => p.index >= p.file.at ? p.index - p.file.at : 1e9 + p.file.at - p.index;
  queue.sort((a, b) => b.file.used - a.file.used || order(a) - order(b));
  while (active < PARALLEL && queue.length) queue.shift().run();
}

// Keep what the video will read next, forget the rest (a seek elsewhere also cancels pieces not yet started).
function focus(f, first) {
  const last = f.total ? Math.ceil(f.total / PIECE) - 1 : first + AHEAD;
  for (const [index, p] of f.pieces) {
    if (index >= HEAD && (index < first - KEEP_BEHIND || index > first + AHEAD)) {
      if (!p.started) f.pieces.delete(index);
      else if (index < first - KEEP_BEHIND) p.promise.then(() => f.pieces.get(index) === p && f.pieces.delete(index), () => {});
    }
  }
  return last;
}

async function answer(url, start, end) {
  const f = file(url), first = Math.floor(start / PIECE);
  f.at = first; focus(f, first);                      // a jump: drop what was queued for the old place before asking
  const head = await piece(url, f, first);            // also learns the file's length
  if (start >= f.total) return new Response(null, {status: 416, headers: {'content-range': `bytes */${f.total}`}});
  const lastPiece = focus(f, first);
  const stop = Math.min(end ?? Infinity, (first + WINDOW) * PIECE - 1, f.total - 1);
  const wanted = Math.floor(stop / PIECE);
  for (let i = first + 1; i <= Math.min(first + AHEAD, lastPiece); i++) piece(url, f, i);
  let i = first;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (i > wanted) return controller.close();
        const bytes = i === first ? head : await piece(url, f, i);
        const from = i === first ? start - first * PIECE : 0, to = Math.min(bytes.length, stop - i * PIECE + 1);
        controller.enqueue(bytes.subarray(from, to));
        i++; f.used = Date.now();
      } catch (error) { controller.error(error); }
    },
  });
  return new Response(body, {status: 206, headers: {
    'content-type': f.type, 'accept-ranges': 'bytes', 'content-length': String(stop - start + 1),
    'content-range': `bytes ${start}-${stop}/${f.total}`, 'cache-control': 'no-store'}});
}
