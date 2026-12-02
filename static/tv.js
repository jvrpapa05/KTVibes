import {$,el,connect,api,clock,throttle,prepLabel,syncRanges,REDUCED,thumbnail,noteCovers,newSongs,marquees,prepPercent} from './shared.js';
const music=$('instrumental'),voice=$('vocals'),video=$('backdrop');
video.muted=true;
// karaoke-server: opened through the public name (not the LAN), each connection through the tunnel is slow, so videos
// are fetched in parallel pieces by a service worker (sw.js), and scenery starts on its 720p copy (the 1080p films need
// more than the tunnel carries). On the LAN nothing changes. ?parallel forces it, for testing.
const PRIVATE_HOST=/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/;
const PUBLIC_ROUTE=new URLSearchParams(location.search).has('parallel')||!PRIVATE_HOST.test(location.hostname);
// HTTP/2 or 3 (through Traefik) has no 6-connections-per-server limit: there the worker fetches 24 pieces at once
// (~7.5 Mbit/s through the tunnel, measured 2026-12-01: it grows with each piece), enough for 1080p scenery too.
// A TV browser that doesn't say (an empty nextHopProtocol) is taken as HTTP/2 over https: Traefik offers it to all.
const PROTOCOL=performance.getEntriesByType('navigation')[0]?.nextHopProtocol||'';
const H2=/^h[23]/.test(PROTOCOL)||(!PROTOCOL&&location.protocol==='https:');
const PIECES=H2?24:4;
// what the worker reports it really uses (1.47.0 asked for 16, the worker capped at 12 and kept 4)
let piecesInUse=null;
if(PUBLIC_ROUTE&&'serviceWorker' in navigator){
 // the count rides in the worker's address, so it survives the browser stopping and restarting the worker
 navigator.serviceWorker.register(`/sw.js?parallel=${PIECES}`).catch(e=>console.warn('Parallel video downloads unavailable',e));
 navigator.serviceWorker.ready.then(r=>r.active?.postMessage({parallel:PIECES}));
}
function askPieces(){
 const worker=navigator.serviceWorker?.controller;if(!worker)return;
 const channel=new MessageChannel();channel.port1.onmessage=e=>{piecesInUse=e.data?.parallel??null;};
 worker.postMessage({parallel:PIECES},[channel.port2]);
}
// s: how far ahead a video jumps off the LAN (grows to 12 s if that wasn't enough)
const VIDEO_LEAD=4;
let videoHold=null,videoLead=VIDEO_LEAD,lastVideoJump=0,lastVoiceSeek=0,videoRetries=0;
let breather=0,guide,state,lyrics=[],firstLine=-1,stemGain=1,currentKey=null,context,musicGain,voiceGain,shifter,enabled=false,activeLine=-1,starting=false,generation=0,lastReport=0,seekTo=null,serverSkew=0,buffering=false,videoStarting=false,lyricsPositioned=false,lastSeek=0,shownPair='',fitKey='';
const error=text=>$('tv-error').textContent=text;
// This screen remembers its own display settings and restores them each time it (re)connects.
// karaoke-server: the TV no longer restores vocals (they belong to singer profiles, and a TV reload must not overwrite one) or guides (off).
let deckShown='';  // karaoke-server: what the Up next list last showed
const SETTINGS='ktvibes.tv-settings.2',SETTING_KEYS=['lyric_scale','video_mode','lyric_mode'];let restoring=false;
// On (re)connect, also tell the server whether sound is on, so remotes know if playback can start.
// Many music videos have black bars baked into the frame; sample a few frames, find the bars,
// then zoom past them so the picture itself fills the screen. The smallest bars seen win, so a dark scene can't over-crop.
const probe=document.createElement('canvas');probe.width=160;probe.height=90;const probeContext=probe.getContext('2d',{willReadFrequently:true});
function fillFrame(v){
 let bars,samples=0,lastSample=0;
 const reset=()=>{bars=null;samples=0;lastSample=0;v.style.transform='';};
 const apply=()=>{
  if(!bars||!v.videoWidth)return;
  const W=innerWidth,H=innerHeight,w=v.videoWidth,h=v.videoHeight,cw=w*(1-bars.left-bars.right),ch=h*(1-bars.top-bars.bottom);
  const full=Math.max(W/w,H/h),crop=Math.max(W/cw,H/ch)*1.01,scale=crop/full;
  const dx=(bars.right-bars.left)/2*w*crop,dy=(bars.bottom-bars.top)/2*h*crop;
  v.style.transform=scale>1.01?`translate(${dx}px,${dy}px) scale(${scale})`:'';
 };
 const sample=()=>{
  try{probeContext.drawImage(v,0,0,160,90);}catch{return;}
  const {data}=probeContext.getImageData(0,0,160,90),dark=(x0,y0,x1,y1)=>{for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){const i=(y*160+x)*4;if(data[i]+data[i+1]+data[i+2]>72)return false;}return true;};
  let top=0,bottom=0,left=0,right=0;
  while(top<45&&dark(0,top,160,top+1))top++;while(bottom<45&&dark(0,89-bottom,160,90-bottom))bottom++;
  while(left<80&&dark(left,0,left+1,90))left++;while(right<80&&dark(159-right,0,160-right,90))right++;
  if(top+bottom>60||left+right>110)return;  // a mostly black frame (fade, title card) says nothing about the bars
  const found={top:top/90,bottom:bottom/90,left:left/160,right:right/160};
  bars=bars?Object.fromEntries(Object.keys(found).map(k=>[k,Math.min(bars[k],found[k])])):found;samples++;apply();
 };
 v.addEventListener('loadstart',reset);
 v.addEventListener('timeupdate',()=>{if(samples<8&&v.currentTime-lastSample>1.5||v.currentTime<lastSample){lastSample=v.currentTime;sample();}});
 addEventListener('resize',apply);
}
fillFrame(video);
// An empty stage loops random cached music videos, muted, behind the idle screen.
const ambient=$('ambient');ambient.muted=true;fillFrame(ambient);let ambientIds=[],ambientOn=false;
function nextAmbient(){
 if(!ambientOn||!ambientIds.length){ambient.hidden=true;return;}
 const last=ambient.dataset.id,choices=ambientIds.length>1?ambientIds.filter(id=>id!==last):ambientIds,id=choices[Math.floor(Math.random()*choices.length)];
 ambient.dataset.id=id;ambient.src=`/media/${id}/video.mp4`;ambient.play().then(()=>{if(ambientOn)ambient.hidden=false;}).catch(()=>ambient.hidden=true);
}
function setAmbient(on){
 if(on===ambientOn)return;ambientOn=on;
 if(!on){ambient.pause();ambient.hidden=true;ambient.removeAttribute('src');ambient.load();return;}
 // Refetch each time the stage empties, so songs downloaded since join the rotation.
 api('/api/ambient').then(ids=>{ambientIds=ids;nextAmbient();}).catch(()=>{});
 loadSongbook();
}
ambient.onended=nextAmbient;
ambient.onerror=()=>{if(!ambientOn)return;ambientIds=ambientIds.filter(id=>id!==ambient.dataset.id);nextAmbient();};
const send=connect('tv',render,error,()=>{restoring=true;send({action:'audio',value:enabled});if(currentKey&&finishedKey===currentKey)send({action:'ended',key:currentKey});},event=>{if(event.type==='react')cheer(event.value);else if(event.type==='shout')showShout(event);else if(event.type==='photo')showPhoto(event);else if(event.type==='hide')hideFun(event.id);else if(event.type==='dial')dial(event.digits);else if(event.type==='reserved')reserved(event.number);else if(event.type==='control')showControl(event);else if(event.type==='mic')liveMic(event);});
function saved(){try{return JSON.parse(localStorage.getItem(SETTINGS))||{};}catch{return {};}}
function remember(s){try{localStorage.setItem(SETTINGS,JSON.stringify(Object.fromEntries(SETTING_KEYS.map(k=>[k,s[k]]))));}catch{}}
function restore(s){const mine=saved();for(const action of SETTING_KEYS){const value=mine[action];if(value!==undefined&&value!==s[action])send({action,value});}}
api('/api/config').then(c=>$('remote-url').textContent=$('sticker-url').textContent=c.remote_url).catch(e=>error(e.message));
let hiChecked=false;  // karaoke-server: the 4K check runs once per page load
function render(next){
 if(!hiChecked){hiChecked=true;checkHi();}
 state=next;noteCovers(state);if(state.version)$('app-version').textContent=`v${state.version}`;showPhones(state.phones);showAfter(state);if(restoring){restoring=false;restore(state);}else remember(state);if(state.guide!==guide){if(guide!==undefined)showGuideBadge(state.guide);guide=state.guide;document.body.dataset.guide=guide;}showChanges(state);showQueueChange(state);showPaused(state);document.body.style.setProperty('--lyric-scale',state.lyric_scale??1);document.body.dataset.video=state.current?.onscreen_lyrics?'show':(state.video_mode||'show');document.body.dataset.onscreen=state.current?.onscreen_lyrics?'yes':'no';document.body.dataset.lyrics=state.lyric_mode||'two';document.body.dataset.theme=state.theme||'default';for(const b of document.querySelectorAll('[data-theme-pick]'))b.setAttribute('aria-pressed',b.dataset.themePick===document.body.dataset.theme);showClassicBar(state);showSpecs(state);showBoot();roomClock();serverSkew=state.server_time-Date.now()/1000;$('tv-play').classList.toggle('paused',!state.playing);$('tv-play').setAttribute('aria-label',state.playing?'Pause':'Play');$('tv-guide').textContent=GUIDE_BADGES[state.guide]?.[0]??'Aa';$('tv-guide').hidden=(state.guides||[]).length<2;syncRanges();applyGain();
 const queued=state.upcoming.filter(i=>i.status!=='error');
 // karaoke-server: rebuild only when what it shows changes (a rebuild restarts the scrolling of long titles),
 // and start scrolling the new rows straight away.
 const deck=JSON.stringify([queued.length,...queued.slice(0,3).map(i=>[i.singer,i.title,i.artist,i.status==='ready'?'':'prep'])]);  // the % updates in place (deckPercents)
 if(deck!==deckShown){deckShown=deck;
 // The number and the % stay put; only the text between them scrolls (clipped, never behind the number).
 $('on-deck').replaceChildren(...queued.slice(0,3).map((i,n)=>{const row=el('li'),text=el('span',undefined,'deck-text');text.append(el('b',i.title),el('span',` ${i.artist}`));row.append(text,...(i.status==='ready'?[]:[(()=>{const pct=el('small',`${prepPercent(i,serverSkew)}%`,'deck-pct');pct.dataset.key=i.key;return pct;})()]),...(i.singer?[el('em',i.singer,'deck-singer')]:[]),el('span',`${n+1}`,'deck-num'));return row;}));  // karaoke-server: number on the right, like the panel
 if(queued.length>3)$('on-deck').append(el('li',`+${queued.length-3} more`,'more'));
 if(!queued.length)$('on-deck').append(el('li','Nothing queued','more'));
 marquees('#on-deck .deck-text');}
 // The two songs after the next one peek out from under its card between songs.
 [1,2].forEach(n=>{const item=queued[n-1],peek=$(`peek-${n}`),line=el('span');peek.hidden=!item;if(item){line.append(el('b',String(n+1)),`${item.title} · ${item.artist}`);peek.replaceChildren(line);}});
 showPrep(queued);showBoard(state,queued);setAmbient(!state.current);showPhoneScore();liveMicSong();
 $('now-card').hidden=!state.current;
 // The idle screen already shows a large QR code.
 $('corner-join').hidden=$('qr-mini').hidden=!state.current;
 $('tv-bottom').hidden=!state.current;
 // karaoke-server: a singer who renames on their phone shows the new name at once (beta 2026-11-22)
 if(state.current&&state.current.key===currentKey){const who=state.current.singer||'';if($('song-singer').textContent!==who){$('song-singer').textContent=who;$('song-singer').hidden=!who;$('next-singer').textContent=who?`🎤 ${who}`:'';$('next-singer').hidden=!who;}}
 if((state.current?.key||null)!==currentKey){
  endScore();  // skipped: the score stays through the breather
  generation++;music.pause();voice.pause();video.pause();videoHold=null;videoLead=VIDEO_LEAD;videoRetries=0;starting=false;buffering=false;videoStarting=false;currentKey=state.current?.key||null;activeLine=-1;relayout();lastSeek=state.seek_id;$('lyrics').replaceChildren();$('lyrics').scrollTo({top:0,behavior:'instant'});error('');
  if(state.current){
   const item=state.current;
   video.hidden=!item.video;$('video-shade').hidden=!item.video;
   // karaoke-server: on the public name a song showing scenery doesn't download its hidden video meanwhile
   // (preload none: it still starts at once if the room switches back to the original video)
   video.preload=PUBLIC_ROUTE&&sceneryNow()?'none':'auto';
   if(item.video){video.src=videoFile(item);video.load();watchFps(item);}else{video.removeAttribute('src');video.load();}
   stemGain=item.gain||1;applyGain();seekTo=state.position||0;music.src=`/media/${item.id}/no_vocals`;voice.src=`/media/${item.id}/vocals`;music.load();voice.load();
   $('song-title').textContent=item.title;$('song-artist').textContent=item.artist;$('now-art').src=thumbnail(item.id);$('song-singer').textContent=item.singer||'';$('song-singer').hidden=!item.singer;$('next-singer').textContent=item.singer?`🎤 ${item.singer}`:'';$('next-singer').hidden=!item.singer;$('next-title').textContent=$('card-title').textContent=item.title;$('next-art').src=thumbnail(item.id,'hqdefault');$('next-artist').textContent=$('card-artist').textContent=item.artist;$('card-number').textContent=item.number??'-----';$('card-credit').textContent=`원곡 ${item.artist}`;$('spec-length').textContent=clock(item.duration);
   showLyrics(item);$('duration').textContent=clock(item.duration);
  }else{lyrics=[];firstLine=-1;video.pause();video.removeAttribute('src');video.load();video.hidden=true;$('video-shade').hidden=true;music.removeAttribute('src');voice.removeAttribute('src');music.load();voice.load();$('elapsed').textContent='0:00';$('duration').textContent='0:00';$('progress').parentElement.style.setProperty('--p',0);}
 }
 else if(state.current&&(state.current.lyrics_rev||0)!==lyricsRev){activeLine=-1;relayout();showLyrics(state.current);}
 // "Hide video" keeps the plain stage layout; the video element stays loaded so it can come back in sync.
 document.body.classList.toggle('has-video',(showVideo()&&!video.error)||!!sceneryNow());
 // karaoke-server: a small label on the top-left card says what's on screen (user, 2026-11-22)
 // (the same tags search shows; "Lyric video" also when scenery plays in its place)
 {const c=state.current,label=!c?'':c.onscreen_lyrics?'Lyrics in the video':{official:'Official video',lyric:'Lyric video',audio:'Audio'}[c.kind]||'';
  if($('song-kind').textContent!==label)$('song-kind').textContent=label;$('song-kind').hidden=!label;}
 // Switching layout, size or guide changes how wide each line is: place and fit the lines again.
 const nextFit=`${state.lyric_mode}|${state.lyric_scale}|${state.guide}`;
 if(nextFit!==fitKey){fitKey=nextFit;relayout();}
 if(state.current&&state.seek_id!==lastSeek){
  lastSeek=state.seek_id;
  if(music.readyState&&seekTo===null){music.currentTime=voice.currentTime=state.position;if(state.current.video&&video.readyState)video.currentTime=state.position;}else seekTo=state.position;
  lyricsPositioned=false;
 }
 if(!state.playing){music.pause();voice.pause();video.pause();}
}
// Lyrics for the song on stage; a remote can swap in another version mid-song (lyrics_rev).
let lyricsRev=0,songLyrics=[],splitDone=false,slots=[],counting=null,still=false;  // counting: the line showing count-in dots; still: place the next lines without animating (after a resize)
// karaoke-server (user, 2026-11-22): a lyric video's own words clash with ours, so the room can show calm scenery
// instead (Settings › Lyric videos). The server hands each such song its own stretch of the scenery films (never the
// same stretch twice, intros cut); it follows the song's position, pausing and resuming with it.
const sceneryNow=()=>state?.current?.scenery&&!state.current.onscreen_lyrics&&state.lyric_video==='scenery'&&state.video_mode!=='hide'?state.current.scenery:null;
// karaoke-server: a last-resort lyric video (onscreen.py) is the lyrics: always shown, whatever the room's video setting
const showVideo=()=>!!state?.current?.video&&(state.video_mode!=='hide'||!!state.current.onscreen_lyrics)&&!sceneryNow();
const scenery=document.getElementById('scenery');
// karaoke-server (user, 2026-11-22: "always try 1080p and switch to 720 when necessary"): every song's scenery starts
// in 1080p; if the TV drops more than 10% of its frames over ~4 s, that song switches to the 720p copy at the same
// spot (so its audio doesn't stutter while the screen struggles). The next song tries 1080p again.
let liteSong=null,sceneryWatch=[];
try{localStorage.removeItem('karaoke.sceneryLite');}catch{}  // 1.31.2 remembered it per TV; no longer
const sceneryLite=()=>PUBLIC_ROUTE&&!H2||!!state?.current&&liteSong===state.current.key;  // 720p from the start only without HTTP/2
function showScenery(waiting){
 const sc=sceneryNow();
 if(!sc||waiting){if(!scenery.paused)scenery.pause();scenery.hidden=true;return false;}
 const src=`/scenery/${sceneryLite()&&sc.lite?sc.lite:sc.file}`;
 if(scenery.dataset.src!==src){scenery.dataset.src=src;scenery.src=src;scenery.load();}
 const target=sc.start+(music.currentTime||0);
 // karaoke-server: on the public name every jump costs seconds of loading, and by then a 2 s limit is crossed again (a
 // seek loop). Scenery is only background, so there it may drift 20 s, and a jump lands 4 s ahead to load meanwhile.
 if(scenery.readyState>=1&&Math.abs(scenery.currentTime-target)>(PUBLIC_ROUTE?20:2))scenery.currentTime=target+(PUBLIC_ROUTE?4:0);
 if(music.paused||!state.playing){if(!scenery.paused)scenery.pause();}else if(scenery.paused&&scenery.readyState>=2)scenery.play().catch(()=>{});
 scenery.hidden=false;
 if(!video.paused)video.pause();
 return true;
}
// Place the lyrics from scratch (new song or lyrics, layout, size, guide or window change).
function relayout(){shownPair='';lyricsPositioned=false;splitDone=false;if(lyrics!==songLyrics){activeLine=-1;placeLyrics(songLyrics);}}
// Two-line KTV, like a karaoke machine: lines take turns in a top and a bottom slot, and the next
// line is always up before it is sung. A line gives its slot to the line after next as soon as the
// following line starts. Over an instrumental break (GAP), the screen clears once the last line is
// sung, and the next two lines come up together for the count-in; each section starts in the top slot.
// A backing-vocal line "(…)" keeps the lead line it is sung over on screen.
const GAP=4,HOLD=1,LEAD=1.5;  // seconds: a break this long clears the screen, HOLD after the last line ends; LEAD: least warning before a line is sung
const startOf=i=>lyrics[i]?(lyrics[i].start??lyrics[i].t):Infinity;
const endOf=i=>lyrics[i]?.units?.at(-1)?.[2]??startOf(i+1);
const breakAfter=i=>i>=0&&startOf(i+1)-endOf(i)>GAP;
function twoLines(index,time){
 if(firstLine<0)return;
 if(!splitDone&&$('lyrics').clientWidth){splitDone=true;fitSong();if(splitLong()){activeLine=-1;lyricsPositioned=false;return;}}
 let shown;
 if(index<0)shown=[firstLine,firstLine+1];
 else if(lyrics[index].over!=null)shown=[index-1,index];
 // The previous line keeps its slot until its last word has finished filling.
 else if(index>0&&time<endOf(index-1)&&!breakAfter(index-1))shown=[index-1,index];
 // Both halves of a line split to fit stay up together while the second is sung, so the sentence reads as one,
 // unless the next line needs its slot sooner to come up LEAD seconds before it is sung.
 else if(lyrics[index].continues&&time<Math.min(endOf(index),startOf(index+1)-LEAD))shown=[index-1,index];
 else if(breakAfter(index)&&time>endOf(index)+HOLD)shown=time<startOf(index+1)-COUNT_IN?[]:[index+1,index+2];
 // The last line before a break has no next line to show, so the line before it stays up.
 else shown=breakAfter(index)?(index>0&&!breakAfter(index-1)?[index-1,index]:[index]):[index,index+1];
 shown=shown.filter(i=>i>=0&&i<lyrics.length&&(i===shown.at(-1)||!breakAfter(i)));
 const pair=shown.join();if(pair===shownPair)return;shownPair=pair;
 [...$('lyrics').children].forEach((line,i)=>{
  const on=shown.includes(i);
  if(on!==line.classList.contains('shown')){line.classList.toggle('shown',on);if(!still)swapLine(line,on);}
  if(on){line.dataset.slot=slots[i];condense(line);}
 });
 still=false;
}
// A line rises into its slot as the old one lifts away; the new one waits a beat so the slot clears first.
// The leaving line stays drawn (.leaving) until it has faded, sharing the grid cell with its replacement.
const SWAP_IN=[{opacity:0,transform:'translateY(.55em)'},{opacity:1,transform:'none'}],SWAP_OUT=[{opacity:1,transform:'none'},{opacity:0,transform:'translateY(-.45em)'}];
function swapLine(line,on){
 for(const animation of line.getAnimations())if(animation.id==='swap')animation.cancel();
 line.classList.remove('leaving');
 if(REDUCED.matches)return;
 if(on)line.animate(SWAP_IN,{id:'swap',duration:480,delay:110,easing:'cubic-bezier(.2,0,0,1)',fill:'backwards'});
 else{line.classList.add('leaving');const out=line.animate(SWAP_OUT,{id:'swap',duration:240,easing:'cubic-bezier(.4,0,1,1)',fill:'forwards'});out.onfinish=()=>{line.classList.remove('leaving');out.cancel();};}
}
// Two-line lyrics share one size for the whole song, so lines don't change size as they swap.
// The size fits every line on one line, down to 70% of the chosen lyric size, so one long line
// can't shrink the whole song much. Lines still too long are split in two
// (splitLong); a line that can't be split is condensed sideways like a KTV machine does (same
// height, narrower letters), and only extreme ones wrap.
// The width a two-line lyric has: the lyrics' content box.
function lyricRoom(){const box=$('lyrics'),style=getComputedStyle(box);return box.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);}
function fitSong(){
 const container=$('lyrics'),lines=[...container.children];
 container.style.setProperty('--fit',1);
 for(const line of lines)delete line.dataset.fit;
 container.classList.add('measuring');
 const room=lyricRoom(),ratios=lines.filter(line=>line.textContent.trim()).map(line=>room/Math.max(1,line.scrollWidth)).sort((a,b)=>a-b);
 const ratio=Math.min(1,ratios[0]??1);
 container.classList.remove('measuring');
 container.style.setProperty('--fit',Math.max(0.7,Math.floor(ratio*98)/100));
}
// Measured once per layout; two-line CSS applies the result (data-fit), so other layouts ignore it.
function condense(line){
 if(line.dataset.fit!==undefined)return;
 const ratio=line.clientWidth/Math.max(1,line.scrollWidth);
 line.dataset.fit=ratio>=1?'':ratio>=0.7?'squeeze':'wrap';
 line.style.setProperty('--squeeze',Math.floor(Math.min(1,ratio)*1000)/1000);
}
let resizeTimer;addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{still=document.body.dataset.lyrics==='two';relayout();},150);});
// A line too long for the screen at the song's size is split at a word boundary, like a KTV machine:
// each part takes its own turn in the slots, with its own word timing. Prefers a break after
// punctuation, then the break that makes the parts most even. Only lines with word timing split.
// Empty break lines are dropped. Returns whether anything changed (the lyrics are then rendered again).
function splitLong(){
 const container=$('lyrics'),parts=[],index=[],room=lyricRoom()+1;let split=false;
 container.classList.add('measuring');
 [...container.children].forEach((line,i)=>{
  const source=lyrics[i],units=source.units,spans=line.children;
  index.push(parts.length);
  if(!source.text){split=true;return;}  // an empty "♪" line only marks a break, which the screen clearing shows
  if(!units||units.length<2||line.scrollWidth<=room||spans.length!==units.length){parts.push(source);return;}
  const left=[...spans].map(span=>span.offsetLeft),right=[...spans].map(span=>span.offsetLeft+span.offsetWidth);
  const width=(a,b)=>right[b-1]-left[a];
  const cut=(a,b)=>{
   if(b-a<2||width(a,b)<=room)return [[a,b]];
   let best=a+1,score=Infinity;
   for(let k=a+1;k<b;k++){
    const w1=width(a,k),w2=width(k,b),text=units[k-1][0];
    const value=Math.abs(w1-w2)/width(a,b)-(/[,，、;；:：!！?？。]\s*$/.test(text)?0.3:0)-(/\s$/.test(text)?0.1:0)+(w1>room||w2>room?1:0);
    if(value<score){score=value;best=k;}
   }
   return [...cut(a,best),...cut(best,b)];
  };
  const ranges=cut(0,units.length);if(ranges.length>1)split=true;
  ranges.forEach(([a,b],n)=>{const part=units.slice(a,b);part[part.length-1]=[part.at(-1)[0].trimEnd(),...part.at(-1).slice(1)];parts.push({...source,units:part,text:part.map(unit=>unit[0]).join('').trim(),...n?{t:part[0][1],start:part[0][1],continues:true}:{}});});
 });
 container.classList.remove('measuring');
 if(!split)return false;
 // A backing-vocal line points at its lead line; point it at the lead's last part.
 for(const part of parts)if(part.over!=null)part.over=(index[part.over+1]??parts.length)-1;
 placeLyrics(parts);
 return true;
}
function showLyrics(item){
 songLyrics=item.lyrics||[];lyricsRev=item.lyrics_rev||0;placeLyrics(songLyrics);
}
// Classic theme: the noraebang top strip and the room's clock, which counts down between broadcasts.
const classic=()=>document.body.dataset.theme==='classic';
function showClassicBar(s){$('cb-number').textContent=s.current?.number??'';$('cb-title').textContent=s.current?`${s.current.title} - ${s.current.artist}`:s.time_up?'이용해 주셔서 감사합니다':'노래를 선택해 주세요 · Pick a song';$('cb-title').classList.toggle('idle',!s.current);$('cb-reserved').textContent=String(s.upcoming.length).padStart(2,'0');}
const SPEC_GUIDE={off:'끔',latin:'로마자 Aa',jyutping:'粵拼',hangul:'한글 가'};
function showSpecs(s){$('spec-key').textContent=!s.key?'원키':`${s.key>0?'♯':'♭'}${Math.abs(s.key)}`;$('spec-tempo').textContent=`${Math.round((s.speed??1)*100)}%`;$('spec-guide').textContent=SPEC_GUIDE[s.guide]??'—';}
// Between songs Classic shows the reservation table: the next song (already on stage) first, then the queue.
const lcdSpan=(text,ghost)=>{const span=el('span',text,'lcd');span.dataset.ghost=ghost;return span;};
function showBoard(s,queued){
 const row=(item,n)=>{const li=el('li',undefined,n?'':'next'),title=el('span',item.title,'t');title.append(el('span',` · ${item.artist}`,'a'));
  li.append(el('span',n?String(n+1):'다음','ord'),lcdSpan(item.number?String(item.number):'-----','88888'),title);
  if(!n){const go=el('span','시작까지','go'),seconds=lcdSpan('','88');seconds.id='board-go';go.append(seconds);li.append(go);}
  return li;};
 const items=s.current?[s.current,...queued.slice(0,4)]:[];
 $('board-rows').replaceChildren(...items.map(row));$('board-count').textContent=String(items.length&&queued.length+1).padStart(2,'0');
}
function roomClock(){
 if(!state)return;const left=state.room_ends==null?null:Math.max(0,state.room_ends-(Date.now()/1000+serverSkew));
 $('cb-clock').hidden=left==null;if(left!=null){$('cb-clock').textContent=`⏱${String(Math.ceil(left/60)).padStart(3,'0')}분`;$('cb-clock').classList.toggle('low',left<=300);}
 $('time-up').hidden=!(classic()&&left===0&&!state.current);
}
setInterval(roomClock,1000);
// The attract screen's ticker lists the newest songbook entries; the boot screen counts the book.
let songbookCount=0;
function loadSongbook(){api('/api/songbook').then(songs=>{songbookCount=songs.length;$('ticker-track').replaceChildren(...[0,1].flatMap(()=>newSongs(songs).map(s=>{const row=el('span');row.append(el('span',String(s.number),'lcd'),s.title,el('em',s.artist));return row;})));showBoot();}).catch(()=>{});}
// The boot screen's status line, like a machine's self-check.
function showBoot(){if(!state)return;const left=state.room_ends==null?null:Math.max(0,state.room_ends-(Date.now()/1000+serverSkew)),item=(label,value,cls)=>{const s=el('span',`${label} `);s.append(el('b',value,cls));return s;};
 $('boot-status').replaceChildren(item('SONGBOOK',`${songbookCount}곡`),...(left==null?[]:[item('ROOM',`${String(Math.ceil(left/60)).padStart(3,'0')}분`)]),item('SOUND','OFF','off'));}
