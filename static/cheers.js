// karaoke-server (user, 2026-12-25): "if emoji is clicked - even a custom one - it should create the sound it intends to
// show". Each emoji belongs to a family with one short recording (static/sounds/<family>.mp3, all CC0: see CREDITS.md
// there), played on the TV under the song. An emoji in no family gets a soft pop.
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
// The family of an emoji: itself, else the first known part of a combined one (🧑🏽‍🚀 has its 🚀). Flags get a cheer.
export function family(emoji){
 const whole=plain(String(emoji));
 if(LOOKUP.has(whole))return LOOKUP.get(whole);
 if(/^[\u{1F1E6}-\u{1F1FF}\u{1F3F4}\u{1F3F3}]/u.test(whole))return 'cheer';
 for(const part of whole.split('\u200D'))if(LOOKUP.has(part))return LOOKUP.get(part);
 return 'pop';
}
// Playing: quiet enough to sing over, and a room full of taps never turns into a wall of noise.
const LEVEL=.5,MOST=5,SAME_GAP=.12;
const clips=new Map(),lastAt=new Map();let out=null,playing=0;
function clip(context,name){
 if(!clips.has(name))clips.set(name,fetch(`/static/sounds/${name}.mp3`).then(r=>{if(!r.ok)throw new Error(`${name}: ${r.status}`);return r.arrayBuffer();}).then(data=>context.decodeAudioData(data)).catch(e=>{clips.delete(name);throw e;}));
 return clips.get(name);
}
// The four usual ones are ready before the first tap; any other loads on its first use (about 15 KB).
export function warmCheers(context){for(const name of ['clap','fire','horn','heart','pop'])clip(context,name).catch(()=>{});}
export async function playCheer(context,emoji){
 const name=family(emoji);
 if(playing>=MOST||context.currentTime-(lastAt.get(name)??-1)<SAME_GAP)return null;
 lastAt.set(name,context.currentTime);playing++;
 try{
  const buffer=await clip(context,name);
  if(!out){out=context.createGain();out.gain.value=LEVEL;out.connect(context.destination);}
  const source=context.createBufferSource();source.buffer=buffer;
  source.playbackRate.value=.96+Math.random()*.08;  // so a run of the same emoji doesn't sound like a machine
  source.connect(out);source.onended=()=>{playing--;source.disconnect();};source.start();
  return name;
 }catch(e){playing--;console.warn('No sound for this cheer',e);return null;}
}
