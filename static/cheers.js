// karaoke-server (user, 2026-12-25): "if emoji is clicked - even a custom one - it should create the sound it intends to
// show". Each emoji belongs to a family with one short recording (static/sounds/<family>.mp3, all CC0: see CREDITS.md
// there), played on the TV under the song. An emoji in no family gets a soft pop.
// Since 1.51.0 every emoji of the standard has its OWN sound (user, same day: "EACH icon has its own EACH sound"):
// static/sounds/emoji/<code points>.mp3, listed in sounds/emoji/list.js. The families remain for emojis newer than that list.
import {EACH} from './sounds/emoji/list.js';
const FAMILIES={
 clap:'👏 🙌 🫶',
 cheer:'🥳 🤩 🏆 🥇 🏅 🙆 💃 🕺 👯 🤸 🎤 👍 💪 🤟 🤘 ✌ 🫡 👑 🙋 🧑‍🎤 👨‍🎤 👩‍🎤 😎 ⚽ 🏟 💯',
 fire:'🔥 ☄ 🌋 🐉 🐲 🧨 🌶 🥵',
 horn:'🎉 🎊 🎈 🎂 🎁 🪅 🍰 🧁',
 sparkle:'✨ 🌟 ⭐ 💫 🌠 🪄 🧚 🧙 🦄 💎 🌈 🔮 🧜 💍 😇 👼 ❄ 🌸 🌙',
 heart:'❤ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 🩷 🩵 🩶 💖 💗 💓 💞 💕 💝 💘 💟 ❣ ❤‍🔥 ❤‍🩹 🫀 😍 🥰',
 kiss:'😘 😗 😙 😚 💋 💏 👄 🫦 😽 💌',
 laugh:'😂 🤣 😆 😄 😁 😃 😀 😅 😹 😸 😺 😝 😜 🤪 😛 🙃 😏 😈 🤡 🙂 😊 ☺',
 cry:'😭 😢 🥲 😿 😥 😞 😔 ☹ 🙁 🥺 😩 😫 😟 😓',
 aww:'🤗 🥹 🫂 👶 🍼 🧸 🐣 🐥 🐤 🐼 🐨 🐹 🐰 🐇 🤱',
 wow:'😮 😯 😲 🤯 😳 👀 🫢 🤭 🫨 🙀 🧐 ‼ ❗',
 boo:'👎 😒 🙄 😑 😐 🍅 🥱 🤨 😬 🤦 🤷 🙅 🚫 ❌ 🫤 😕',
 scream:'😱 😨 😰 🧟 🧛 😧 😦 🔪',
 ghost:'👻 🎃 💀 ☠ 🦇 🕷 🕸 ⚰ 🪦',
 growl:'😡 😠 🤬 👿 👹 👺 😤 🧌 🦖 🦕 🐻 🐻‍❄ 👾',
 lion:'🦁 🐯 🐅 🐆',
 drum:'🥁 🪘',
 guitar:'🎸 🪕',
 piano:'🎹 🎼 🎵 🎶',
 trumpet:'🎺 📯 🎖',
 saxophone:'🎷 🪈 🪗',
 violin:'🎻',
 maraca:'🪇',
 bell:'🔔 🛎 🚲 🏫 ⛪ ✅ 💡',
 sleigh:'🎅 🤶 🧑‍🎄 🎄 🦌 🛷 ⛄ ☃',
 rocket:'🚀 🎆 🎇 🛸 🛰',
 boom:'💥 💣 🤜 🧱',
 punch:'👊 🥊 🥋 🤛 ✊ 🔨 🦵 🦶',
 thunder:'⚡ 🌩 ⛈ 🌪',
 splash:'💦 🌊 🏊 🤽 🏄 🐳 🐋 🐬 🐟 🐠 🦈 🐙 💧 🚿 🛁 🤿 🦭 🏖',
 rain:'🌧 ☔ 🌂 ☂ 🌦',
 wind:'💨 🌬 🍃 🍂 🪁 🪽 🪭',
 cat:'🐱 🐈 🐈‍⬛ 😻 😼 😾',
 dog:'🐶 🐕 🐩 🦮 🐕‍🦺 🐾 🦴 🌭',
 wolf:'🐺 🦊 🌕 🌝',
 rooster:'🐓 🐔 🍗 🌅 🌄 🌞 ☀',
 cow:'🐮 🐄 🐂 🐃 🥛 🥩 🍔',
 pig:'🐷 🐖 🐽 🐗 🥓',
 sheep:'🐑 🐏 🐐',
 horse:'🐴 🐎 🏇 🦓 🫏 🤠 🎠',
 duck:'🦆 🪿 🦢',
 frog:'🐸 🐊',
 monkey:'🐵 🐒 🙈 🙉 🙊 🦍 🦧 🍌',
 elephant:'🐘 🦣',
 bird:'🐦 🐧 🕊 🦜 🦅 🦉 🦩 🦚 🐦‍⬛ 🪺',
 bee:'🐝 🪰 🦟 🪲 🍯 🐞',
 snake:'🐍 🦎',
 fart:'💩 🤢 🤮 🍑 🚽',
 sneeze:'🤧 🤒 😷',
 snore:'😴 💤 😪 🛌 🛏 😌',
 clink:'🥂 🍻 🍺 🍷 🥃 🍸 🍹 🍾 🍶 🫗',
 crunch:'🍎 🍏 🥕 🍟 🍕 🍿 🍪 🌮 🥐 😋 🤤 🍽 🥨 🍐',
 cash:'💰 💵 💸 🤑 💳 🪙 💶 💷 💴 🏧 🎰',
 car:'🚗 🚕 🚙 🚌 🏎 🚚 🚐 🛺 🚦',
 siren:'🚨 🚓 🚑 🚒 👮 🚔 🆘',
 motor:'🏍 🛵 🏁',
 train:'🚂 🚆 🚄 🚅 🚇 🚉 🚃',
 plane:'✈ 🛫 🛬 🚁 🛩',
 clock:'⏰ ⏱ ⏳ ⌛ 🕰 ⌚ ⏲',
 camera:'📸 📷 🤳 🎥 📹 🎬',
 ball:'🏀 🏐 🎾 ⚾ 🏈 🏓 🦘 🎳',
 whistle:'😉 🔝 💅 👙 🩱',
};
// skin tones and text/emoji variation marks don't change what an emoji means
const plain=text=>text.replace(/[\u{1F3FB}-\u{1F3FF}\uFE0E\uFE0F]/gu,'');
const LOOKUP=new Map();
for(const [family,list] of Object.entries(FAMILIES))for(const emoji of list.split(' '))LOOKUP.set(plain(emoji),family);
export const SOUNDS=[...Object.keys(FAMILIES),'pop'];
// An emoji's own file: its code points without skin tone, as the files are named.
export const own=emoji=>{const code=[...plain(String(emoji))].map(c=>c.codePointAt(0).toString(16)).join('-');return EACH.has(code)?`emoji/${code}`:null;};
// The family of an emoji: itself, else the first known part of a combined one (🧑🏽‍🚀 has its 🚀). Flags get a cheer.
export function family(emoji){
 const whole=plain(String(emoji));
 if(LOOKUP.has(whole))return LOOKUP.get(whole);
 if(/^[\u{1F1E6}-\u{1F1FF}\u{1F3F4}\u{1F3F3}]/u.test(whole))return 'cheer';
 for(const part of whole.split('\u200D'))if(LOOKUP.has(part))return LOOKUP.get(part);
 return 'pop';
}
// Playing (user, 2026-12-25: "must naturally blend in", "must survive multiple taps"). Levels are in decibels, as ears hear.
// Every clip is brought to the same loudness and sits UNDER the song as it sounds at that moment. Repeats of one sound get
// quieter; a burst of them becomes one crowd of that sound, which swells with the taps; a limiter caps the total.
const UNDER=8,QUIET=-26,SOFTEST=-42,LOUDEST=-20;  // dB: below the song; with no song playing; the range allowed
const MOST=6,SAME_GAP=.06,STEP=-3,FLOOR=-12,FORGET=2;  // sounds at once; s between equal ones; dB per repeat, at most; s until a repeat is new again
const BURST=6,CROWD=24,LOOP=3;  // taps of one sound within a second that make a crowd; voices in it; its length in s
const LIMIT=-7,RATIO=20,MAKEUP=.6*(LIMIT-LIMIT/RATIO);  // browsers add make-up gain to a compressor: MAKEUP dB takes it back out
const db=x=>20*Math.log10(Math.max(x,1e-6)),amp=d=>10**(d/20),between=(x,a,b)=>Math.min(b,Math.max(a,x));
// How loud a tap plays: under the song now (songDb null or silent: no song), and lower for each repeat before it.
export const tapLevel=(songDb,repeats)=>(songDb===null||songDb<-55?QUIET:between(songDb-UNDER,SOFTEST,LOUDEST))+Math.max(FLOOR,STEP*repeats);
// The loudness of a clip's sounding parts, low rumble left out (ears barely hear it).
export function loudness(buffer){
 const x=buffer.getChannelData(0),size=Math.round(buffer.sampleRate*.05),a=Math.exp(-2*Math.PI*150/buffer.sampleRate),parts=[];
 let low=0;
 for(let i=0;i<x.length;i+=size){let sum=0,n=0;for(let j=i;j<Math.min(i+size,x.length);j++,n++){low=a*low+(1-a)*x[j];const v=x[j]-low;sum+=v*v;}parts.push(sum/n);}
 const top=Math.max(...parts),loud=parts.filter(v=>v>top*.1);
 return 10*Math.log10(Math.max(loud.reduce((t,v)=>t+v,0)/loud.length,1e-12));
}
// The way out: room for the singer's range, a little of the room's echo, and the limiter.
export function cheerBus(context){
 const input=context.createGain(),voice=context.createBiquadFilter(),echo=context.createConvolver(),wet=context.createGain(),limit=context.createDynamicsCompressor(),trim=context.createGain();
 voice.type='peaking';voice.frequency.value=2200;voice.Q.value=.7;voice.gain.value=-4;input.gain.value=amp(2);  // +2: what that cut takes from most sounds
 const room=context.createBuffer(2,Math.round(context.sampleRate*.4),context.sampleRate);
 for(let c=0;c<2;c++){const d=room.getChannelData(c);for(let i=0;i<d.length;i++)d[i]=(Math.random()*2-1)*Math.exp(-7*i/d.length);}
 echo.buffer=room;wet.gain.value=.18;
 limit.threshold.value=LIMIT;limit.knee.value=0;limit.ratio.value=RATIO;limit.attack.value=.002;limit.release.value=.15;trim.gain.value=amp(MAKEUP);
 input.connect(voice);voice.connect(limit);voice.connect(echo);echo.connect(wet);wet.connect(limit);limit.connect(trim);trim.connect(context.destination);
 return input;
}
// One tap: a soft start and end, and its own pitch, moment and place, so ten claps sound like ten people.
export function playTap(context,bus,clip,level,at=context.currentTime){
 const source=context.createBufferSource(),gain=context.createGain(),place=context.createStereoPanner();
 const rate=.94+Math.random()*.12,start=at+Math.random()*.03,length=clip.buffer.duration/rate,peak=amp(level-clip.loudness+3);  // +3: placing a sound left or right shares it between two speakers
 source.buffer=clip.buffer;source.playbackRate.value=rate;place.pan.value=Math.random()*1.2-.6;
 gain.gain.setValueAtTime(0,start);gain.gain.linearRampToValueAtTime(peak,start+.008);
 gain.gain.setValueAtTime(peak,start+Math.max(.01,length-Math.min(.15,length/3)));gain.gain.linearRampToValueAtTime(0,start+length);
 source.connect(gain).connect(place).connect(bus);source.start(start);
 return source;
}
// Many people making one sound: copies of the clip at their own pitch, moment and place, wrapped round so that it loops.
export async function makeCrowd(clip,rate){
 const long=new OfflineAudioContext(2,Math.round(rate*LOOP*2),rate);
 for(let i=0;i<CROWD;i++){
  const source=long.createBufferSource(),gain=long.createGain(),place=long.createStereoPanner();
  source.buffer=clip.buffer;source.playbackRate.value=.85+Math.random()*.3;gain.gain.value=.4+Math.random()*.6;place.pan.value=Math.random()*2-1;
  source.connect(gain).connect(place).connect(long.destination);source.start((i+Math.random())*LOOP/CROWD);
 }
 const made=await long.startRendering(),n=Math.round(rate*LOOP),buffer=new AudioBuffer({numberOfChannels:2,length:n,sampleRate:rate});
 for(let c=0;c<2;c++){const from=made.getChannelData(c),to=buffer.getChannelData(c);for(let i=0;i<n;i++)to[i]=from[i]+from[i+n];}
 return {buffer,loudness:loudness(buffer)};
}
const clips=new Map(),crowds=new Map(),taps=new Map(),swells=new Map();let bus=null,meter=null,playing=0;
const kept=(map,name,make)=>{if(!map.has(name))map.set(name,make().catch(e=>{map.delete(name);throw e;}));return map.get(name);};
const clip=(context,name)=>kept(clips,name,async()=>{
 const r=await fetch(`/static/sounds/${name}.mp3`);if(!r.ok)throw new Error(`${name}: ${r.status}`);
 const buffer=await context.decodeAudioData(await r.arrayBuffer());return {buffer,loudness:loudness(buffer)};
});
// The TV's song goes past this meter (post-fader), so the sounds know how loud it is now.
export function listenTo(context,...nodes){meter=context.createAnalyser();meter.fftSize=32768;for(const node of nodes)node.connect(meter);}
function songLevel(){
 if(!meter)return null;
 const x=new Float32Array(meter.fftSize);meter.getFloatTimeDomainData(x);let sum=0;for(const v of x)sum+=v*v;return db(Math.sqrt(sum/x.length));
}
// The four usual ones are ready before the first tap; any other loads on its first use (about 15 KB).
export function warmCheers(context){for(const name of [...['👏','🔥','🎉','❤️'].map(own),'pop'])if(name)clip(context,name).catch(()=>{});}
function swell(context,name,crowd,level){
 let s=swells.get(name);const now=context.currentTime;
 if(!s){
  if(playing>=MOST)return false;
  const source=context.createBufferSource(),gain=context.createGain();source.buffer=crowd.buffer;source.loop=true;gain.gain.value=0;
  source.connect(gain).connect(bus);source.start(now,Math.random()*LOOP);playing++;s={source,gain};swells.set(name,s);
  source.onended=()=>{playing--;source.disconnect();gain.disconnect();};
 }
 s.gain.gain.cancelScheduledValues(now);s.gain.gain.setTargetAtTime(amp(level-crowd.loudness),now,.12);s.gain.gain.setTargetAtTime(0,now+.6,.35);
 clearTimeout(s.end);s.end=setTimeout(()=>{swells.delete(name);s.source.stop();},2600);
 return true;
}
export async function playCheer(context,emoji){
 const name=own(emoji)??family(emoji),now=context.currentTime,t=taps.get(name)??{times:[],repeats:-1,last:-9,sound:-9};
 t.repeats=now-t.last>FORGET?0:t.repeats+1;t.last=now;t.times=[...t.times.filter(x=>now-x<1),now];taps.set(name,t);
 const {repeats}=t,many=t.times.length;
 try{
  const one=await clip(context,name);
  bus??=cheerBus(context);const song=songLevel();
  if(many>=BURST||swells.has(name)){  // up to 4 dB louder the faster they tap
   const crowd=await kept(crowds,name,()=>makeCrowd(one,context.sampleRate));
   return swell(context,name,crowd,tapLevel(song,0)+between((many-BURST)/2,0,4))?name:null;
  }
  if(playing>=MOST||context.currentTime-t.sound<SAME_GAP)return null;
  t.sound=context.currentTime;playing++;
  const source=playTap(context,bus,one,tapLevel(song,repeats));source.onended=()=>{playing--;source.disconnect();};
  return name;
 }catch(e){console.warn('No sound for this cheer',e);return null;}
}