loadSongbook();
// The big LCD fills in as someone dials: lit digits, a blinking cursor, blank digits after it.
function showAttractDial(digits){$('attract-dial').replaceChildren(digits,...(digits.length<5?[el('span','8','blink')]:[]),'!'.repeat(Math.max(0,4-digits.length)));}
showAttractDial('');
// Score after each song: random like the machines, mostly flattering, a perfect 100 now and then.
const SCORE_TIERS=[[100,'퍼펙트!!','완벽 그 자체!','가수 데뷔 하셔도 되겠어요!','Perfect score!'],[95,'앵콜곡!!','듣는 사람들 모두 감동!','남다른 멋진 목소리!','What a voice! Encore!'],[85,'훌륭해요!','분위기 최고!','노래 실력이 대단해요!','Great singing!'],[75,'좋아요!','즐거운 노래였어요!','다음 곡도 기대할게요!','Nice one!'],[60,'힘내요!','연습하면 더 잘할 수 있어요!','다시 한 번 도전!','Keep going!']];
function randomScore(){const r=Math.random(),pick=(low,count)=>low+Math.floor(Math.random()*count);return r<.03?100:r<.6?pick(85,15):r<.85?pick(75,10):pick(60,15);}
// It shows once the singing is over (the outro plays under it) and leaves after the breather that follows the song.
let scoreTimer=null,scoredKey=null;
// karaoke-server (experimental): a real score from the singer's phone (sing.js) shows the same way, in English;
// the random one stays for Classic. Scores from the phones start at 40, hence the last tier.
SCORE_TIERS.push([0,'','','','Keep singing!']);
const SCORE_SAY=document.querySelector('.score-say').innerHTML;
let phoneScoreKey=null;
function showScore(score=randomScore(),singer=null){
 const [,label,,highlight,en]=SCORE_TIERS.find(([min])=>score>=min),start=performance.now();
 scoredKey=currentKey;clearTimeout(scoreTimer);scoreTimer=null;
 if(singer===null){document.querySelector('.score-say').innerHTML=SCORE_SAY;$('score-label').textContent=label;$('score-msg').replaceChildren(el('b',highlight),` · ${en}`);}
 else{document.querySelector('.score-say').replaceChildren(singer?`${singer}’s score`:'Your score',el('small','🎤 phone mic · experimental'));$('score-label').textContent=en;$('score-msg').replaceChildren();}
 $('score').classList.toggle('phone-score',singer!==null);$('score').hidden=false;
 (function roll(now){const k=Math.min(1,(now-start)/1200);$('score-value').textContent=Math.round(score*(1-(1-k)**3));if(k<1)requestAnimationFrame(roll);})(start);
}
// karaoke-server: a phone's score arrives just after its song ends; shown for 6 s (the server holds the countdown)
function showPhoneScore(){
 const sc=state?.score;
 if(!sc||sc.key===phoneScoreKey||Date.now()/1000+serverSkew-sc.at>10)return;
 phoneScoreKey=sc.key;showScore(sc.value,sc.singer||'');
 clearTimeout(scoreTimer);scoreTimer=setTimeout(()=>{$('score').hidden=true;scoreTimer=null;},6000);
}
function endScore(){if(!$('score').hidden&&!scoreTimer)scoreTimer=setTimeout(()=>{$('score').hidden=true;scoreTimer=null;},5000);}  // SCORE_HOLD in queue.py: Classic adds it to the breather, so the 예약곡 board follows
{const colours=['#ffe033','#ff3ea5','#63dcff','#7dff9a','#fff'];for(let i=0;i<40;i++){const bit=el('i');bit.style.cssText=`left:${Math.random()*100}%;background:${colours[i%5]};animation-delay:${-Math.random()*3.2}s;animation-duration:${2.6+Math.random()*1.6}s`;$('score-confetti').append(bit);}}
// Songbook dialling from the remote: digits show in the strip as they're typed.
let dialTimer;
function dial(digits){
 $('cb-dial').textContent=digits;$('cb-dial').hidden=!digits;showAttractDial(digits);
 clearTimeout(dialTimer);dialTimer=setTimeout(()=>{$('cb-dial').hidden=true;showAttractDial('');},8000);  // a keypad left mid-number
}
function reserved(){$('cb-dial').hidden=true;showAttractDial('');}
function placeLyrics(list){
 lyrics=list;firstLine=lyrics.findIndex(line=>line.text);$('lyrics').replaceChildren();
 slots=[];let slot=0;lyrics.forEach((line,i)=>{if(breakAfter(i-1))slot=0;slots[i]=slot;slot^=1;});
 lyrics.forEach((line,i)=>{const p=el('p',line.units?undefined:line.text||'♪','lyric');p.dir='auto';p.dataset.slot=slots[i];for(const [text,,,latin,hangul,jyutping] of line.units||[]){const span=el('span',undefined,latin||hangul||jyutping?'unit ruby':'unit');if(latin||hangul||jyutping){const word=text.trimEnd(),ruby=el('ruby',word),rt=el('rt');rt.append(el('span',latin||'','latin'),el('span',jyutping||'','jyutping'),el('span',hangul||'','hangul'));ruby.append(rt);span.append(ruby);p.append(span,text.slice(word.length));}else{span.textContent=text;p.append(span);}}$('lyrics').append(p);});$('no-lyrics').hidden=!!lyrics.length||!!state?.current?.onscreen_lyrics;$('lyrics').hidden=!lyrics.length;
}
// Stems are stored scaled down to fit FLAC; the gain restores their original level.
// Speed changes tempo only (the browser keeps pitch); the key shift is applied by the worklet.
function applyTempo(){const speed=state?.speed??1;for(const media of [music,voice]){  // karaoke-server: the video's rate is set by the sync loop
 video.defaultPlaybackRate=speed;media.defaultPlaybackRate=speed;if(media.playbackRate!==speed)media.playbackRate=speed;}if(shifter)shifter.parameters.get('ratio').value=2**((state?.key??0)/12);}
