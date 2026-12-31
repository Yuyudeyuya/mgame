'use strict';
// Native MC web backups + authenticated cloud copies. Local worlds remain authoritative and are never
// overwritten by restore. The old nickname-only CloudSave protocol is deliberately NOT used.
const MCBackup = (() => {
  const MiB = 1048576, MAX_RAW = 96*MiB, MAX_FILE = 48*MiB, MAGIC = 'MCJS-BACKUP', dims = ['','~nether','~end'];
  const typed = { Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, DataView };
  const validKey = k => typeof k === 'string' && k.length <= 1000 && !['__proto__','constructor','prototype'].includes(k);
  const validWorld = id => typeof id === 'string' && /^w[a-zA-Z0-9_-]{1,96}$/.test(id);
  const pause = () => new Promise(r => setTimeout(r,0));
  const fail = msg => { throw new Error(msg); };
  function b64(bytes) { let s=''; for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768)); return btoa(s); }
  function un64(s, cap=MAX_RAW) {
    if(typeof s!=='string'||s.length>Math.ceil(cap/3)*4+4||s.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(s))fail('备份数据编码不正确');
    const v=atob(s),b=new Uint8Array(v.length);for(let i=0;i<v.length;i++)b[i]=v.charCodeAt(i);return b;
  }
  async function packValue(v, depth=0, seen=new Set()) {
    if(depth>64)fail('存档嵌套太深');
    if(v===null||typeof v==='string'||typeof v==='boolean'||Number.isFinite(v))return v;
    if(v===undefined)return ['u']; if(typeof v==='number')return ['n',String(v)];
    if(typeof v==='bigint')return ['b',String(v)];
    if(typeof v!=='object'||seen.has(v))fail('存档含无法备份的循环或类型');
    if(v instanceof Date)return ['d',v.toISOString()];
    if(v instanceof ArrayBuffer)return ['t','ArrayBuffer',b64(new Uint8Array(v))];
    if(ArrayBuffer.isView(v)){const k=v.constructor.name;if(!typed[k])fail('不支持的存档数组');return ['t',k,b64(new Uint8Array(v.buffer,v.byteOffset,v.byteLength))]}
    if(v instanceof Blob)return ['blob',v.type,b64(new Uint8Array(await v.arrayBuffer()))];
    seen.add(v);let out;
    if(Array.isArray(v)){out=['a'];for(const x of v)out.push(await packValue(x,depth+1,seen));}
    else if(v instanceof Map){out=['m'];for(const [k,x]of v)out.push([await packValue(k,depth+1,seen),await packValue(x,depth+1,seen)]);}
    else if(v instanceof Set){out=['s'];for(const x of v)out.push(await packValue(x,depth+1,seen));}
    else {out=['o'];for(const k of Object.keys(v)){if(!validKey(k))fail('存档字段无效');out.push([k,await packValue(v[k],depth+1,seen)]);}}
    seen.delete(v);return out;
  }
  function unpackValue(v,depth=0) {
    if(depth>64)fail('备份嵌套太深');
    if(v===null||typeof v==='string'||typeof v==='boolean'||Number.isFinite(v))return v;
    if(!Array.isArray(v)||v.length>1000000)fail('备份元数据无效');
    const k=v[0];
    if(k==='u'&&v.length===1)return undefined;
    if(k==='n'&&v.length===2&&['NaN','Infinity','-Infinity'].includes(v[1]))return Number(v[1]);
    if(k==='b'&&v.length===2&&typeof v[1]==='string'&&/^-?\d{1,128}$/.test(v[1]))return BigInt(v[1]);
    if(k==='d'&&v.length===2){const d=new Date(v[1]);if(!Number.isFinite(d.getTime()))fail('日期无效');return d}
    if(k==='t'&&v.length===3){const b=un64(v[2]);if(v[1]==='ArrayBuffer')return b.buffer;const C=typed[v[1]];if(!C)fail('未知数组类型');try{return new C(b.buffer)}catch(e){fail('数组长度不正确')}}
    if(k==='blob'&&v.length===3&&typeof v[1]==='string'&&v[1].length<100)return new Blob([un64(v[2])],{type:v[1]});
    if(k==='a')return v.slice(1).map(x=>unpackValue(x,depth+1));
    if(k==='s')return new Set(v.slice(1).map(x=>unpackValue(x,depth+1)));
    if(k==='m'){const m=new Map();for(const pair of v.slice(1)){if(!Array.isArray(pair)||pair.length!==2)fail('映射无效');m.set(unpackValue(pair[0],depth+1),unpackValue(pair[1],depth+1))}return m}
    if(k==='o'){const o={};for(const pair of v.slice(1)){if(!Array.isArray(pair)||pair.length!==2||!validKey(pair[0])||Object.prototype.hasOwnProperty.call(o,pair[0]))fail('对象字段无效');Object.defineProperty(o,pair[0],{value:unpackValue(pair[1],depth+1),enumerable:true,writable:true,configurable:true})}return o}
    fail('未知备份格式');
  }
  function chunkBytes(a){return a?b64(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)):null}
  function rle(b,n) {if(!(b instanceof Uint16Array)||b.length%2||!b.length||b.length>n*2)fail('区块压缩数据无效');let sum=0;for(let i=1;i<b.length;i+=2){if(!b[i])fail('区块长度无效');sum+=b[i];if(sum>n)fail('区块长度无效')}if(sum!==n)fail('区块高度不一致')}
  function checkMeta(m){if(!m||typeof m!=='object'||!validWorld(m.id)||typeof m.name!=='string'||m.name.length>200||!['string','number'].includes(typeof m.seed)||![undefined,1,2].includes(m.gen))fail('世界元数据无效');if(m.mods!==undefined&&(!Array.isArray(m.mods)||m.mods.length>256||m.mods.some(x=>typeof x!=='string'||!/^[a-z0-9_]{1,32}$/.test(x))))fail('世界模组清单无效');}
  function readRow(key,base,dim,rec,rows){
    const parts=String(key).split(':');if(parts.length!==3||parts[0]!==base)fail('区块键无效');
    const x=Number(parts[1]),z=Number(parts[2]);if(!Number.isInteger(x)||!Number.isInteger(z)||x < -32768||x > 32767||z < -32768||z > 32767)fail('区块坐标无效');
    if(!rec||!(rec.b instanceof Uint16Array)||!(rec.m instanceof Uint16Array)||rec.w&&!(rec.w instanceof Uint32Array))fail('区块存档异常');
    rows.push([dim,x,z,rec]);
  }
  async function snapshot(id){
    if(!validWorld(id))fail('请先选择自己的本地世界');
    const rows=[];let meta=null,bytes=0;
    const count=rec=>{bytes+=rec.b.byteLength+rec.m.byteLength+(rec.w?.byteLength||0);if(bytes>MAX_RAW)fail('世界较大，超过当前安全备份上限')};
    if(DB.backend==='idb'){
      const db=await DB.wait();
      await new Promise((ok,no)=>{
        const t=db.transaction(['worlds','chunks'],'readonly'), worlds=t.objectStore('worlds'), chunks=t.objectStore('chunks');
        const r=worlds.get(id);r.onsuccess=()=>{meta=r.result};
        let problem=null;
        dims.forEach((suffix,dim)=>{
          const base=id+suffix, q=chunks.openCursor(IDBKeyRange.bound(base+':',base+':\uffff'));
          q.onsuccess=()=>{const c=q.result;if(!c)return;try{count(c.value);readRow(c.key,base,dim,c.value,rows);c.continue()}catch(e){problem=e;try{t.abort()}catch(x){}}};
        });
        t.oncomplete=ok;t.onabort=()=>no(problem||t.error||new Error('读取快照失败'));t.onerror=()=>no(t.error||new Error('读取快照失败'));
      });
    }else{
      meta=await DB.getWorld(id);
      for(let d=0;d<dims.length;d++){const base=id+dims[d];for(const k of await DB.chunkKeys(base)){const x=Math.floor(k/65536)-32768,z=k%65536-32768,rec=await DB.getChunk(base,x,z);if(!rec)fail('读取区块失败');count(rec);rows.push([d,x,z,rec]);}}
    }
    checkMeta(meta);if(rows.length>20000)fail('区块太多，请先保留本地存档');
    return {meta,rows};
  }
  async function make(id){
    const snap=await snapshot(id),meta={...snap.meta};delete meta.cloud;delete meta.cloudV2;
    const rows=[];for(const [d,x,z,r] of snap.rows){rows.push([d,x,z,chunkBytes(r.b),chunkBytes(r.m),chunkBytes(r.w)]);if(rows.length%32===0)await pause()}
    const body=JSON.stringify({magic:MAGIC,version:1,endian:'LE',meta:await packValue(meta),chunks:rows});
    const raw=new TextEncoder().encode(body);if(raw.byteLength>MAX_RAW)fail('备份体积超过当前安全上限');
    if(typeof CompressionStream==='undefined')fail('当前浏览器不支持备份压缩，请升级浏览器');
    const b=new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    if(b.byteLength>MAX_FILE)fail('备份文件过大');return {bytes:b,meta:snap.meta,chunks:rows.length};
  }
  async function decode(bytes){
    if(bytes.byteLength<3||bytes.byteLength>MAX_FILE||bytes[0]!==31||bytes[1]!==139)fail('不是有效的网页版存档备份文件');
    const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();let parts=[],n=0;
    try{while(true){const q=await reader.read();if(q.done)break;n+=q.value.length;if(n>MAX_RAW){await reader.cancel();fail('备份解压超过安全上限')}parts.push(q.value)}}finally{reader.releaseLock()}
    const raw=new Uint8Array(n);let at=0;for(const p of parts){raw.set(p,at);at+=p.length}parts=[];
    let data;try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))}catch(e){fail('备份文件已损坏')}
    if(!data||data.magic!==MAGIC||data.version!==1||data.endian!=='LE'||!Array.isArray(data.chunks)||data.chunks.length>20000)fail('网页版备份格式不支持');
    const meta=unpackValue(data.meta);checkMeta(meta);delete meta.cloud;delete meta.cloudV2;
    const nCells=(meta.gen>=2?384:256)*256,rows=[],seen=new Set();
    for(const v of data.chunks){
      if(!Array.isArray(v)||v.length!==6||!Number.isInteger(v[0])||v[0]<0||v[0]>2||!Number.isInteger(v[1])||!Number.isInteger(v[2])||v[1]<-32768||v[1]>32767||v[2]<-32768||v[2]>32767)fail('备份区块坐标无效');
      const k=v.slice(0,3).join(':');if(seen.has(k))fail('备份区块重复');seen.add(k);
      let b,m,w=null;try{b=new Uint16Array(un64(v[3],nCells*4).buffer);m=new Uint16Array(un64(v[4],nCells*4).buffer);if(v[5]!==null)w=new Uint32Array(un64(v[5],nCells*4).buffer)}catch(e){fail('备份区块数据损坏')}
      rle(b,nCells);rle(m,nCells);if(w&&[...w].some(i=>i>=nCells))fail('含水方块索引无效');
      rows.push([v[0],v[1],v[2],{b,m,...(w?{w}: {})}]);if(rows.length%64===0)await pause();
    }
    return {meta,rows};
  }
  async function restore(bytes, suffix='（备份恢复）', cloud=null){
    const s=await decode(bytes);const id='w'+crypto.randomUUID().replace(/-/g,'');
    const meta={...s.meta,id,name:String(s.meta.name).slice(0,120)+suffix,lastPlayed:Date.now()};
    if(cloud)meta.cloudV2=cloud;
    if(await DB.getWorld(id))fail('新世界ID冲突，请重试');
    if(DB.backend==='idb'){
      const db=await DB.wait();await new Promise((ok,no)=>{
        const tx=db.transaction(['worlds','chunks'],'readwrite'),w=tx.objectStore('worlds'),c=tx.objectStore('chunks');
        try{w.add(meta);for(const [d,x,z,r]of s.rows)c.add(r,id+dims[d]+':'+x+':'+z)}catch(e){try{tx.abort()}catch(x){};no(e)}
        tx.oncomplete=ok;tx.onerror=()=>no(tx.error||new Error('导入事务失败'));tx.onabort=()=>no(tx.error||new Error('导入已取消，原档不受影响'));
      });
    }else{
      try{for(const d of [0,1,2]){const rows=s.rows.filter(r=>r[0]===d).map(r=>r.slice(1));for(let i=0;i<rows.length;i+=64)await DB.putChunks(id+dims[d],rows.slice(i,i+64))}await DB.putWorld(meta)}
      catch(e){try{await DB.deleteWorld(id)}catch(x){}throw e}
    }
    return meta;
  }
  function backupName(player,id,name){const clean=(s,n)=>String(s||'').replace(/[\\/:*?"<>|\u0000-\u001f]/g,'_').trim().slice(0,n)||'MC';return clean(player||'Player',16)+'__'+clean(id,48)+'__'+clean(name,40)+'__'+new Date().toISOString().slice(0,10)+'.mcbackup'}
  function downloadFile(bytes,name){const blob=new Blob([bytes],{type:'application/octet-stream'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000)}
  async function exportFile(id){const p=await make(id);const player=(typeof CloudV2!=='undefined'&&CloudV2.account?.name)||(typeof Account!=='undefined'&&Account.name)||'Player';const name=backupName(player,p.meta.id,p.meta.name);downloadFile(p.bytes,name);return {...p,filename:name}}
  return {make,decode,restore,exportFile,backupName,downloadFile,MAX_FILE};
})();
const CloudV2 = (() => {
  const MAX=8*1048576,INTERVAL=10*60*1000;let account=null,busy=false,sessionT=0,serverInfo=null;const queued=new Set();
  const base=()=>gameServerUrl(window.NET_CONFIG?.rooms||window.NET_CONFIG?.p2p||'')+'/api/cloud/v2';
  async function request(route,opts={}){
    if(!gameServerUrl(window.NET_CONFIG?.rooms||window.NET_CONFIG?.p2p||''))throw new Error('云存档服务地址未配置');
    const r=await fetch(base()+route,{credentials:'include',cache:'no-store',...opts});return r;
  }
  async function json(route,opts={}){const r=await request(route,opts);const j=await r.json().catch(()=>({error:'云服务暂不可用'}));if(!r.ok){const e=new Error(j.error||'云存档请求失败');e.status=r.status;e.payload=j;throw e}return j}
  const body=x=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(x)});
  async function available(){try{const j=await json('/health');const ok=j.ok===true&&Number.isFinite(j.maxWorldBytes)&&Number.isFinite(j.quota);serverInfo=ok?j:null;return ok}catch(e){serverInfo=null;return false}}
  async function session(){sessionT=Date.now();try{account=await json('/auth/session')}catch(e){account=null}return account}
  async function login(name,password,invite,register){account=await json(register?'/auth/register':'/auth/login',body({name,password,invite}));return account}
  async function logout(){try{await json('/auth/logout',body({}))}finally{account=null}}
  async function list(){return json('/worlds')}
  async function sha256(bytes){const b=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));return Array.from(b,x=>x.toString(16).padStart(2,'0')).join('')}
  async function save(id,auto=false,newCopy=false,target=null){
    if(busy)throw new Error('已有云存档任务，请稍后');
    if(!account)throw new Error('请先登录云存档');busy=true;
    try{
      const pack=await MCBackup.make(id);
      const cap=serverInfo?.maxWorldBytes||MAX;if(pack.bytes.length>cap)throw new Error('单档超过 '+(cap/1048576)+' MiB 上限；本地世界已保留，请导出备份');
      const prior=!newCopy&&pack.meta.cloudV2?.account?.toLowerCase()===account.name.toLowerCase()?pack.meta.cloudV2:null;
      if(target&&(!/^[a-f0-9]{32}$/.test(target.id)||!Number.isSafeInteger(target.rev)||target.rev<1||target.deletedAt))throw new Error('请选择有效的云存档');
      const key=target?.id||prior?.id||crypto.randomUUID().replace(/-/g,''),rev=target?.rev||prior?.rev||0,sha=await sha256(pack.bytes);
      const r=await json('/worlds/'+key,{method:'PUT',headers:{'Content-Type':'application/octet-stream','X-MC-Name':encodeURIComponent(pack.meta.name.slice(0,80)),'X-MC-Base':String(rev),'X-MC-Sha256':sha},body:pack.bytes});
      const link={id:key,rev:r.world.rev,account:account.name,auto:!!auto,at:Date.now(),played:pack.meta.lastPlayed};
      if(DB.backend==='idb')await DB.tx('worlds','readwrite',s=>{const q=s.get(id);q.onsuccess=()=>{if(q.result)s.put({...q.result,cloudV2:link})}});
      else{const current=await DB.getWorld(id);if(current){current.cloudV2=link;await DB.putWorld(current)}}
      if(typeof game!=='undefined'&&game.worldMeta?.id===id)game.worldMeta.cloudV2=link;
      return r;
    }finally{busy=false}
  }
  async function restore(entry,previous=false){
    if(busy)throw new Error('已有云存档任务，请稍后');
    if(!account)throw new Error('请先登录云存档');busy=true;
    try{
      const r=await request('/worlds/'+entry.id+(previous?'?previous=1':''));
      if(!r.ok){const j=await r.json().catch(()=>({}));throw new Error(j.error||'云存档下载失败')}
      if(Number(r.headers.get('Content-Length'))>MAX)throw new Error('云存档大小异常');
      const b=new Uint8Array(await r.arrayBuffer());if(b.length>MAX||await sha256(b)!==r.headers.get('X-MC-Sha256'))throw new Error('云存档校验失败，未导入');
      const link=previous?null:{id:entry.id,rev:Number(r.headers.get('X-MC-Revision')),account:account.name,auto:false,at:Date.now()};
      return await MCBackup.restore(b,previous?'（旧云端版本）':'（云端恢复）',link);
    }finally{busy=false}
  }
  async function setAuto(id,enabled){const m=await DB.getWorld(id),l=m?.cloudV2;if(!l||!account||l.account.toLowerCase()!==account.name.toLowerCase())throw new Error('先上传所选本地世界');const link={...l,auto:!!enabled};if(DB.backend==='idb')await DB.tx('worlds','readwrite',s=>{const q=s.get(id);q.onsuccess=()=>{if(q.result?.cloudV2?.id===l.id)s.put({...q.result,cloudV2:link})}});else await DB.putWorld({...m,cloudV2:link});if(typeof game!=='undefined'&&game.worldMeta?.id===id)game.worldMeta.cloudV2=link;}
  async function disableLocalAuto(entry){for(const w of await DB.listWorlds()){if(w.cloudV2?.id===entry.id&&w.cloudV2?.account?.toLowerCase()===account?.name?.toLowerCase()&&w.cloudV2.auto)await setAuto(w.id,false)}}
  async function mutate(entry,action){if(busy)throw new Error('已有云存档任务，请稍后');if(!account)throw new Error('请先登录云存档');busy=true;try{const j=await json('/worlds/'+entry.id+'/'+action,body({base:entry.rev,confirmId:entry.id}));if(action==='trash'||action==='purge')try{await disableLocalAuto(entry)}catch(e){}return j}finally{busy=false}}
  async function download(entry,previous=false){if(busy||!account)throw new Error('云存档任务不可用');busy=true;try{const r=await request('/worlds/'+entry.id+(previous?'?previous=1':''));if(!r.ok)throw new Error('云备份下载失败');const b=new Uint8Array(await r.arrayBuffer());if(b.length>(serverInfo?.maxWorldBytes||MAX)||await sha256(b)!==r.headers.get('X-MC-Sha256'))throw new Error('云备份校验失败');const name=MCBackup.backupName(account.name,entry.id,entry.name);MCBackup.downloadFile(b,name);return name}finally{busy=false}}
  function schedule(id){
    if(busy||queued.has(id))return;queued.add(id);
    setTimeout(async()=>{
      try{
        const m=await DB.getWorld(id),l=m?.cloudV2;
        if(!l?.auto||Date.now()-l.at<INTERVAL||l.played===m.lastPlayed)return;
        if(!account&&Date.now()-sessionT>60000)await session();
        if(l.account.toLowerCase()!==account?.name?.toLowerCase())return;
        await save(id,true);
        if(typeof game!=='undefined')game.ui?.message('云存档已更新','#55FF55');
      }catch(e){if(e.status===409||e.status===404)try{await setAuto(id,false)}catch(x){}if(typeof game!=='undefined')game.ui?.message('云存档未更新：'+e.message+'（本地存档保留）','#FFAA55')}
      finally{queued.delete(id)}
    },1500);
  }
  const saveLocal=Game.prototype.saveWorld;
  Game.prototype.saveWorld=async function(...args){
    const id=this.worldMeta?.id;const out=await saveLocal.apply(this,args);
    if(id&&!this.p2pGuest&&!this.net&&/^w/.test(id))schedule(id);return out;
  };
  return {available,session,login,logout,list,save,restore,mutate,setAuto,download,get info(){return serverInfo},get account(){return account},get busy(){return busy}};
})();


