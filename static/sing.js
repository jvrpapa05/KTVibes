// karaoke-server (EXPERIMENTAL, user 2026-12-02): the singer's own phone as a mic.
//
// 1. Scoring. While your song is on stage, your phone listens (nothing is recorded, sent or kept: the sound is analysed
//    here, 25 times a second) and follows the pitch you sing. It compares it with the song's melody (melody.json, read
//    from the separated lead vocal when the song was prepared). Any octave counts, so everyone sings in their own range.
//    At the end the phone sends one number, the score, and the TV shows it. "Score me" switches it off for this phone.
// 2. Live mic (trial). Your voice goes straight to the TV (WebRTC, same Wi-Fi) and plays through its speakers. Expect a
//    delay of roughly 0.15-0.3 s and, with the phone near the speakers, howling: keep the volume low. Off by default.
//
// The phone's mic also hears the speakers. Only sound clearly louder than the room between lines counts as your
// singing, so hold the phone close, like a mic.

import {$} from './shared.js';

const SCORE_ON = 'karaoke.score', LIVE_ON = 'karaoke.livemic', LEVEL = 'karaoke.miclevel';
const TICK = 40;            // ms between pitch readings
const WINDOW = 0.28;        // s: the sung note may be this far from the melody's moment (reaction time, clock skew)
const LOUDER = 2.2;         // your voice must be this many times the room's level between lines
const FLOOR = 0.004;        // ... and at least this loud (RMS, 0-1)
const MIN_SUNG = 0.25;      // below this share of the melody sung, no score ("couldn't hear you")
const MIN_HEARD = 0.75;     // the phone must have listened through this share of the melody (not joined late, not skipped)

const store = {
  get(key, fallback) { try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} },
};

let io = null;              // {send, singer, device, toast, state}
let stream = null, ctx = null, analyser = null, samples = null, timer = null, wake = null, starting = false;
let melody = null, melodyFor = null, run = null, lastResult = null;
let pc = null, pcKey = null, micLevel = store.get(LEVEL, 0.8);

export const scoreOn = () => store.get(SCORE_ON, true);
const liveOn = () => store.get(LIVE_ON, false);
const listening = () => !!stream;

// ---------------------------------------------------------------------------------------------------------------- pitch
// YIN (de Cheveigné & Kawahara 2002): the fundamental frequency of a short window, or 0 when it isn't clearly pitched.
export function yin(buffer, rate, threshold = 0.15) {
  const half = buffer.length >> 1, diff = new Float32Array(half);
  const minTau = Math.floor(rate / 1050), maxTau = Math.min(half - 1, Math.ceil(rate / 65));
  for (let tau = 1; tau <= maxTau; tau++) {
    let sum = 0;
    for (let i = 0; i < half; i++) { const d = buffer[i] - buffer[i + tau]; sum += d * d; }
    diff[tau] = sum;
  }
  let running = 0, tau = -1;
  diff[0] = 1;
  for (let t = 1; t <= maxTau; t++) {
    running += diff[t]; diff[t] = running ? diff[t] * t / running : 1;
    if (t >= minTau && tau < 0 && diff[t] < threshold) { while (t + 1 <= maxTau && diff[t + 1] < diff[t]) t++; tau = t; break; }
  }
  if (tau < 0) return 0;
  const a = diff[tau - 1] ?? diff[tau], b = diff[tau], c = diff[tau + 1] ?? diff[tau], shift = (a - c) / (2 * (a - 2 * b + c) || 1);
  return rate / (tau + (Number.isFinite(shift) ? shift : 0));
}
const quantile = (list, q) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * q)];
const midiOf = f => 69 + 12 * Math.log2(f / 440);
// how far apart two notes are in semitones, ignoring octaves (0-6)
export const apart = (a, b) => { const d = Math.abs(a - b) % 12; return Math.min(d, 12 - d); };
// credit for one sung moment: within a semitone is a hit; a little more is half
export const credit = semitones => semitones <= 1 ? 1 : semitones <= 2 ? 0.5 : semitones <= 3 ? 0.15 : 0;
// 0-100 from the share of the melody sung and how much of that was in tune. Generous, like a karaoke machine.
export function scoreOf(sung, pitch) {
  const raw = Math.sqrt(Math.min(1, sung / 0.85)) * (0.25 + 0.75 * pitch);
  return Math.max(40, Math.min(100, Math.round(40 + 62 * raw)));
}