function applyGain(){applyTempo();if(!musicGain)return;musicGain.gain.value=(state?.music??1)*stemGain;voiceGain.gain.value=(state?.vocal??0.1)*stemGain;}
// The theme can be picked before sound is on; it switches the whole room (TV and phones).
for(const b of document.querySelectorAll('[data-theme-pick]'))b.onclick=()=>send({action:'theme',value:b.dataset.themePick});
async function enableSound(){
 try{
  if(!context){
   context=new AudioContext();musicGain=context.createGain();voiceGain=context.createGain();
   // Both stems run through one pitch shifter for key changes; without worklets, play at the original key.
   let out=context.destination;
   try{await context.audioWorklet.addModule('/static/pitch.js');shifter=new AudioWorkletNode(context,'pitch-shifter',{outputChannelCount:[2]});shifter.connect(out);out=shifter;}catch(e){console.warn('Key change unavailable',e);}
   context.createMediaElementSource(music).connect(musicGain).connect(out);context.createMediaElementSource(voice).connect(voiceGain).connect(out);applyGain();
  }
  await context.resume();enabled=true;send({action:'audio',value:true});$('enable').hidden=true;$('audio-error').textContent='';
 }catch(e){$('audio-error').textContent=e.message;}
}
$('enable-button').onclick=enableSound;
// karaoke-server: skip the Enable sound click when this browser already allows sound for the site (Chrome/Edge
// "Sound: Allow" site setting or --autoplay-policy=no-user-gesture-required; Firefox "Autoplay: Allow Audio and
// Video"). Without a click the AudioContext stays suspended, so the prompt shows as before.
(async()=>{
 try{
  const probe=new AudioContext();
  await Promise.race([probe.resume(),new Promise(r=>setTimeout(r,400))]);
  const allowed=probe.state==='running';probe.close();
  if(allowed)await enableSound();
 }catch{}
})();
$('fullscreen').onclick=()=>{const result=document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen();result.catch(e=>error(e.message));};
addEventListener('fullscreenchange',()=>{const full=!!document.fullscreenElement,label=full?'Exit fullscreen':'Fullscreen';$('fullscreen').classList.toggle('full',full);$('fullscreen').setAttribute('aria-label',label);$('fullscreen').title=label;});
// karaoke-server: no Music/Vocals sliders on the TV; phones control the mix (and each singer's profile).
// Bottom-bar controls for whoever sits at the TV computer.
$('tv-play').onclick=()=>send({action:state?.playing?'pause':'play'});
$('tv-skip').onclick=()=>send({action:'skip'});
$('tv-guide').onclick=()=>send({action:'guide',value:'cycle'});
music.onwaiting=()=>{buffering=true;voice.pause();video.pause();};
music.onplaying=()=>{buffering=false;if(enabled&&state?.playing&&currentKey){voice.currentTime=music.currentTime;voice.play().catch(()=>error('Vocals could not resume. Pause and play to retry.'));}};
// A song ends when its file does, or in Classic where its music stops (music_end), so the score never waits through trailing silence.
let finishedKey=null;
function finish(){if(!currentKey||finishedKey===currentKey)return;finishedKey=currentKey;if(classic()){if(scoredKey!==currentKey)showScore();endScore();}music.pause();voice.pause();video.pause();send({action:'ended',key:currentKey});}
music.onended=finish;
for(const audio of [music,voice])audio.onerror=()=>{if(currentKey)error('Audio could not load. Check the server or skip this song.');};
video.onerror=()=>{
 // karaoke-server: off the LAN a dropped download used to hide the video for the rest of the song (1.47.0, Lego House):
 // load it again, up to 3 times a song, at the music's place
 const item=state?.current,src=video.getAttribute('src'),token=generation;
 if(PUBLIC_ROUTE&&item?.video&&src&&videoRetries<3){videoRetries++;console.warn('Video failed, loading it again',video.error?.message);
  setTimeout(()=>{if(token!==generation)return;video.src=src;video.load();videoHold=null;},1500*videoRetries);return;}
 video.hidden=true;$('video-shade').hidden=true;document.body.classList.remove('has-video');};
