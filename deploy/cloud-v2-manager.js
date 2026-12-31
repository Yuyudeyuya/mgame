#!/usr/bin/env node
'use strict';
// Isolated MC cloud snapshots. Bind to loopback; place behind the game's existing HTTPS host.
// Never accepts player nickname as a credential, never handles WebRTC traffic, never decompresses uploads.
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { pipeline } = require('node:stream/promises');
const scrypt = promisify(crypto.scrypt);
const MiB = 1048576;
const cfg = {
  host: '127.0.0.1', port: Number(process.env.CLOUD_V2_PORT || 8791),
  root: path.resolve(process.env.CLOUD_V2_DIR || path.join(__dirname, 'cloud-v2-data')),
  origin: process.env.CLOUD_V2_ORIGIN || 'https://mc.kokowo.cn',
  invite: process.env.CLOUD_V2_INVITE || '',
  test: process.env.CLOUD_V2_TEST === '1',
  allowShortInvite: process.env.CLOUD_V2_ALLOW_SHORT_INVITE === '1',
  maxAccounts: 8, maxWorlds: 12, perWorld: 8*MiB, perAccount: 25*MiB, total: 200*MiB,
  sessionMs: 24*3600*1000
};
if (!cfg.test && (!cfg.invite || cfg.invite.length < (cfg.allowShortInvite?5:16))) throw new Error('CLOUD_V2_INVITE does not meet configured server-side minimum');
if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new Error('invalid port');
const PREFIX = '/api/cloud/v2';
const COOKIE = cfg.test ? 'mccloud-test' : '__Secure-mccloud';
const names = /^[A-Za-z0-9_]{3,16}$/;
const allowedName = name => names.test(name) && !['__proto__','constructor','prototype'].includes(name.toLowerCase());
const wid = /^[a-f0-9]{32}$/;
const hex = /^[a-f0-9]{64}$/;
let accounts = {}, busyAuth = false, busyFile = false, indexChain=Promise.resolve();
const sessions = new Map(), limits = new Map();
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const now = () => Date.now();
const accountPath = () => path.join(cfg.root, 'accounts.json');
const userDir = id => path.join(cfg.root, 'users', id);
const manifestPath = id => path.join(userDir(id), 'worlds.json');
class Err extends Error { constructor(status,message,extra={}) { super(message);this.status=status;this.extra=extra; } }
function check(ok,status,msg,extra) { if(!ok) throw new Err(status,msg,extra); }
async function atomicJson(file,data) {
  const temp = file+'.tmp-'+crypto.randomBytes(8).toString('hex');
  let h;
  try { h = await fsp.open(temp,'wx',0o600); await h.writeFile(JSON.stringify(data)); await h.sync(); await h.close();h=null; await fsp.rename(temp,file); }
  catch(e) { if(h) await h.close().catch(()=>{}); await fsp.unlink(temp).catch(()=>{}); throw e; }
}
async function readJson(file,fallback) {
  try { return JSON.parse(await fsp.readFile(file,'utf8')); } catch(e) { if(e.code==='ENOENT')return fallback;throw e; }
}
async function manifest(id) { return readJson(manifestPath(id),{}); }
function usage(m) { return Object.values(m).reduce((n,v)=>n+v.bytes+(v.previous?.bytes||0),0); }
async function totalUsage() { let n=0;for(const a of Object.values(accounts)) n+=usage(await manifest(a.id));return n; }
function rate(key,max,ms) {
  const t=now();if(limits.size>1500)for(const [k,v]of limits) if(v.until<t)limits.delete(k);
  if(limits.size>2500&&!limits.has(key))throw new Err(429,'请求太多，请稍后再试');
  let v=limits.get(key);if(!v||v.until<t){v={n:0,until:t+ms};limits.set(key,v)}
  check(++v.n<=max,429,'尝试次数太多，请稍后再试');
}
function eq(a,b) { const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&crypto.timingSafeEqual(x,y); }
async function passHash(password,salt) { return (await scrypt(password,Buffer.from(salt,'hex'),32,{N:16384,r:8,p:5,maxmem:32*MiB})).toString('hex'); }
function passwordOk(p) { return typeof p==='string'&&p.length>=8&&Buffer.byteLength(p)<=128; }
function authFor(req) {
  const m=String(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(COOKIE+'='));
  const tok=m?.slice(COOKIE.length+1)||'';
  if(!/^[a-f0-9]{64}$/.test(tok))return null;
  const key=hash(tok),s=sessions.get(key);
  if(!s||s.until<now()){sessions.delete(key);return null;}
  const a=accounts[s.name];if(!a||a.id!==s.id)return null;return {a,key};
}
function newSession(a,res) {
  for(const [k,s]of sessions)if(s.until<now())sessions.delete(k);
  if(sessions.size>=64) sessions.delete(sessions.keys().next().value);
  const tok=crypto.randomBytes(32).toString('hex');
  sessions.set(hash(tok),{name:a.key,id:a.id,until:now()+cfg.sessionMs});
  res.setHeader('Set-Cookie',COOKIE+'='+tok+'; Path='+PREFIX+'/; HttpOnly; SameSite=Strict; Max-Age='+Math.floor(cfg.sessionMs/1000)+(cfg.test?'':'; Secure'));
}
function clearCookie(res){res.setHeader('Set-Cookie',COOKIE+'=; Path='+PREFIX+'/; HttpOnly; SameSite=Strict; Max-Age=0'+(cfg.test?'':'; Secure'));}
function json(res,status,body){if(res.headersSent)return;res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body));}
async function smallJson(req) {
  const chunks=[];let n=0;for await(const b of req){n+=b.length;check(n<=4096,413,'请求过大');chunks.push(b)}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch(e){throw new Err(400,'无效的请求')}
}
function publicWorld(id,v){return {id,displayId:id.slice(0,8),name:v.name,rev:v.rev,bytes:v.bytes,sha256:v.sha256,updated:v.updated,previous:!!v.previous,previousRev:v.previous?.rev??null,previousBytes:v.previous?.bytes||0,deletedAt:v.deletedAt||null,purging:!!v.purging};}
function limitsInfo(){return {quota:cfg.perAccount,maxWorldBytes:cfg.perWorld,maxWorlds:cfg.maxWorlds,maxAccounts:cfg.maxAccounts,maxTotalBytes:cfg.total,previousLimit:1,managementVersion:1};}
function listPayload(m){const worlds=[],trash=[];for(const [id,v]of Object.entries(m))(v.deletedAt?trash:worlds).push(publicWorld(id,v));worlds.sort((a,b)=>b.updated-a.updated);trash.sort((a,b)=>b.deletedAt-a.deletedAt);return {worlds,trash,worldCount:worlds.length+trash.length,activeCount:worlds.length,trashCount:trash.length,used:usage(m),...limitsInfo()};}
function refreshBrowseIndex(){
  indexChain=indexChain.catch(()=>{}).then(async()=>{
    const dir=path.join(cfg.root,'players-index');await fsp.mkdir(dir,{recursive:true,mode:0o700});
    const index=[];
    for(const a of Object.values(accounts)){
      if(!allowedName(a.name)||!(/^[a-f0-9-]{36}$/.test(a.id)))continue;
      const m=await manifest(a.id),worlds=Object.entries(m).map(([id,v])=>({id,displayId:id.slice(0,8),name:v.name,version:v.rev,bytes:v.bytes,updated:v.updated,deletedAt:v.deletedAt||null,currentFile:v.file,previousFile:v.previous?.file||null,previousBytes:v.previous?.bytes||0}));
      const p={playerId:a.name,accountUuid:a.id,directory:'users/'+a.id,worlds,quota:cfg.perAccount,used:usage(m),note:'只读目录索引，实际数据仍使用稳定UUID；请在游戏存档中心管理，不要直接改名或删除。'};
      await atomicJson(path.join(dir,a.name+'.json'),p);index.push({playerId:a.name,indexFile:a.name+'.json',directory:p.directory,worldCount:worlds.length});
    }
    await atomicJson(path.join(dir,'INDEX.json'),{players:index,note:'管理员可读索引，不含密码/会话/邀请码。'});
  }).catch(()=>{console.warn('Cloud browse index refresh pending');});
  return indexChain;
}
async function mutateWorld(req,res,a,id,action){
  check(!busyFile,503,'云存档服务正在忙，请稍后再试');busyFile=true;
  try{
    const input=await smallJson(req);check(input.confirmId===id,400,'请明确确认所选云存档ID');
    check(Number.isSafeInteger(input.base)&&input.base>=1,400,'版本号无效');
    const m=await manifest(a.id),w=m[id];check(w,404,'未找到该云存档');
    check(w.rev===input.base,409,'另一台设备已更新，操作没有执行',{world:publicWorld(id,w)});
    if(action==='trash'){
      check(!w.deletedAt&&!w.purging,409,'该存档已在回收站',{world:publicWorld(id,w)});
      const v={...w,rev:w.rev+1,deletedAt:now()};const next={...m,[id]:v};await atomicJson(manifestPath(a.id),next);await refreshBrowseIndex();return json(res,200,{world:publicWorld(id,v),used:usage(next),freedBytes:0});
    }
    if(action==='restore-trash'){
      check(w.deletedAt&&!w.purging,409,'该存档不可从回收站恢复',{world:publicWorld(id,w)});
      const v={...w,rev:w.rev+1};delete v.deletedAt;const next={...m,[id]:v};await atomicJson(manifestPath(a.id),next);await refreshBrowseIndex();return json(res,200,{world:publicWorld(id,v),used:usage(next),freedBytes:0});
    }
    check(action==='purge'&&w.deletedAt,409,'请先把指定存档移入回收站');
    const filenames=[w.file,w.previous?.file].filter(Boolean);
    check(filenames.every(f=>typeof f==='string'&&f.startsWith(id+'.')&&/^[a-f0-9]{32}\.[0-9]+\.bin$/.test(f)),500,'存档文件索引异常，未清理');
    // Commit the purging state before removing bytes. Interrupted cleanup is retryable;
    // it still counts against quota and cannot ever be restored half-deleted.
    if(!w.purging)await atomicJson(manifestPath(a.id),{...m,[id]:{...w,purging:true}});
    for(const f of new Set(filenames))try{await fsp.unlink(path.join(userDir(a.id),f))}catch(e){if(e.code!=='ENOENT'){await refreshBrowseIndex();throw new Err(503,'永久清理未完成，请在回收站重试')}}
    const next={...m};delete next[id];await atomicJson(manifestPath(a.id),next);await refreshBrowseIndex();
    return json(res,200,{ok:true,id,used:usage(next),freedBytes:w.bytes+(w.previous?.bytes||0)});
  }finally{busyFile=false}
}
function safeName(raw){try{const s=decodeURIComponent(String(raw||''));check(s.length>0&&s.length<=80&&!/[\u0000-\u001f\u007f]/.test(s),400,'存档名无效');return s;}catch(e){if(e instanceof Err)throw e;throw new Err(400,'存档名无效')}}
function ipKey(req){const str=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'');return str.split(',').pop().trim().slice(0,64)}
async function putWorld(req,res,a,id){
  check(!busyFile,503,'云存档服务正在忙，请稍后再试');busyFile=true;
  let temp=null,final=null,handle=null,committed=false;
  try{
    const m=await manifest(a.id),old=m[id];const base=Number(req.headers['x-mc-base']);
    check(Number.isSafeInteger(base)&&base>=0,400,'版本号无效');
    check((old?.rev||0)===base,409,'另一台设备已经更新或已删除，未覆盖云端存档',{world:old?publicWorld(id,old):null});
    check(!old?.deletedAt&&!old?.purging,409,'该云存档在回收站，不能上传或自动复活',{world:old?publicWorld(id,old):null});
    check(old||Object.keys(m).length<cfg.maxWorlds,413,'云存档数量已达到上限');
    const name=safeName(req.headers['x-mc-name']),sha=String(req.headers['x-mc-sha256']||'');
    check(hex.test(sha),400,'校验值无效');const advertised=Number(req.headers['content-length']);
    if(Number.isFinite(advertised)&&advertised>cfg.perWorld)throw new Err(413,'单个云存档最多8 MiB，请先导出本地备份');
    const previous=old?{file:old.file,rev:old.rev,bytes:old.bytes,sha256:old.sha256,updated:old.updated}:null;
    const keptAccount=usage(m)-(old?.previous?.bytes||0),keptTotal=(await totalUsage())-(old?.previous?.bytes||0);
    const allowed=Math.min(cfg.perWorld,cfg.perAccount-keptAccount,cfg.total-keptTotal);
    check(allowed>0,413,'云存档空间不足');
    if(Number.isFinite(advertised)&&advertised>allowed)throw new Err(413,'云存档空间不足，旧版本已保留');
    if(fsp.statfs){const d=await fsp.statfs(cfg.root);check(d.bavail*d.bsize>allowed+64*MiB,507,'服务器可用磁盘不足，请导出本地备份')}
    const dir=userDir(a.id);await fsp.mkdir(dir,{recursive:true,mode:0o700});
    temp=path.join(dir,'.upload-'+crypto.randomBytes(12).toString('hex'));handle=await fsp.open(temp,'wx',0o600);
    let n=0;const h=crypto.createHash('sha256');
    for await(const b of req){n+=b.length;check(n<=allowed,413,'超过存档大小/容量限制，旧档未动');h.update(b);await handle.writeFile(b)}
    check(n>0,400,'空存档');check(h.digest('hex')===sha,400,'存档校验失败，旧档未动');
    await handle.sync();await handle.close();handle=null;
    if(old&&old.sha256===sha){await fsp.unlink(temp);temp=null;return json(res,200,{world:publicWorld(id,old),used:usage(m),quota:cfg.perAccount})}
    const rev=base+1,file=id+'.'+rev+'.bin';final=path.join(dir,file);
    await fsp.rename(temp,final);temp=null;
    const entry={name,rev,file,bytes:n,sha256:sha,updated:now(),previous};
    const next={...m,[id]:entry};
    await atomicJson(manifestPath(a.id),next);committed=true;
    if(old?.previous?.file&&old.previous.file!==file)await fsp.unlink(path.join(dir,old.previous.file)).catch(()=>{});
    await refreshBrowseIndex();
    json(res,200,{world:publicWorld(id,entry),used:usage(next),quota:cfg.perAccount});
  }finally{
    if(handle)await handle.close().catch(()=>{});
    if(temp)await fsp.unlink(temp).catch(()=>{});
    if(final&&!committed)await fsp.unlink(final).catch(()=>{});
    busyFile=false;
  }
}
async function getWorld(req,res,a,id,url){
  check(!busyFile,503,'云存档服务正在忙，请稍后再试');busyFile=true;
  try{
    const m=await manifest(a.id),w=m[id];check(w&&!w.deletedAt&&!w.purging,404,'未找到可打开的云存档');
    const v=url.searchParams.get('previous')==='1'?w.previous:w;check(v,404,'未找到该版本');
    const f=path.join(userDir(a.id),v.file),st=await fsp.stat(f);check(st.size===v.bytes,500,'存档大小异常');
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':v.bytes,'X-MC-Revision':v.rev,'X-MC-Sha256':v.sha256});
    await pipeline(fs.createReadStream(f),res);
  }finally{busyFile=false}
}
async function handle(req,res){
  const origin=String(req.headers.origin||'');res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  if(origin===cfg.origin){res.setHeader('Access-Control-Allow-Origin',cfg.origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Credentials','true');res.setHeader('Access-Control-Expose-Headers','X-MC-Revision, X-MC-Sha256');}
  const u=new URL(req.url,'http://127.0.0.1');check(u.pathname.startsWith(PREFIX+'/'),404,'不存在');
  if(req.method==='OPTIONS'){check(origin===cfg.origin,403,'来源不允许');res.writeHead(204,{'Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS','Access-Control-Allow-Headers':'Content-Type, X-MC-Base, X-MC-Name, X-MC-Sha256','Access-Control-Max-Age':'600'});return res.end()}
  if(u.pathname===PREFIX+'/health'&&req.method==='GET')return json(res,200,{ok:true,...limitsInfo()});
  check(origin===cfg.origin,403,'来源不允许');
  req.setTimeout(20000,()=>req.destroy());
  rate('global-http',100,60000);
  if(req.method==='POST'&&[PREFIX+'/auth/login',PREFIX+'/auth/register'].includes(u.pathname)){
    rate('auth-ip:'+ipKey(req),12,10*60000);rate('auth-global',24,60000);check(!busyAuth,503,'正在登录，请稍后');
    busyAuth=true;
    try{
      const input=await smallJson(req);const name=String(input.name||''),key=name.toLowerCase();check(allowedName(name)&&passwordOk(input.password),400,'名称3–16位英文数字或下划线，密码至少8字符');
      rate('auth-name:'+key,8,10*60000);
      if(u.pathname.endsWith('/register')){
        check(eq(hash(String(input.invite||'')),hash(cfg.invite))&&!!cfg.invite,403,'邀请码不正确');
        check(!Object.prototype.hasOwnProperty.call(accounts,key),409,'名称已存在，请登录或换一个名字');
        check(Object.keys(accounts).length<cfg.maxAccounts,403,'服务器账号名额已满');
        const salt=crypto.randomBytes(16).toString('hex'),a={id:crypto.randomUUID(),name,key,salt,pass:await passHash(input.password,salt)};
        const next={...accounts,[key]:a};await fsp.mkdir(userDir(a.id),{recursive:true,mode:0o700});await atomicJson(accountPath(),next);accounts=next;await refreshBrowseIndex();newSession(a,res);return json(res,201,{name:a.name,...limitsInfo()});
      }
      const a=Object.prototype.hasOwnProperty.call(accounts,key)?accounts[key]:null;
      const computed=await passHash(input.password,a?.salt||'00000000000000000000000000000000');
      check(a&&eq(computed,a.pass),401,'名称或密码不正确');newSession(a,res);return json(res,200,{name:a.name,...limitsInfo()});
    }finally{busyAuth=false}
  }
  const auth=authFor(req);check(auth,401,'请登录云存档账号');const a=auth.a;
  rate('account:'+a.id,35,60000);
  if(req.method==='GET'&&u.pathname===PREFIX+'/auth/session')return json(res,200,{name:a.name,...limitsInfo()});
  if(req.method==='POST'&&u.pathname===PREFIX+'/auth/logout'){sessions.delete(auth.key);clearCookie(res);return json(res,200,{ok:true})}
  if(req.method==='GET'&&u.pathname===PREFIX+'/worlds'){const m=await manifest(a.id);return json(res,200,listPayload(m))}
  const actionMatch=u.pathname.match(/^\/api\/cloud\/v2\/worlds\/([a-f0-9]{32})\/(trash|restore-trash|purge)$/);
  if(req.method==='POST'&&actionMatch){rate('mutate:'+a.id,12,60000);return mutateWorld(req,res,a,actionMatch[1],actionMatch[2]);}
  const id=u.pathname.slice((PREFIX+'/worlds/').length);
  if(u.pathname.startsWith(PREFIX+'/worlds/')&&wid.test(id)){
    if(req.method==='PUT'){rate('uploads:'+a.id,6,10*60000);return putWorld(req,res,a,id)}
    if(req.method==='GET')return getWorld(req,res,a,id,u);
  }
  throw new Err(404,'不存在');
}
(async()=>{
  await fsp.mkdir(path.join(cfg.root,'users'),{recursive:true,mode:0o700});
  accounts=await readJson(accountPath(),{});await refreshBrowseIndex();
  const server=http.createServer((req,res)=>{handle(req,res).catch(e=>{if(!res.headersSent)json(res,e.status||500,{error:e.status?e.message:'云存档服务暂时不可用',...(e.extra||{})});else res.destroy()})});
  server.maxConnections=16;server.requestTimeout=120000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  server.listen(cfg.port,cfg.host,()=>console.log('MC cloud v2 loopback ready on '+cfg.port));
})().catch(e=>{console.error('MC cloud startup failed:',e.message);process.exitCode=1});