// --------------------------------------------------------------------------------------------------------- the panel
export function initSing(api) {
  io = api;
  $('sing-start').onclick = () => start(true);
  $('sing-score').onclick = () => { store.set(SCORE_ON, !scoreOn()); show(); if (!scoreOn() && !liveOn()) stop(); };
  $('sing-mic').onclick = () => { store.set(LIVE_ON, !liveOn()); if (liveOn()) start(true); else hangUp(true); show(); };
  const step = d => { micLevel = Math.round(Math.max(0, Math.min(1.5, micLevel + d)) * 10) / 10; store.set(LEVEL, micLevel); signal({level: micLevel}); show(); };
  $('mic-down').onclick = () => step(-0.1);
  $('mic-up').onclick = () => step(0.1);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && listening()) keepAwake(); });
}

// The singer whose song is on stage, or whose song is about to start (between songs).
function mySong(state) {
  const me = io.singer().toLowerCase();
  if (!me || !state) return null;
  if (state.current && (state.current.singer || '').toLowerCase() === me) return state.current;
  const between = state.current === null || (state.transition_until || 0) > Date.now() / 1000 + (state.server_time ? state.server_time - state.received : 0);
  const next = state.upcoming?.find(i => i.status !== 'error');
  return between && !state.current && next && (next.singer || '').toLowerCase() === me ? next : null;
}

// Called with every new room state (remote.js render).
export function singState(state) {
  if (!io) return;
  const allowed = state.sing || {}, song = mySong(state), onStage = song && state.current?.key === song.key;
  if (run && state.current?.key !== run.key) finish(state);
  if (pc && (!onStage || pcKey !== state.current.key)) hangUp(false);
  const wanted = song && ((allowed.score && scoreOn()) || (allowed.mic && liveOn()));
  if (!wanted && listening() && !run) stop();
  if (onStage && allowed.score && scoreOn() && song.melody && melodyFor !== song.id) loadMelody(song.id);
  if (onStage && allowed.score && scoreOn() && !run && song.melody) run = {key: song.key, id: song.id, total: 0, sung: 0, hit: 0, room: [], all: [], heard: new Set(), levels: {}};
  if (wanted && !listening() && !starting) start(false);
  if (onStage && allowed.mic && liveOn() && listening() && !pc) call(state);
  show();
}

function show() {
  const state = io.state(), allowed = state?.sing || {}, song = mySong(state);
  const visible = !!song && (allowed.score || allowed.mic);
  $('sing').hidden = !visible;
  if (!visible) return;
  $('sing-score').setAttribute('aria-checked', String(scoreOn()));
  $('sing-score').closest('.seg-row').hidden = !allowed.score;
  $('sing-mic').setAttribute('aria-checked', String(liveOn()));
  $('sing-mic').closest('.seg-row').hidden = !allowed.mic;
  $('sing-mic-row').hidden = !allowed.mic || !liveOn();
  $('mic-value').textContent = `${Math.round(micLevel * 100)}%`;
  const needed = (allowed.score && scoreOn()) || (allowed.mic && liveOn());
  $('sing-start').hidden = !needed || listening();
  $('sing-start').textContent = allowed.score && scoreOn() ? '🎤 Tap to be scored' : '🎤 Tap to start the mic';
  const onStage = state.current?.key === song.key;
  $('sing-status').textContent = !needed ? 'Mic off' : !listening() ? 'Your phone listens while you sing; nothing is recorded.'
    : !onStage ? 'Ready: listening starts with your song.' : scoreOn() && allowed.score && !song.melody ? 'No melody for this song, so no score.'
    : pc ? `Live mic: ${pc.connectionState === 'connected' ? 'on the TV' : pc.connectionState}` : 'Listening… hold the phone close, like a mic.';
}

