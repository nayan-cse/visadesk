import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

export const COOLDOWN=10;
export const GRANT_TTL=15*60;
const mac=(env,scope,value)=>createHmac('sha256',env.SESSION_ENCRYPTION_KEY).update(JSON.stringify(['visadesk-search-v2',scope,value])).digest('hex');
export const validDetails=b=>typeof b?.applicationId==='string'&&/^BGD[A-Z0-9]{7,25}$/.test(b.applicationId)&&typeof b?.passportNo==='string'&&/^[A-Z0-9]{5,20}$/.test(b.passportNo);
const pair=(b,env)=>mac(env,'pair',[b.applicationId,b.passportNo]);
export function issueGrant(session,b,env,now=Date.now()){
 const payload=Buffer.from(JSON.stringify({id:randomBytes(16).toString('hex'),exp:Math.floor(now/1000)+GRANT_TTL,pair:pair(b,env)})).toString('base64url');
 return payload+'.'+mac(env,'grant',[session,payload]);
}
export function readGrant(token,session,env,now=Date.now()){
 if(!session||typeof token!=='string'||!(/^[A-Za-z0-9_-]{1,512}\.[a-f0-9]{64}$/).test(token))return null;
 const [payload,sig]=token.split('.');
 if(!timingSafeEqual(Buffer.from(sig,'hex'),Buffer.from(mac(env,'grant',[session,payload]),'hex')))return null;
 try{const g=JSON.parse(Buffer.from(payload,'base64url'));const t=Math.floor(now/1000);return /^[a-f0-9]{32}$/.test(g.id)&&/^[a-f0-9]{64}$/.test(g.pair)&&Number.isInteger(g.exp)&&g.exp>t&&g.exp<=t+GRANT_TTL?g:null;}catch{return null;}
}
export const matchesGrant=(grant,b,env)=>validDetails(b)&&grant.pair===pair(b,env);
// Atomic on one warm instance by default; optional Redis makes locks shared across instances.
const local=new Map();
function clean(now){for(const [key,entry] of local)if(entry.exp<=now)local.delete(key);}
function redisConfig(env){const url=env.UPSTASH_REDIS_REST_URL?.trim(),token=env.UPSTASH_REDIS_REST_TOKEN?.trim();if(!url&&!token)return null;if(!url||!token||new URL(url).protocol!=='https:')throw new Error('Invalid shared security store');return {url,token};}
async function redis(env,command){const c=redisConfig(env);const r=await fetch(c.url,{method:'POST',headers:{Authorization:'Bearer '+c.token,'Content-Type':'application/json'},body:JSON.stringify(command),signal:AbortSignal.timeout(3000),redirect:'error'});if(!r.ok)throw new Error('Security store unavailable');const d=await r.json();if(d.error||!Object.hasOwn(d,'result'))throw new Error('Security store unavailable');return d.result;}
export async function acquire(env,scope,values,seconds){
 const key='vd:security:v2:'+mac(env,scope,values),value=randomBytes(16).toString('hex');
 if(redisConfig(env)){const result=await redis(env,['SET',key,value,'NX','EX',seconds]);if(result==='OK')return {key,value,shared:true};if(result===null)return null;throw new Error('Unexpected store response');}
 const now=Date.now();clean(now);if(local.has(key))return null;if(local.size>=20000)throw new Error('Security store capacity');local.set(key,{value,exp:now+seconds*1000});return {key,value,shared:false};
}
export async function release(env,lock){if(!lock)return;if(lock.shared){await redis(env,['EVAL',"if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",1,lock.key,lock.value]);}else if(local.get(lock.key)?.value===lock.value)local.delete(lock.key);}

export async function isMarked(env,scope,values){const key='vd:security:v2:'+mac(env,scope,values);if(redisConfig(env))return (await redis(env,['GET',key]))!==null;const entry=local.get(key);return !!entry&&entry.exp>Date.now();}