async function start(){
 // A finished song stays paused while the server moves on, even if it stopped short of its file's end.
 if(starting||(finishedKey&&finishedKey===currentKey)||!music.paused||music.ended||music.readyState<3||voice.readyState<3)return;
 const token=generation;starting=true;
 try{
  if(seekTo!==null){music.currentTime=seekTo;seekTo=null;}
  voice.currentTime=music.currentTime;
  await Promise.all([music.play(),voice.play()]);
  if(token===generation&&!state?.playing){music.pause();voice.pause();video.pause();}
 }catch(e){
  console.warn('Playback start failed',e.name,e.message);
  if(token===generation&&e.name==='NotAllowedError'){music.pause();voice.pause();enabled=false;send({action:'audio',value:false});$('enable').hidden=false;$('audio-error').textContent='Tap Enable sound to resume playback.';}
 }finally{if(token===generation)starting=false;}
}
// karaoke-server: how the room voted on the last song's lyrics, while the countdown runs (phones cast the votes)
function showTally(between){
 const v=state.vote,tally=$('vote-tally');
 if(!v||!between||(v.closes-(Date.now()/1000+serverSkew))<=0){tally.hidden=true;return;}
 const parts=[`Lyrics in sync? <b>👍 ${v.up}</b> · <b>👎 ${v.down}</b>`];
 if(v.needed)parts.push(`${v.voted_needed} of ${v.needed} singers voted`);
 const html=parts.join(' · ');if(tally.innerHTML!==html)tally.innerHTML=html;tally.hidden=false;
}
const COUNT_IN=4;  // seconds before the first line that the lyrics appear
function frame(now){
 if(state){
  const waiting=state.current&&(Date.now()/1000+serverSkew)<state.transition_until;
  $('idle').hidden=!!state.current;$('up-next').hidden=!waiting;$('performance').hidden=!state.current||waiting;
  // Between songs, the ring drains over the breather; the card springs in as it starts.
  if(waiting){
   if(!breather)showUpNext();
   const left=Math.max(0,state.transition_until-(Date.now()/1000+serverSkew));breather=Math.max(breather,left);
   $('countdown-ring').style.strokeDashoffset=(100*(1-left/breather)).toFixed(2);const seconds=String(Math.ceil(left));if($('countdown').textContent!==seconds)$('countdown').textContent=seconds;if($('board-go'))$('board-go').textContent=seconds.padStart(2,'0');
  }else breather=0;
  showTally(!state.current||waiting);
  if(!state.current||waiting)document.body.classList.remove('intro');
  document.body.classList.toggle('between',!!waiting);
  video.hidden=!showVideo()||!!waiting||!!video.error;
  const sceneryShown=showScenery(!!waiting);
  // karaoke-server: singing with no lyric line for it (the lyrics file is incomplete): say so, so it isn't a blank
  {const t=music.currentTime,gap=!waiting&&(state.current?.uncovered||[]).some(([a,b])=>t>=a&&t<b);if($('lyrics-gap').hidden===gap)$('lyrics-gap').hidden=!gap;}
  $('video-shade').hidden=video.hidden&&!sceneryShown;
  if(state.current&&!waiting&&enabled&&state.playing)start();
  if(showVideo()&&!waiting&&!buffering&&!music.paused&&state.playing&&video.readyState>=3){
   // karaoke-server: catch up gently. A small drift is fixed by playing the video up to 10% faster or slower,
   // which you can't see; only a big one (over 1.5 s) jumps. Every jump makes the browser re-decode from the
   // last keyframe, so on a slower TV jumping at 0.12 s kept stalling the video and drifting it again.
   const drift=music.currentTime-video.currentTime,speed=state.speed??1;
   // karaoke-server: after a jump ahead (below), the video waits on its first frame there until the music arrives
   if(videoHold!==null&&music.currentTime<videoHold&&drift<0&&drift>-videoLead-1){if(!video.paused)video.pause();}
   else{
   videoHold=null;
   if(Math.abs(drift)>1.5){
    // karaoke-server: a jump to where the music is now lands where nothing is downloaded yet; through the tunnel that
    // takes seconds, so by then the music was ahead again and the video jumped again, all song long (1.47.0, Photograph:
    // never shown). So off the LAN, a jump to a part not yet downloaded lands a few seconds ahead and waits there; a
    // jump that still came too late lands further ahead next time.
    const target=music.currentTime,ready=[...Array(video.buffered.length).keys()].some(i=>video.buffered.start(i)<=target&&target+1<video.buffered.end(i));
    if(PUBLIC_ROUTE&&!ready){
     videoLead=performance.now()-lastVideoJump<15000?Math.min(videoLead*1.5,12):VIDEO_LEAD;lastVideoJump=performance.now();
     videoHold=target+videoLead;video.currentTime=videoHold;
    }else video.currentTime=target;
    video.playbackRate=speed;tvStats.jumps++;
   }
   else if(Math.abs(drift)>0.12)video.playbackRate=speed*(1+Math.max(-.1,Math.min(.1,drift*.25)));
   else if(video.playbackRate!==speed)video.playbackRate=speed;
   if(Math.abs(drift)<=1.5)tvStats.maxDrift=Math.max(tvStats.maxDrift,Math.abs(drift));  // song-start syncs aren't lag
   }
   if(videoHold===null&&video.paused&&!video.ended&&!videoStarting){videoStarting=true;const token=generation;video.play().catch(()=>{if(token===generation)video.hidden=true;}).finally(()=>{if(token===generation)videoStarting=false;});}
  }else if(!video.paused)video.pause();
  if(state.current){
   // karaoke-server: re-seek the vocals only where they're downloaded, or at most every 3 s: seeking a starved track on
   // every frame asked for a new piece each time and none ever arrived (1.47.0, Photograph: 125 requests in a minute)
   if(!music.paused&&!voice.paused&&Math.abs(voice.currentTime-music.currentTime)>0.08){
    const t=music.currentTime,ready=[...Array(voice.buffered.length).keys()].some(i=>voice.buffered.start(i)<=t&&t+0.5<voice.buffered.end(i));
    if(ready||performance.now()-lastVoiceSeek>3000){voice.currentTime=t;lastVoiceSeek=performance.now();}
   }
   const time=music.currentTime+state.offset;const lines=lyrics;let index=-1;
   // Lines switch on their sung words (start), so a stamp never cuts off the previous line's last word.
   for(let i=0;i<lines.length&&startOf(i)<=time;i++)index=i;
   // The breather hides this panel: wait for layout before measuring a line.
   // Each song starts at the beginning, without inheriting the previous scroll.
   // A backing-vocal line "(…)" is sung over the lead line, so the lead stays lit and centered under it.
   const leadLine=lines[index]?.over??index,echoing=leadLine!==index;
   if(!waiting&&(!lyricsPositioned||index!==activeLine)){
    const firstPosition=!lyricsPositioned;
    activeLine=index;
    const container=$('lyrics');
    [...container.children].forEach((line,i)=>{line.classList.toggle('active',i===index||i===leadLine);line.classList.toggle('past',i<leadLine);});
    // Before the first line is sung, keep it centered, ready for the count-in.
    const line=container.children[leadLine>=0?leadLine:firstLine];
    if(state.lyric_mode!=='two')container.scrollTo({
     top:line?Math.max(0,line.offsetTop-container.clientHeight/2+line.clientHeight/2):0,
     behavior:firstPosition?'instant':'smooth'
    });
    lyricsPositioned=true;
   }
   if(state.lyric_mode==='two'&&!waiting)twoLines(index,time);
   // Karaoke count-in: lyrics stay hidden through the intro, then dots count down to the first line.
   const remaining=firstLine>=0?startOf(firstLine)-time:0;
   if(classic()&&document.body.classList.contains('intro'))$('prelude').textContent=clock(Math.max(0,remaining));
   // Title card over the intro, like a karaoke machine: it fades before the count-in dots,
   // and a song whose lyrics start almost at once skips it.
   const cardEnd=firstLine>=0?Math.min(12,time+remaining-COUNT_IN-0.5):8;
   document.body.classList.toggle('intro',!waiting&&cardEnd>=3&&time<cardEnd);
   $('lyrics').classList.toggle('waiting',remaining>COUNT_IN);
   // Two-line mode counts in again after an instrumental break.
   const resume=state.lyric_mode==='two'&&breakAfter(index)?index+1:firstLine,left=startOf(resume)-time;
   const dots=left>0&&left<=COUNT_IN?'●'.repeat(Math.min(3,Math.ceil(left))):'';
   const dotted=$('lyrics').children[resume];
   if(counting&&counting!==dotted)counting.dataset.dots='';
   if(dotted&&dotted.dataset.dots!==dots)dotted.dataset.dots=dots;
   counting=dotted;
   // KTV wipe: each character/word fills left to right over its sung interval.
   for(const n of echoing?[leadLine,index]:[index]){
    const units=lines[n]?.units,spans=$('lyrics').children[n]?.children;
    if(units&&spans)units.forEach(([,from,to],i)=>spans[i]?.style.setProperty('--p',Math.max(0,Math.min(1,(time-from)/Math.max(.05,to-from)))));
   }
   $('elapsed').textContent=clock(music.currentTime);$('progress').parentElement.style.setProperty('--p',Math.min(1,music.currentTime/(state.current.duration||1)));
   if(classic()&&state.current.music_end&&!music.paused&&music.currentTime>=state.current.music_end)finish();
   if(now-lastReport>2000&&!music.paused){lastReport=now;send({action:'progress',key:currentKey,position:music.currentTime});}
  }
 }
 requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
// karaoke-server: the progress bar only shows progress; songs can be paused or skipped, not moved within.
const GUIDE_BADGES={off:['–','Guide off'],latin:['Aa','Romanization'],jyutping:['粵','Jyutping'],hangul:['가','한글']};
let badgeTimer;
function showGuideBadge(mode){const [icon,label]=GUIDE_BADGES[mode];showBadge(icon,'Pronunciation',label);}
// Any adjustment from a remote flashes on screen, so the room sees what changed.
// The meter shows where the value sits in its range; centred ones (key, timing) fill out from the middle.
const pct=v=>`${Math.round(v*100)}%`,signed=(v,digits=0)=>`${v>0?'+':v<0?'−':''}${Math.abs(v).toFixed(digits)}`,BADGES={
 music:v=>['♫','Music',pct(v),[0,v]],vocal:v=>['🎤','Vocals',pct(v),[0,v]],
 speed:v=>['⏱','Speed',pct(v),[0,v-0.5]],
 key:v=>[v>0?'♯':v<0?'♭':'♮','Key',signed(v),[.5,.5+v/12]],
 offset:v=>['⇆','Lyric timing',`${signed(v,1)}s`,[.5,.5+Math.max(-.5,Math.min(.5,v/10))]],
 lyric_scale:v=>['Aa','Lyric size',pct(v),[0,(v-0.6)/1.9]],
 video_mode:v=>['▣','Video',{show:'Shown',blur:'Blurred',hide:'Hidden'}[v]],
 lyric_mode:v=>['≡','Lyrics',{scroll:'Scrolling',two:'Two lines',off:'Hidden'}[v]]};
let shown=null;
function showChanges(s){
 const now=Object.fromEntries(Object.keys(BADGES).map(k=>[k,s[k]]));
 // A new song resets speed, key and timing on its own; only announce changes made mid-song.
 if(shown&&shown.song===(s.current?.key||null))for(const k in BADGES)if(now[k]!==undefined&&now[k]!==shown[k]){showBadge(...BADGES[k](now[k]));break;}
 shown={...now,song:s.current?.key||null};
}
// Queue changes from any remote get the same card: what was added, removed, moved, or became ready.
let lastQueue=null;
function showQueueChange(s){
 const queue=s.upcoming.map(i=>({key:i.key,id:i.id,title:i.title,singer:i.singer,status:i.status})),before=lastQueue;lastQueue=queue;
 if(!before)return;
 const old=new Map(before.map(i=>[i.key,i])),keys=new Set(queue.map(i=>i.key)),stage=s.current?.key;
 const added=queue.find(i=>!old.has(i.key)),removed=before.find(i=>!keys.has(i.key)&&i.key!==stage);
 if(added)return showBadge('+',added.singer?`Queued by ${added.singer}`:'Queued',added.title,null,added.id);
 if(removed)return showBadge('✕','Removed',removed.title,null,removed.id);
 const failed=queue.find(i=>i.status==='error'&&old.get(i.key).status!=='error');
 if(failed)return showBadge('!','Couldn’t prepare',failed.title,null,failed.id);
 const ready=queue.find(i=>i.status==='ready'&&old.get(i.key).status!=='ready');
 if(ready)return showBadge('✓','Ready to sing',ready.title,null,ready.id);
 const order=before.filter(i=>keys.has(i.key)).map(i=>i.key),now=queue.map(i=>i.key);
 if(order.join()!==now.join()){
  // Name the song that moved furthest, with its new place in line.
  let moved=0,best=-1;now.forEach((k,i)=>{const d=Math.abs(order.indexOf(k)-i);if(d>best){best=d;moved=i;}});
  const up=order.indexOf(now[moved])>moved;
  showBadge(up?'↑':'↓',`Moved to #${moved+1}`,queue[moved].title);
 }
}
// Classic names each notice the way the machine does.
const KO_NAMES={Music:'반주',Vocals:'음성',Speed:'템포',Key:'키','Lyric timing':'싱크','Lyric size':'가사 크기',Video:'영상',Lyrics:'가사',Pronunciation:'가이드',Queued:'예약',Removed:'취소','Couldn’t prepare':'오류','Ready to sing':'준비 완료'};
// Springs in, pulses the icon on each further change while visible, then shrinks away.
function showBadge(icon,name,value,range,art){
 const osd=$('guide-badge'),meter=$('osd-meter'),visible=!osd.hidden&&!osd.classList.contains('out');
 // karaoke-server: song notices show the song's artwork (as on the phone), with the icon as a badge on its corner.
 const pic=$('osd-art');osd.classList.toggle('has-art',!!art);pic.hidden=!art;if(art&&pic.dataset.id!==art){pic.dataset.id=art;pic.src=thumbnail(art);}
 $('guide-icon').textContent=icon;$('osd-name').textContent=classic()?KO_NAMES[name]??(name.startsWith('Moved')?'순서':name):name;$('guide-label').textContent=value;
 meter.hidden=!range;
 if(range){const [a,b]=range;meter.style.setProperty('--from',Math.min(a,b));meter.style.setProperty('--to',Math.max(a,b));}
 clearTimeout(badgeTimer);osd.classList.remove('out');osd.hidden=false;
 const glyph=$('guide-icon');glyph.classList.remove('pop');void glyph.offsetWidth;glyph.classList.add('pop');
 if(!visible){osd.classList.remove('in');void osd.offsetWidth;osd.classList.add('in');}
 badgeTimer=setTimeout(()=>{osd.classList.add('out');osd.addEventListener('animationend',()=>{if(osd.classList.contains('out')){osd.hidden=true;osd.classList.remove('out','in');}},{once:true});},1600);
}
// karaoke-server (user, 2026-11-22): a pause or skip is announced with who did it, so it never feels like a lag.
// Paused: a badge stays up until the song plays again. Resumed / skipped: the usual notice card.
function showControl(e){
 const by=e.name?` by ${e.name}`:'';
 if(e.action==='play')showBadge('▶',`Resumed${by}`,e.title,null,e.id);
 else if(e.action==='skip')showBadge('⏭',`Skipped${by}`,e.title,null,e.id);
}
function showPaused(s){
 const on=!!s.current&&!s.playing&&s.current.status==='ready',badge=$('pause-badge');
 if(on){const text=s.paused_by?`Paused by ${s.paused_by}`:'Paused';if($('pause-text').textContent!==text)$('pause-text').textContent=text;}
 badge.hidden=!on;
}
function showUpNext(){
 if(REDUCED.matches)return;
 const spring='cubic-bezier(.34,1.4,.64,1)';
 document.querySelector('.next-card').animate([{opacity:0,transform:'translateY(60px) scale(.9)'},{opacity:1,transform:'none'}],{duration:700,easing:spring,fill:'backwards'});
 document.querySelector('.next-art').animate([{opacity:0,transform:'scale(.6) rotate(-8deg)'},{opacity:1,transform:'none'}],{duration:700,delay:120,easing:spring,fill:'backwards'});
 [1,2].forEach(n=>$(`peek-${n}`).animate([{opacity:0,transform:'none'}],{duration:600,delay:200+n*100,easing:spring,fill:'backwards'}));  // ends at the CSS offset
}
// Cheers from the remotes float up the right edge, clear of the lyrics. Each tap sends a few;
// a flood of taps is capped so the screen never fills up.
function cheer(emoji){
 // karaoke-server: one emoji per tap (was a burst of 3), so the TV shows exactly as many as were sent;
 // at most 30 on screen at once.
 const count=Math.min(1,30-document.querySelectorAll('.cheer').length);
 for(let i=0;i<count;i++){
  const node=el('span',emoji,'cheer');node.style.left=`${78+Math.random()*16}vw`;document.body.append(node);
  const drift=(Math.random()-.5)*12,rise=45+Math.random()*25,spin=(Math.random()-.5)*40;
  node.animate([{transform:'translateY(0) scale(.4)',opacity:0},{transform:`translate(${drift*.3}vw,-8vh) scale(1.2) rotate(${spin*.3}deg)`,opacity:1,offset:.15},{transform:`translate(${drift}vw,-${rise}vh) scale(.9) rotate(${spin}deg)`,opacity:0}],
   {duration:REDUCED.matches?600:2600+Math.random()*900,delay:i*160,easing:'cubic-bezier(.2,.7,.3,1)',fill:'both'}).onfinish=()=>node.remove();
 }
}
// "G" on a keyboard or remote also flips the guide.
addEventListener('keydown',e=>{if(e.key==='g'||e.key==='G')send({action:'guide',value:'cycle'});});
// Songs download and separate one at a time; show the one in progress so a wait never looks like a hang.
// On an empty stage the song being prepared is the headline. During a song, preparation shows
// only as small status text in the "Up next" list, so it never covers the lyrics.
function showPrep(queued){
 const item=state.current?null:queued.find(i=>i.status!=='ready'&&i.status!=='queued')||queued.find(i=>i.status==='queued');
 $('idle-prep').hidden=!item;$('idle-hero').hidden=!!item;
 if(!item)return;
 // karaoke-server: one percentage instead of the step name (same figure as the phone's queue)
 const percent=prepPercent(item,serverSkew);
 $('idle-prep-step').textContent=`Getting ready · ${percent}%`;$('idle-prep-title').textContent=item.title;
 const bar=$('idle-prep-bar');bar.parentElement.classList.remove('busy');bar.parentElement.style.setProperty('--p',percent/100);
}
// karaoke-server: no "Open remote" on the TV; the remote is each person's phone.

// Hide the TV's controls and pointer when nobody is using the mouse or keyboard.
let stillTimer;
function wake(){document.body.classList.remove('still');clearTimeout(stillTimer);stillTimer=setTimeout(()=>document.body.classList.add('still'),3000);}
for(const type of ['pointermove','pointerdown','keydown'])addEventListener(type,wake,{passive:true});
wake();
function scaleUi(){document.body.style.setProperty('--ui',Math.max(1,Math.min(innerWidth/1920,innerHeight/1080)));}
addEventListener('resize',scaleUi);scaleUi();

// karaoke-server: fun extras from the phones. Shout-outs slide in bottom-left; photos pop up top-right as a
// polaroid. Both carry the sender's name, leave on their own, and any phone can hide them early.
const SHOUT_COLORS=['linear-gradient(120deg,#d7fc70,#f6e05e 45%,#ff7ab6)','linear-gradient(120deg,#7af0ff,#b39cff 50%,#ff7ab6)','linear-gradient(120deg,#ffd166,#ff9f68 50%,#d7fc70)'];
const PHOTO_PILE=6;  // photos on screen at once; the oldest drifts off
const funStack=el('div',undefined,'fun-stack');document.body.append(funStack);
function leave(node,after){setTimeout(()=>{node.classList.add('out');setTimeout(()=>node.remove(),600);},after);}
function showShout(e){
 const node=el('div',undefined,'shout');node.dataset.id=e.id;node.append(el('b',`${e.name} says`),el('span',e.text));
 node.style.setProperty('--tilt',`${(Math.random()*6-3).toFixed(1)}deg`);
 node.style.setProperty('--shout-bg',SHOUT_COLORS[Math.floor(Math.random()*SHOUT_COLORS.length)]);
 funStack.append(node);while(funStack.children.length>3)funStack.firstChild.remove();
 leave(node,REDUCED.matches?5000:6500);
}
function showPhoto(e){
 // Thrown onto the screen like a polaroid on a table: a random spot in the upper part (the lyrics below stay
 // readable), a random tilt, flying in from below with a spin. Up to PHOTO_PILE stay up at once.
 const card=el('figure',undefined,'polaroid');card.dataset.id=e.id;
 const image=el('img');image.alt='';image.src=`/api/photo/${encodeURIComponent(e.photo)}`;
 // Between songs the join QR code fills the middle, so photos land in the side areas instead.
 const idle=!state?.current,side=Math.random()<.5;
 card.style.left=`${(idle?(side?2+Math.random()*14:66+Math.random()*14):3+Math.random()*76).toFixed(1)}vw`;
 card.style.top=`${(idle?8+Math.random()*50:5+Math.random()*26).toFixed(1)}vh`;
 card.style.setProperty('--tilt',`${(Math.random()*30-15).toFixed(1)}deg`);
 card.style.setProperty('--from-x',`${((Math.random()<.5?-1:1)*(25+Math.random()*35)).toFixed(0)}vw`);
 card.style.setProperty('--spin',`${(Math.random()*120-60).toFixed(0)}deg`);
 // karaoke-server: written on the strip like a real polaroid: the name, then the date it was taken.
 const caption=el('figcaption',undefined,'polaroid-note');caption.append(el('span',e.name,'pn-name'));
 if(e.date){const day=new Date(`${e.date}T12:00:00`);if(!isNaN(day))caption.append(el('span',day.toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'}),'pn-date'));}
 card.append(image,caption);
 image.onload=()=>{
  document.body.append(card);
  const pile=[...document.querySelectorAll('.polaroid:not(.out)')];
  for(const old of pile.slice(0,Math.max(0,pile.length-PHOTO_PILE))){old.classList.add('out');setTimeout(()=>old.remove(),600);}
  leave(card,12000);  // long enough for a burst to pile up
 };
}
function hideFun(id){for(const node of document.querySelectorAll('.shout,.polaroid'))if(node.dataset.id===id){node.classList.add('out');setTimeout(()=>node.remove(),600);}}

// karaoke-server: long titles scroll: the now-playing title/artist at the top and the Up next list (only the song's
// title and artist; the singer's name sits by the number and stays still, user 2026-11-22).
const TV_MARQUEES='#song-title,#song-artist,#on-deck .deck-text';
setInterval(()=>marquees(TV_MARQUEES),1500);addEventListener('resize',()=>marquees(TV_MARQUEES));

// karaoke-server: tick the preparation percentages once a second (Up next rows in place, and the idle headline).
setInterval(()=>{if(!state)return;
 for(const small of document.querySelectorAll('#on-deck .deck-pct')){const item=state.upcoming.find(i=>i.key===small.dataset.key);if(item)small.textContent=`${prepPercent(item,serverSkew)}%`;}
 showPrep(state.upcoming.filter(i=>i.status!=='error'));},1000);

// karaoke-server: every 30 s while a video plays, tell the server how the TV is coping, so lag can be traced to
// decoding (dropped frames), the network (waiting for data) or sync (jumps, drift). One log line on the server.
const tvStats={jumps:0,waits:0,maxDrift:0};
video.addEventListener('waiting',()=>{if(!video.paused)tvStats.waits++;});
let lastFrames={dropped:0,total:0};
setInterval(()=>{
 if(PUBLIC_ROUTE)askPieces();
 // karaoke-server: whichever video is showing: the song's own, or scenery instead of a lyric video
 const shown=!scenery.hidden?scenery:video;
 if(!state?.current||shown.paused||shown.hidden||!shown.videoHeight)return;
 const q=shown.getVideoPlaybackQuality?.()||{droppedVideoFrames:0,totalVideoFrames:0};
 const dropped=q.droppedVideoFrames-lastFrames.dropped,total=q.totalVideoFrames-lastFrames.total;lastFrames={dropped:q.droppedVideoFrames,total:q.totalVideoFrames};
 // karaoke-server: a new video source restarts the browser's counters; skip that window instead of reporting nonsense
 if(dropped<0||total<0){tvStats.jumps=0;tvStats.waits=0;tvStats.maxDrift=0;return;}
 send({action:'tv_stats',value:{song:state.current.id,scenery:shown===scenery,height:shown.videoHeight,dropped,frames:total,waits:tvStats.waits,jumps:tvStats.jumps,max_drift:Math.round(tvStats.maxDrift*1000),parallel:PUBLIC_ROUTE&&!!navigator.serviceWorker?.controller,pieces:piecesInUse,proto:PROTOCOL||null,agent:navigator.userAgent.slice(0,160)}});
 tvStats.jumps=0;tvStats.waits=0;tvStats.maxDrift=0;
},30000);

// karaoke-server: on the between-songs countdown screen, the big card is the song about to start; below it,
// "After that" lists the following songs (artwork, title · artist, singer), as many as fit above the bottom of the
// screen, then "+N more". It replaces the two "peek" cards that used to show songs 2 and 3 under the big card.
const AFTER_MAX=12;let afterShown='';
function showAfter(s){
 const after=s.upcoming.filter(i=>i.status!=='error');
 $('next-after').hidden=!after.length;
 const key=JSON.stringify([after.length,innerHeight,...after.slice(0,AFTER_MAX).map(i=>[i.key,i.title,i.artist,i.singer])]);
 if(key===afterShown)return;afterShown=key;
 $('next-list').replaceChildren(...after.slice(0,AFTER_MAX).map(i=>{
  const row=el('li'),art=el('img');art.alt='';art.src=thumbnail(i.id);
  const text=el('span',undefined,'nl-text');text.append(el('b',i.title),el('span',` · ${i.artist}`));
  row.append(art,text,...(i.singer?[el('em',i.singer,'nl-singer')]:[]));return row;}));
 fitAfter(after.length);
}
function fitAfter(total){
 const list=$('next-list');list.querySelector('li.more')?.remove();
 if($('up-next').hidden)return;  // measured once the countdown screen shows (the 1 s tick below)
 const rows=[...list.querySelectorAll('li:not(.more)')],limit=innerHeight*.94,rowHeight=rows[0]?.getBoundingClientRect().height||0;
 if(rowHeight)while(rows.length>1&&list.getBoundingClientRect().bottom+(rows.length<total?rowHeight:0)>limit)rows.pop().remove();
 const shown=list.querySelectorAll('li:not(.more)').length;
 if(total>shown)list.append(el('li',`+${total-shown} more`,'more'));
}
setInterval(()=>{if(state&&!$('up-next').hidden){afterShown='';showAfter(state);}},1000);
addEventListener('resize',()=>{afterShown='';});

// karaoke-server: how many phones have the remote open right now (a phone that closes its browser drops off until
// it's back). Hidden when there are none.
function showPhones(n){const pill=$('phones');pill.hidden=!n;if(n)pill.textContent=`👥 ${n}`;pill.title=`${n} phone${n===1?'':'s'} connected`;}

// karaoke-server: the corner QR code is full size for the first 20 s of a song and on the countdown between songs,
// then shrinks to a small dimmed tile for the rest of the song (still scannable up close). Late joiners can find
// it; most of the time it stays out of the way.
const QR_FULL_SECONDS=20;
setInterval(()=>{
 const playingLong=!!state?.current&&!document.body.classList.contains('between')&&music.currentTime>QR_FULL_SECONDS;
 $('corner-join').classList.toggle('small',playingLong);
},1000);

// karaoke-server: 60 fps videos keep their original file, and the server also makes a 30 fps copy (video-30.mp4).
// The TV plays the original; if it drops more than 10% of frames in the first seconds, it switches to the copy at
// the same spot and remembers that this screen can't keep up with 60 fps, so later ones start on the copy.
const PREFER_30='karaoke.prefer30fps';
const prefer30=()=>{try{return localStorage.getItem(PREFER_30)==='1';}catch{return false;}};
let fpsWatch=null;
// karaoke-server: 4K copies (video-hi.mp4, AV1 or VP9) for songs that exist in 4K. This TV says which 4K codecs it
// decodes smoothly in hardware; the server fetches copies only in those. On the LAN the TV plays them; on the public
// name the 1080p video (4K is ~12-17 Mbit/s, more than the tunnel carries). If the 4K copy drops more than 10% of its
// frames, the TV switches to the 1080p video at the same spot and remembers to stay on 1080p.
const NO_HI='karaoke.no4k';
const noHi=()=>{try{return localStorage.getItem(NO_HI)==='1';}catch{return false;}};
let hiCodecs=[];
async function checkHi(){
 const probe=async(contentType,bitrate)=>{try{const r=await navigator.mediaCapabilities.decodingInfo({type:'file',video:{contentType,width:3840,height:2160,bitrate,framerate:30}});return r.supported&&r.smooth&&r.powerEfficient;}catch{return false;}};
 if(!navigator.mediaCapabilities)return;
 const [av1,vp9]=await Promise.all([probe('video/mp4; codecs="av01.0.12M.08"',13e6),probe('video/mp4; codecs="vp09.00.50.08"',18e6)]);
 hiCodecs=[...(av1?['av1']:[]),...(vp9?['vp9']:[])];
 send({action:'tv_event',value:{kind:'codecs',av1,vp9}});
}
const playsHi=item=>!PUBLIC_ROUTE&&!!item.video_hi&&hiCodecs.includes(item.video_hi==='av01'?'av1':'vp9')&&!noHi();
function videoFile(item){return `/media/${item.id}/${playsHi(item)?'video-hi.mp4':item.video_30&&prefer30()?'video-30.mp4':'video.mp4'}`;}
// karaoke-server: on the public name, the next song's video starts loading in the last minute of the current song (the
// worker keeps 8 MB of it), so it plays at once instead of stalling while the song has already begun.
let warmedKey=null;
setInterval(()=>{
 const next=state?.upcoming?.[0];
 if(!PUBLIC_ROUTE||!navigator.serviceWorker?.controller||!state?.current||!next||next.status!=='ready'||!next.video||warmedKey===next.key)return;
 if(!(music.duration>0)||music.duration-music.currentTime>60)return;
 if(next.scenery_ok&&state.lyric_video==='scenery'&&state.video_mode!=='hide')return;  // it will show scenery instead
 warmedKey=next.key;
 fetch(videoFile(next),{headers:{range:'bytes=0-262143'}}).then(r=>r.arrayBuffer()).catch(()=>{});
},5000);
setInterval(()=>{
 const sc=sceneryNow();
 if(sceneryLite()||!sc?.lite||scenery.hidden||scenery.paused||!scenery.getVideoPlaybackQuality){sceneryWatch=[];return;}
 const q=scenery.getVideoPlaybackQuality();
 sceneryWatch.push([q.droppedVideoFrames,q.totalVideoFrames]);if(sceneryWatch.length>5)sceneryWatch.shift();
 const [d0,t0]=sceneryWatch[0],dropped=q.droppedVideoFrames-d0,total=q.totalVideoFrames-t0;
 if(total<0){sceneryWatch=[];return;}  // a new source restarts the counters
 if(total<90||dropped/total<=.1)return;
 liteSong=state.current.key;sceneryWatch=[];
 console.info(`Scenery dropped ${Math.round(100*dropped/total)}% of frames: switched to the 720p copy`);
 send({action:'tv_event',value:{kind:'scenery_lite',song:state.current.id,dropped_pct:Math.round(100*dropped/total)}});
},1000);
function watchFps(item){fpsWatch=playsHi(item)?{key:item.key,id:item.id,base:null,hi:true}:item.video_30&&!prefer30()?{key:item.key,id:item.id,base:null}:null;}
setInterval(()=>{
 const w=fpsWatch;if(!w||state?.current?.key!==w.key||video.paused||!video.getVideoPlaybackQuality)return;
 const q=video.getVideoPlaybackQuality();
 if(!w.base){w.base={d:q.droppedVideoFrames,t:q.totalVideoFrames};return;}
 const dropped=q.droppedVideoFrames-w.base.d,total=q.totalVideoFrames-w.base.t;
 if(total<90)return;  // ~3 s of video before judging
 fpsWatch=null;
 if(dropped/total<=.1)return;  // this screen copes: keep 60 fps (or 4K)
 if(w.hi){
  try{localStorage.setItem(NO_HI,'1');}catch{}
  const at=music.currentTime;video.src=`/media/${w.id}/video.mp4`;video.load();
  video.addEventListener('loadedmetadata',()=>{video.currentTime=music.currentTime||at;},{once:true});
  console.info(`4K video dropped ${Math.round(100*dropped/total)}% of frames: switched to 1080p`);
  send({action:'tv_event',value:{kind:'hi_fallback',song:w.id,dropped_pct:Math.round(100*dropped/total)}});
  return;
 }
 try{localStorage.setItem(PREFER_30,'1');}catch{}
 const at=music.currentTime;video.src=`/media/${w.id}/video-30.mp4`;video.load();
 video.addEventListener('loadedmetadata',()=>{video.currentTime=music.currentTime||at;},{once:true});
 console.info(`60 fps video dropped ${Math.round(100*dropped/total)}% of frames: switched to the 30 fps copy`);
 send({action:'tv_event',value:{kind:'fps_fallback',song:w.id,dropped_pct:Math.round(100*dropped/total)}});
},1000);

// karaoke-server (EXPERIMENTAL, user 2026-12-02): the live mic trial. The singer's phone sends its mic straight here
// (WebRTC; the server only passes the handshake along) and it plays through the TV's speakers next to the music, at
// the volume the phone sets. Ends with the song. Expect ~0.15-0.3 s of delay; a phone near the speakers can howl.
let micPeer=null,micDevice=null,micKey=null,micGain=null,micNode=null;
const micAudio=new Audio();micAudio.muted=true;micAudio.autoplay=true;
function hangUpMic(tell){
 if(!micPeer)return;
 if(tell)send({action:'mic',device:micDevice,data:{bye:true}});
 micPeer.close();micPeer=null;micNode?.disconnect();micNode=null;micAudio.srcObject=null;document.body.dataset.mic='';
}
function liveMicSong(){if(micPeer&&state?.current?.key!==micKey)hangUpMic(true);}
async function liveMic(event){
 const data=event.data||{};
 try{
  if(data.sdp?.type==='offer'){
   hangUpMic(micDevice!==event.device);micDevice=event.device;micKey=event.key;
   const peer=micPeer=new RTCPeerConnection({iceServers:[]});
   peer.onicecandidate=e=>send({action:'mic',device:micDevice,data:{candidate:e.candidate?e.candidate.toJSON():null}});
   peer.onconnectionstatechange=()=>{if(peer===micPeer)document.body.dataset.mic=peer.connectionState;if(peer===micPeer&&['failed','closed'].includes(peer.connectionState))hangUpMic(false);};
   peer.ontrack=e=>{
    // the least delay the browser allows (Chrome), instead of a jitter buffer sized for calls
    try{e.receiver.jitterBufferTarget=0;}catch{}try{e.receiver.playoutDelayHint=0;}catch{}
    const stream=e.streams[0]||new MediaStream([e.track]);
    // Chrome only feeds a remote stream to Web Audio while a media element also holds it
    micAudio.srcObject=stream;micAudio.play().catch(()=>{});
    if(context){micGain||=context.createGain();micGain.connect(context.destination);micNode=context.createMediaStreamSource(stream);micNode.connect(micGain);}
    else{micAudio.muted=false;}
    setMicLevel(data.level);
   };
   await peer.setRemoteDescription(data.sdp);
   const answer=await peer.createAnswer();await peer.setLocalDescription(answer);
   send({action:'mic',device:micDevice,data:{sdp:peer.localDescription.toJSON()}});
  }else if(!micPeer||event.device!==micDevice)return;
  else if(data.candidate)await micPeer.addIceCandidate(data.candidate);
  else if(data.bye)hangUpMic(false);
  if(typeof data.level==='number')setMicLevel(data.level);
 }catch(e){console.warn('Live mic failed',e);hangUpMic(true);}
}
function setMicLevel(level){
 const v=Math.max(0,Math.min(1.5,Number(level??0.8)));
 if(micGain)micGain.gain.value=v;else micAudio.volume=Math.min(1,v);
}