// --------------------------------------------------------------------------------------------------------- listening
async function start(fromTap) {
  if (listening() || starting) return;
  if (!navigator.mediaDevices?.getUserMedia) { if (fromTap) io.toast('This browser can’t use the mic here', undefined, 'err'); return; }
  if (!fromTap) {
    // without a tap, start only when the mic was allowed before (no surprise prompt mid-party)
    try { if ((await navigator.permissions.query({name: 'microphone'})).state !== 'granted') return show(); } catch { return show(); }
  }
  starting = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1}});
    ctx = new AudioContext();
    if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise(ok => setTimeout(ok, 500))]);
    if (ctx.state !== 'running') throw Object.assign(new Error('Tap to start'), {name: 'NotAllowedError', quiet: !fromTap});
    analyser = ctx.createAnalyser(); analyser.fftSize = 2048; samples = new Float32Array(analyser.fftSize);
    ctx.createMediaStreamSource(stream).connect(analyser);
    timer = setInterval(tick, TICK);
    keepAwake();
    singState(io.state());
  } catch (error) {
    stop();
    if (!error.quiet) io.toast(error.name === 'NotAllowedError' && !error.quiet ? 'Allow the microphone to be scored (browser settings)' : `Mic unavailable: ${error.message}`, undefined, 'err');
  } finally { starting = false; show(); }
}

function stop() {
  clearInterval(timer); timer = null;
  hangUp(true);
  stream?.getTracks().forEach(t => t.stop()); stream = null;
  ctx?.close().catch(() => {}); ctx = null; analyser = null;
  wake?.release().catch(() => {}); wake = null;
  $('sing-level').style.width = '0%';
}

async function keepAwake() {
  // a locked screen stops the page, and the score with it
  try { if (!wake || wake.released) wake = await navigator.wakeLock?.request('screen'); } catch {}
}

async function loadMelody(id) {
  melodyFor = id; melody = null;
  try { const r = await fetch(`/media/${id}/melody.json`); if (r.ok) { const m = await r.json(); if (melodyFor === id) melody = m; } } catch {}
}

// Where the song is now: the TV's last report plus the time since it was made (on the server's clock). A state sent
// for another reason repeats an older report, so the report's own time counts, not when this state arrived.
function position(state) {
  if (!state.playing || !(state.position > 0)) return state.position || 0;
  const serverNow = Date.now() / 1000 + (state.server_time ? state.server_time - state.received : 0);
  return state.position + Math.max(0, Math.min(3, serverNow - (state.position_at || state.server_time || serverNow)));
}

function tick() {
  if (!analyser) return;
  analyser.getFloatTimeDomainData(samples);
  let energy = 0;
  for (const s of samples) energy += s * s;
  const rms = Math.sqrt(energy / samples.length);
  $('sing-level').style.width = `${Math.min(100, Math.round(rms * 400))}%`;
  const state = io.state();
  if (!run || !melody || melodyFor !== run.id || state.current?.key !== run.key || !state.playing) return;
  if (Date.now() / 1000 + (state.server_time ? state.server_time - state.received : 0) < (state.transition_until || 0)) return;
  const t = position(state), notes = melody.notes, hop = melody.hop, i = Math.round(t / hop), reach = Math.round(WINDOW / hop);
  if (i < 0 || i >= notes.length) return;
  run.all.push(rms); if (run.all.length > 500) run.all.shift();
  const near = notes.slice(Math.max(0, i - reach), i + reach + 1).filter(n => n > 0);
  if (!near.length) {
    // between lines: what the mic hears now is the room (the speakers), the level your voice must beat
    run.room.push(rms); if (run.room.length > 250) run.room.shift();
    return;
  }
  if (!(notes[i] > 0)) return;
  // The room's level: its median between lines; in a song with hardly any gaps, the quieter third of the last 20 s.
  // Until there's a second of either, nothing is judged.
  const room = run.room.length >= 25 ? quantile(run.room, 0.5) : run.all.length >= 25 ? quantile(run.all, 0.3) : null;
  if (room === null) return;
  run.total++; run.heard.add(i);
  run.levels = {room: +room.toFixed(4), gaps: run.room.length};
  if (rms < Math.max(FLOOR, room * LOUDER)) return;
  const f = yin(samples, ctx.sampleRate);
  if (!f) return;
  const sung = midiOf(f), key = state.key || 0;
  run.sung++;
  run.hit += credit(Math.min(...near.map(n => apart(sung, n / 10 + key))));
}