const mcSize=n=>Number.isFinite(n)?(n/1048576).toFixed(n%1048576?2:0)+' MiB':'—';
const mcDate=t=>Number.isFinite(Number(t))&&Number(t)>0?new Date(Number(t)).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}):'未知时间';
const mcShort=id=>String(id||'').slice(0,8);
function mcWidget(x,y,w,label,onClick,enabled=true){return {x,y,w,h:20,label,onClick,enabled}}
class CloudManagerConfirmScreen extends MenuScreen{
  constructor(g,parent,title,lines,yes,action){super(g,title);this.titleY=24;this.parent=parent;this.lines=lines;this.yes=yes;this.action=action}
  layout(){const u=this.game.ui,c=u.w/2,w=Math.min(148,(u.w-16)/2);this.widgets=[mcWidget(c-w-3,u.h-44,w,this.yes,()=>{this.game.ui.open(this.parent);this.action()}),mcWidget(c+3,u.h-44,w,'取消',()=>this.onEsc())]}
  drawExtra(u){let y=54;for(const line of this.lines){let left=String(line);while(left){let t=left;while(t.length&&Font.width(t)>u.w-18)t=t.slice(0,-1);if(!t)break;Font.center(u.ctx,t,u.w/2,y,'#E0E0E0');left=left.slice(t.length);y+=13}}}
  onEsc(){this.game.ui.open(this.parent)}
}
class CloudManagerAuthScreen extends MenuScreen{
  constructor(g,parent,reg=false){super(g,reg?'注册云存档账号':'登录云存档');this.parent=parent;this.reg=reg;this.titleY=12;this.player=CloudV2.account?.name||(typeof Account!=='undefined'&&Account.name)||'';this.password='';this.invite='';this.field=null;this.note='';this.running=false;this.fields=[]}
  layout(){const u=this.game.ui,c=u.w/2,w=Math.min(242,u.w-28);this.fields=[{key:'player',label:'玩家 ID（3–16位英文、数字或下划线）',y:42,max:16},{key:'password',label:'自设云存档密码（至少8字符）',y:76,max:128,secret:true}];if(this.reg)this.fields.push({key:'invite',label:'首次注册邀请码',y:110,max:128,secret:true});for(const k of this.fields){k.x=c-w/2;k.w=w;k.h=20}const bw=Math.min(116,(u.w-24)/2);this.widgets=[mcWidget(c-bw-3,u.h-52,bw,this.reg?'注册':'登录',()=>this.submit(),!this.running),mcWidget(c+3,u.h-52,bw,this.reg?'已有账号':'首次注册',()=>this.switchMode(),!this.running),mcWidget(c-70,u.h-28,140,'返回',()=>this.onEsc(),!this.running)];if(this.field&&!this.running)this.focus(this.field)}
  focus(key){const u=this.game.ui,r=this.fields.find(f=>f.key===key);if(!r||this.running)return;this.field=key;u.showInput(r.x+4,r.y+5,r.w-8,10,this[key],()=>this.submit(),{max:r.max,secret:!!r.secret,onInput:v=>{this[key]=key==='player'?v.replace(/[^A-Za-z0-9_]/g,'').slice(0,16):v},onEsc:()=>this.onEsc()})}
  mouseDown(u,x,y,b){if(b===0){for(const f of this.fields)if(x>=f.x&&x<=f.x+f.w&&y>=f.y&&y<=f.y+f.h){this.focus(f.key);return}}super.mouseDown(u,x,y,b)}
  drawExtra(u){const c=u.ctx;for(const f of this.fields){Font.draw(c,fitText(f.label,f.w),f.x,f.y-11,'#A0A0A0');u.nine(this.field===f.key?'text_field_hl':'text_field',f.x,f.y,f.w,f.h,1);if(this.field!==f.key){const v=f.secret?'*'.repeat(String(this[f.key]||'').length):String(this[f.key]||'');Font.draw(c,fitText(v,f.w-10),f.x+4,f.y+6,'#E0E0E0')}}if(this.note)Font.center(c,fitText(this.note,u.w-12),u.w/2,u.h-68,'#FF8080')}
  async submit(){if(this.running)return;if(!/^[A-Za-z0-9_]{3,16}$/.test(this.player)||this.password.length<8||this.reg&&!this.invite){this.note='请填写有效的玩家ID、密码和首次邀请码';return}this.running=true;this.game.ui.hideInput();this.layout();try{await CloudV2.login(this.player,this.password,this.invite,this.reg);this.password='';this.invite='';this.game.ui.open(this.parent);this.parent.tab='cloud';this.parent.note='已登录 '+CloudV2.account.name;await this.parent.refresh()}catch(e){this.note=e.message;this.running=false;this.layout()}}
  switchMode(){const n=new CloudManagerAuthScreen(this.game,this.parent,!this.reg);n.player=this.player;this.game.ui.open(n)}
  close(){this.password='';this.invite=''}
  onEsc(){if(this.running)return;this.game.ui.open(this.parent)}
}
class CloudWorldMoreScreen extends MenuScreen{
  constructor(g,parent,entry,tab){super(g,'存档操作');this.parent=parent;this.entry=entry;this.tab=tab;this.titleY=12}
  layout(){const u=this.game.ui,c=u.w/2,w=Math.min(210,u.w-22),p=this.parent,e=this.entry,t=this.tab;const actions=[];if(t==='local'){actions.push(['另存为新的云副本',()=>p.confirmCopy(e),!!CloudV2.account],['低频自动同步：'+(e.cloudV2?.auto?'开':'关'),()=>p.run(()=>CloudV2.setAuto(e.id,!e.cloudV2?.auto),'已更新此世界的自动备份设置'),!!CloudV2.account&&!!e.cloudV2]);}else if(t==='cloud'){actions.push(['下载云备份文件',()=>p.run(async()=>{p.note='已下载 '+await CloudV2.download(e)},null),true],['恢复上一个版本',()=>p.restoreWorld(e,false,true),!!e.previous]);}
    actions.push(['复制完整'+(t==='local'?'本地':'云')+'ID',()=>p.run(async()=>{await navigator.clipboard.writeText(e.id)},'已复制完整ID'),true],['返回',()=>{},true]);let y=76;this.widgets=actions.map(([label,fn,enabled])=>{const a=mcWidget(c-w/2,y,w,label,()=>{this.game.ui.open(p);fn()},enabled);y+=24;return a})}
  drawExtra(u){Font.center(u.ctx,fitText(this.entry.name,u.w-10),u.w/2,32,'#FFFFFF');const id=String(this.entry.id);Font.center(u.ctx,fitText(id,u.w-10),u.w/2,45,'#A0A0A0');if(this.tab==='cloud')Font.center(u.ctx,fitText('当前 '+mcSize(this.entry.bytes)+' · 上一个版本 '+mcSize(this.entry.previousBytes||0),u.w-10),u.w/2,58,'#A0A0A0')}
  onEsc(){this.game.ui.open(this.parent)}
}
class CloudManagerScreen extends MenuScreen{
  constructor(g,parent,selected=null,onRefresh=()=>{}){super(g,'世界存档管理');this.parent=parent;this.onRefresh=onRefresh;this.titleY=8;this.tab='local';this.local=[];this.localId=selected?.id||null;this.cloudId=null;this.trashId=null;this.data=null;this.icons={};this.scroll=0;this.busy=false;this.checked=false;this.cloudReady=false;this.note='正在读取本地存档…';this.refresh(true)}
  async refresh(init=false){try{this.local=(await DB.listWorlds()).filter(w=>/^w/.test(w.id));if(!this.local.some(w=>w.id===this.localId))this.localId=this.local[0]?.id||null;if(init||!this.checked){this.cloudReady=await CloudV2.available();this.checked=true;if(this.cloudReady)await CloudV2.session()}this.data=this.cloudReady&&CloudV2.account?await CloudV2.list():null;if(this.data){if(!this.data.worlds.some(w=>w.id===this.cloudId))this.cloudId=this.data.worlds[0]?.id||null;if(!(this.data.trash||[]).some(w=>w.id===this.trashId))this.trashId=this.data.trash?.[0]?.id||null}if(init)this.note=this.cloudReady?'选择一个世界进行操作':'云服务不可用，本地存档不受影响'}catch(e){this.note=e.message||String(e)}if(this.game.ui.screen===this)this.layout()}
  localSelected(){return this.local.find(w=>w.id===this.localId)}
  rows(){return this.tab==='local'?this.local:this.tab==='cloud'?(this.data?.worlds||[]):(this.data?.trash||[])}
  selected(){const id=this.tab==='local'?this.localId:this.tab==='cloud'?this.cloudId:this.trashId;return this.rows().find(w=>w.id===id)}
  selectedId(id){if(this.tab==='local')this.localId=id;else if(this.tab==='cloud')this.cloudId=id;else this.trashId=id}
  setTab(t){if(this.busy)return;this.tab=t;this.scroll=0;if(t!=='local'&&!CloudV2.account&&this.cloudReady){this.game.ui.open(new CloudManagerAuthScreen(this.game,this));return}this.layout();if(t!=='local')this.refresh()}
  async run(fn,msg){if(this.busy)return;this.busy=true;this.layout();try{await fn();if(msg)this.note=msg;await this.refresh()}catch(e){this.note=e.message||String(e);await this.refresh()}finally{this.busy=false;if(this.game.ui.screen===this)this.layout()}}
  confirm(title,lines,yes,action){if(this.busy)return;this.game.ui.open(new CloudManagerConfirmScreen(this.game,this,title,lines,yes,action))}
  async openLocal(w){if(!w||this.game.state!=='title')return;this.game.ui.hideInput();await this.game.loadWorld(w.id)}
  restoreWorld(w,open=false,old=false){return this.run(async()=>{this.note='正在验证并恢复…';const m=await CloudV2.restore(w,old);this.localId=m.id;this.tab='local';this.note='已恢复为新本地世界，原档保留';if(open)await this.openLocal(m)},null)}
  exportLocal(w){return this.run(async()=>{this.note='正在打包备份…';const p=await MCBackup.exportFile(w.id);this.note='已导出 '+p.filename},null)}
  upload(w,newCopy=false,target=null){if(!w||!CloudV2.account)return;return this.run(async()=>{this.note='正在打包并校验上传…';const auto=!newCopy&&w.cloudV2?.auto&&w.cloudV2.account?.toLowerCase()===CloudV2.account.name.toLowerCase();const r=await CloudV2.save(w.id,auto,newCopy,target);this.cloudId=r.world.id;this.note='已上传云端版本 '+r.world.rev+'，本地档保留'},null)}
  confirmCopy(w){if(!CloudV2.account)return;this.confirm('创建新的云存档',['本地世界：'+w.name,'本地ID：'+mcShort(w.id),'新副本占用额外云容量，原云档保留。'],'创建副本',()=>this.upload(w,true))}
  uploadSelected(w){const link=w?.cloudV2,own=link?.account?.toLowerCase()===CloudV2.account?.name?.toLowerCase();const target=own&&this.data?.worlds.find(x=>x.id===link.id);if(own&&!target){this.note='原云档不存在或在回收站；请使用更多→另存云副本';return}if(target&&target.rev!==link.rev){this.note='云端有新版；请在云存档选中目标后确认替换';return}this.upload(w)}
  replace(w){const l=this.localSelected();if(!l||!w)return;this.confirm('确认替换此云存档',['来源：'+l.name+'（本地 '+mcShort(l.id)+'）','目标：'+w.name+'（云端 '+mcShort(w.id)+' · v'+w.rev+'）','将保留一个旧版本，原本地世界不删除。'],'确认替换',()=>this.upload(l,false,w))}
  deleteLocal(w){this.confirm('确认删除本地世界',['世界：'+w.name,'本地ID：'+mcShort(w.id),'仅永久删除此浏览器的本地世界，不删除任何云档。','建议先导出或上传备份。'],'删除本地',()=>this.run(async()=>{if(this.game.state!=='title')throw new Error('请先退出当前世界');await DB.deleteWorld(w.id);this.localId=null},'已删除选定本地世界，云档未动'))}
  trashWorld(w){this.confirm('移到云回收站',['世界：'+w.name,'云ID：'+mcShort(w.id)+' · v'+w.rev,'可恢复；仍占用云容量，本地世界不删除。'],'移到回收站',()=>this.run(async()=>{await CloudV2.mutate(w,'trash');this.cloudId=null},'已移到回收站，本地原档保留'))}
  recoverTrash(w){this.confirm('恢复云存档',['世界：'+w.name,'云ID：'+mcShort(w.id),'恢复只影响云端列表，不覆盖本地。'],'恢复云档',()=>this.run(async()=>{const r=await CloudV2.mutate(w,'restore-trash');this.cloudId=r.world.id;this.tab='cloud'},'已恢复云存档'))}
  purgeTrash(w){this.confirm('永久删除云存档？',['世界：'+w.name,'云ID：'+mcShort(w.id),'将清除当前版和上一版，共 '+mcSize(w.bytes+(w.previousBytes||0)),'不可恢复；不会删除本地存档。'],'永久删除',()=>this.run(async()=>{const r=await CloudV2.mutate(w,'purge');this.note='已释放 '+mcSize(r.freedBytes)+' 云容量；本地未动';this.trashId=null},null))}
  importLocal(){const inp=document.createElement('input');inp.type='file';inp.accept='.mcbackup,application/octet-stream';inp.onchange=()=>{const file=inp.files?.[0];if(!file)return;this.run(async()=>{if(file.size>MCBackup.MAX_FILE)throw new Error('备份文件过大');const m=await MCBackup.restore(new Uint8Array(await file.arrayBuffer()));this.localId=m.id;this.tab='local'},'已导入新本地世界，未覆盖原档')};inp.click()}
  accountMenu(){if(!this.cloudReady){this.note='云保存服务暂不可用';return}if(!CloudV2.account){this.game.ui.open(new CloudManagerAuthScreen(this.game,this));return}this.confirm('云存档账号',['当前玩家 ID：'+CloudV2.account.name,'全站账号上限 '+(this.data?.maxAccounts??'—')+' · 全站容量 '+mcSize(this.data?.maxTotalBytes),'退出登录不会删除本地及云端存档。'],'退出登录',()=>this.run(async()=>{await CloudV2.logout();this.data=null;this.tab='local'},'已退出，存档全部保留'))}
  localState(w){const l=w.cloudV2;if(!l||l.account?.toLowerCase()!==CloudV2.account?.name?.toLowerCase())return ['仅本地','#AAAAAA'];const c=this.data?.worlds.find(x=>x.id===l.id);if(!c)return ['原云档不可用或在回收站','#FFAA55'];if(c.rev!==l.rev)return ['云端有更新，需确认替换','#FFAA55'];if(l.played!==undefined&&l.played!==w.lastPlayed)return ['本地已更新，待上传','#FFFF80'];return ['已云备份 v'+l.rev+(l.auto?' · 自动':'') ,'#80FF80']}
  layout(){const u=this.game.ui,c=u.w/2,w=Math.min(316,u.w-8),x=Math.floor(c-w/2),tabs=['local','cloud','trash','account'],names=['本地世界','云存档','回收站',CloudV2.account?'账号 / 退出':'登录'];this.title=CloudV2.account?fitText('世界存档管理 · 玩家ID '+CloudV2.account.name,u.w-8):'世界存档管理';this.widgets=[];let tx=x;for(let i=0;i<tabs.length;i++){const tw=Math.floor((w-9)/4);this.widgets.push(mcWidget(tx,22,tw,this.tab===tabs[i]?'['+names[i]+']':names[i],()=>i===3?this.accountMenu():this.setTab(tabs[i]),!this.busy&&(i!==3||this.checked)));tx+=tw+3}
    this.top=74;this.bottom=u.h-76;this.rowW=Math.min(300,u.w-12);this.rowX=Math.floor(c-this.rowW/2);const s=this.selected(),l=this.localSelected(),managed=this.data?.managementVersion>=1;const a=!!s&&!this.busy,cloud=!!CloudV2.account&&!this.busy&&!!this.data;const isLocal=this.tab==='local';const opts=isLocal?[
      ['进入世界',()=>this.openLocal(s),a],['上传 / 更新',()=>this.uploadSelected(s),a&&cloud],['导出备份',()=>this.exportLocal(s),a],
      ['删除本地',()=>this.deleteLocal(s),a],['导入',()=>this.importLocal(),!this.busy],['更多…',()=>this.game.ui.open(new CloudWorldMoreScreen(this.game,this,s,'local')),a],['返回',()=>this.back(),!this.busy]
    ]:this.tab==='cloud'?[
      ['恢复并打开',()=>this.restoreWorld(s,true),a&&cloud],['恢复副本',()=>this.restoreWorld(s,false),a&&cloud],['替换指定档',()=>this.replace(s),a&&cloud&&!!l],
      ['移入回收站',()=>this.trashWorld(s),a&&cloud&&managed],['旧版本',()=>this.restoreWorld(s,false,true),a&&!!s?.previous],['更多…',()=>this.game.ui.open(new CloudWorldMoreScreen(this.game,this,s,'cloud')),a],['返回',()=>this.back(),!this.busy]
    ]:[
      ['恢复云档',()=>this.recoverTrash(s),a&&cloud&&managed&&!s?.purging],['永久删除',()=>this.purgeTrash(s),a&&cloud&&managed],['刷新',()=>this.refresh(),!this.busy],
      ['返回',()=>this.back(),!this.busy]
    ];
    for(let i=0;i<opts.length;i++){const row=i<3?0:1,j=i<3?i:i-3,n=row===0?3:opts.length-3,bw=Math.floor((w-3*(n-1))/n);const [label,fn,en]=opts[i];this.widgets.push(mcWidget(x+j*(bw+3),row?u.h-26:u.h-50,bw,label,fn,en))}
  }
  drawExtra(u){const c=u.ctx,cx=u.w/2,d=this.data;const top=this.top,bottom=this.bottom;const clampText=(s,n=u.w-10)=>fitText(s,n);let line1='本地世界 '+this.local.length,line2=this.checked&&!this.cloudReady?'云服务暂不可用':!CloudV2.account?'请登录查看云存档':'正在读取云端…';if(d){line1='云存档 '+(d.worldCount??d.worlds.length)+' / '+(d.maxWorlds??'—')+' 个（回收站 '+(d.trashCount??(d.trash||[]).length)+'） · '+mcSize(d.used)+' / '+mcSize(d.quota);line2='单档≤'+mcSize(d.maxWorldBytes)+' · 保留 '+(d.previousLimit??'1')+' 个旧版本，计入容量'}Font.center(c,clampText(line1),cx,46,'#FFFFFF');Font.center(c,clampText(line2),cx,56,'#FFFFFF');const selectedLocal=this.localSelected();Font.center(c,clampText('所选本地：'+(selectedLocal?selectedLocal.name+' · '+mcShort(selectedLocal.id):'无')),cx,65,'#DDDDDD');
    u.listBackground(top,bottom);const rows=this.rows(),selected=this.selected(),rowH=36,vis=Math.max(1,Math.floor((bottom-top-4)/rowH));this.scroll=clamp(this.scroll,0,Math.max(0,rows.length-vis));c.save();c.beginPath();c.rect(0,top,u.w,Math.max(0,bottom-top));c.clip();rows.slice(this.scroll,this.scroll+vis+1).forEach((w,i)=>{const yy=top+4+i*rowH,x=this.rowX+2;if(w.id===selected?.id){c.fillStyle='#FFFFFF';c.fillRect(x-2,yy-2,this.rowW,36);c.fillStyle='#000';c.fillRect(x-1,yy-1,this.rowW-2,34)}let icon=this.icons[w.id];if(w.icon&&!icon&&this.tab==='local'){icon=this.icons[w.id]=new Image();icon.src=w.icon}c.imageSmoothingEnabled=true;c.drawImage(icon?.complete&&icon.naturalWidth?icon:u.img.unknown_server,x,yy,32,32);c.imageSmoothingEnabled=false;Font.draw(c,clampText(w.name,this.rowW-39),x+35,yy+1,'#FFFFFF');const line=this.tab==='local'?'ID '+mcShort(w.id)+' · '+mcDate(w.lastPlayed):'云ID '+mcShort(w.id)+' · v'+w.rev+' · '+mcSize(w.bytes);Font.draw(c,clampText(line,this.rowW-39),x+35,yy+12,'#808080');const m=this.tab==='local'?this.localState(w):this.tab==='trash'?[w.purging?'待完成永久清理':'回收站 · '+mcDate(w.deletedAt),'#FFAA55']:[mcDate(w.updated)+(w.previous?' · 有旧版本':''),'#A0A0A0'];Font.draw(c,clampText(m[0],this.rowW-39),x+35,yy+22,m[1])});c.restore();if(!rows.length)Font.center(c,this.tab==='local'?'暂无本地世界':this.tab==='trash'?'回收站为空':CloudV2.account?'暂无云存档':'登录后查看云存档',cx,top+20,'#AAAAAA');if(rows.length>vis){const x=this.rowX+this.rowW+1,h=bottom-top,bh=clamp(Math.floor(h*h/(rows.length*rowH+4)),14,h-6),by=top+Math.floor((h-bh)*this.scroll/Math.max(1,rows.length-vis));u.nine('wscroller_bg',x,top,6,h,1);u.nine('wscroller',x,by,6,bh,1)}if(this.note)Font.center(c,clampText(this.note),cx,u.h-64,this.busy?'#FFFF80':'#A0A0A0')}
  mouseDown(u,x,y,b){if(!this.busy&&b===0&&y>=this.top&&y<this.bottom&&x>=this.rowX&&x<this.rowX+this.rowW){const i=Math.floor((y-this.top-2)/36)+this.scroll,w=this.rows()[i];if(w){const same=this.selected()?.id===w.id,now=performance.now();this.selectedId(w.id);this.layout();Sound.init();Sound.click();if(same&&now-(this.lastClick||0)<300&&this.tab==='local')this.openLocal(w);this.lastClick=now;return}}super.mouseDown(u,x,y,b)}
  wheel(u,dy){if(!this.busy){this.scroll+=Math.sign(dy);this.layout()}}
  back(){if(this.busy)return;this.game.ui.open(this.parent||new TitleScreen(this.game));this.onRefresh()}
  onEsc(){this.back()}
}
function openMCBackupDialog(g,selected=null,onRefresh=()=>{}){if(g?.state!=='title'||g?.p2pGuest||g?.net){g.ui.message('请先退出当前世界，再打开存档管理。','#FFFF55');return}g.ui.hideInput();g.ui.open(new CloudManagerScreen(g,g.ui.screen,selected,onRefresh))}
(() => {
  const title=TitleScreen.prototype.layout;
  TitleScreen.prototype.layout=function(){title.call(this);const u=this.game.ui;this.widgets.push({x:Math.max(4,u.w-103),y:u.safe?u.safe().t+6:6,w:97,h:20,label:'云存档 / 备份',onClick:()=>openMCBackupDialog(this.game)})};
  const world=WorldListScreen.prototype.layout;
  WorldListScreen.prototype.layout=function(){world.call(this);if(this.hostMode)return;const u=this.game.ui,cx=u.w/2;this.widgets.push({x:cx+103,y:22,w:53,h:20,label:'存档备份',onClick:()=>openMCBackupDialog(this.game,this.shown()[this.sel],()=>{DB.listWorlds().then(w=>{this.worlds=w;this.layout()}).catch(()=>{})})})};
  const edit=EditWorldScreen.prototype.layout;
  EditWorldScreen.prototype.layout=function(){edit.call(this);const b=this.widgets.find(x=>x.label==='进行备份');if(b){b.label='存档备份管理';b.enabled=true;b.tip=['打开原生存档管理界面'];b.onClick=()=>openMCBackupDialog(this.game,this.world)}};
})();