function finish(state) {
  const r = run; run = null;
  if (!r || !melody || melodyFor !== r.id) return;
  const voiced = melody.notes.filter(n => n > 0).length, heard = voiced ? r.heard.size / voiced : 0;
  if (heard < MIN_HEARD) return;  // skipped, or the phone joined late: no score
  const sung = r.total ? r.sung / r.total : 0, pitch = r.sung ? r.hit / r.sung : 0;
  console.info('Sing: score inputs', JSON.stringify({heard: +heard.toFixed(2), sung: +sung.toFixed(3), pitch: +pitch.toFixed(3), frames: r.total, room: r.levels}));
  if (sung < MIN_SUNG) { io.toast('No score: your phone couldn’t hear you sing. Hold it close next time.'); return; }
  const value = scoreOf(sung, pitch);
  lastResult = {key: r.key, value};
  io.send({action: 'score', key: r.key, value, pitch: Math.round(pitch * 1000) / 1000, sung: Math.round(sung * 1000) / 1000, singer: io.singer(), device: io.device()});
  io.toast(`🎤 Your score: ${value}`);
}

// -------------------------------------------------------------------------------------------------------- live mic
function signal(data) { if (pc) io.send({action: 'mic', data, singer: io.singer(), device: io.device()}); }

async function call(state) {
  pcKey = state.current.key;
  pc = new RTCPeerConnection({iceServers: []});
  const mine = pc;
  for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
  pc.onicecandidate = e => signal({candidate: e.candidate ? e.candidate.toJSON() : null});
  pc.onconnectionstatechange = () => {
    if (pc !== mine) return;
    if (pc.connectionState === 'failed') { io.toast('Live mic: couldn’t reach the TV (same Wi-Fi needed)', undefined, 'err'); hangUp(true); store.set(LIVE_ON, false); }
    show();
  };
  try {
    const offer = await pc.createOffer();
    // low delay: no forward error correction, mono, a high bitrate so the voice stays clean
    offer.sdp = offer.sdp.replace(/useinbandfec=1/, 'useinbandfec=0;stereo=0;maxaveragebitrate=96000');
    await pc.setLocalDescription(offer);
    signal({sdp: pc.localDescription.toJSON(), level: micLevel});
  } catch (error) { io.toast(`Live mic unavailable: ${error.message}`, undefined, 'err'); hangUp(true); }
}

function hangUp(tell) {
  if (!pc) return;
  if (tell) signal({bye: true});
  pc.close(); pc = null; pcKey = null; show();
}

// The TV's answer and candidates (remote.js routes {type: 'mic'} events here).
export async function onMic(event) {
  const data = event.data || {};
  if (!pc) return;
  try {
    if (data.sdp) await pc.setRemoteDescription(data.sdp);
    else if ('candidate' in data && data.candidate) await pc.addIceCandidate(data.candidate);
    else if (data.bye) hangUp(false);
  } catch (error) { console.warn('Live mic signal failed', error); }
}
