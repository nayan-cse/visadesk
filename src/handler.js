import {randomBytes, createHash, timingSafeEqual} from 'node:crypto';
import worker from './worker.js';
import {turnstileSettings,validateHuman,trackerWithHumanVerification} from './turnstile.js';
import {COOLDOWN,GRANT_TTL,validDetails,issueGrant,readGrant,matchesGrant,acquire,release,isMarked} from './search-security.js';
const compare = (a,b) => timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest());
const error = (message,status,code='SERVER_SETUP') => new Response(JSON.stringify({error:message,code}),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});
const limited=(message,seconds=COOLDOWN)=>new Response(JSON.stringify({error:message,code:'RATE_LIMITED',retryAfter:seconds}),{status:429,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Retry-After':String(seconds)}});
export async function handle(request, env=process.env, path=new URL(request.url).pathname) {
 try {
  // All browser steps use one Vercel function. Legacy URLs remain compatible.
  if(path==='/api/track'){
   const action=new URL(request.url).searchParams.get('action');
   if(!['prepare','read-captcha','check-status','config','verify-human'].includes(action))return error('অনুরোধের তথ্য গ্রহণযোগ্য নয়।',400,'INVALID_INPUT');
   path='/api/'+action;
  }
  if (!!env.APP_USERNAME !== !!env.APP_PASSWORD) return error('সার্ভারের লগইন সেটআপ অসম্পূর্ণ।',503);
  if(env.APP_USERNAME) {
   const auth=request.headers.get('authorization')||'';
   const decoded=/^Basic /i.test(auth)?Buffer.from(auth.slice(6),'base64').toString('utf8'):'';
   if(!compare(decoded,env.APP_USERNAME+':'+env.APP_PASSWORD))return new Response('Login required',{status:401,headers:{'WWW-Authenticate':'Basic realm="VisaDesk", charset="UTF-8"','Cache-Control':'no-store'}});
  }
  if(path.startsWith('/api/')&&!/^[A-Za-z0-9_-]{43}$/.test(env.SESSION_ENCRYPTION_KEY||''))return error('SESSION_ENCRYPTION_KEY সেট করুন। লোকালি npm run setup চালান।',503);
  if(!['GET','POST','HEAD'].includes(request.method))return error('Method not allowed',405);
  const url=new URL(request.url);url.pathname=path;url.search='';
  const headers=new Headers(request.headers);
  if(path.startsWith('/api/')&&headers.get('origin')&&headers.get('origin')!==url.origin)return error('অনুরোধ গ্রহণযোগ্য নয়।',403,'REQUEST_REJECTED');
  const cookie=(headers.get('cookie')||'').match(/(?:^|;\s*)visadesk_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  const session=cookie||randomBytes(32).toString('hex');
  // Never trust client-supplied identity headers.
  headers.delete('oai-authenticated-user-id');headers.delete('x-visadesk-search-id');headers.set('x-visadesk-session',session);
  let body;
  if(request.method==='POST') {
   body=await request.text();
   if(Buffer.byteLength(body)>40000)return error('Request too large',413);
  }
  const settings=turnstileSettings(env);
  if(settings.required&&!settings.ready)return error('নিরাপত্তা যাচাইকরণের সার্ভার সেটআপ অসম্পূর্ণ।',503,'HUMAN_SETUP');
  if(path==='/api/verify-human'){
   if(request.method!=='POST')return error('Method not allowed',405);
   if(!settings.ready)return error('নিরাপত্তা যাচাইকরণ চালু নেই।',503,'HUMAN_SETUP');
   if(!cookie)return error('সেশন পাওয়া যায়নি। পেইজটি রিফ্রেশ করুন।',403,'HUMAN_REQUIRED');
   if(!/^application\/json(?:;|$)/i.test(headers.get('content-type')||''))return error('অনুরোধ গ্রহণযোগ্য নয়।',415,'INVALID_INPUT');
   let data;try{data=JSON.parse(body);}catch{return error('অনুরোধ গ্রহণযোগ্য নয়।',400,'INVALID_INPUT');}
   if(!validDetails(data)||typeof data.token!=='string'||!data.token||data.token.length>2048)return error('অনুরোধ গ্রহণযোগ্য নয়।',400,'INVALID_INPUT');
   try{
    // Reserve the token before Siteverify; duplicate concurrent submissions are rejected.
    if(!await acquire(env,'turnstile-token',[data.token],300))return error('নতুন নিরাপত্তা যাচাইকরণ প্রয়োজন।',403,'HUMAN_INVALID');
    if(!await validateHuman(data.token,env,url.hostname))return error('মানব যাচাইকরণ সফল হয়নি। আবার চেষ্টা করুন।',403,'HUMAN_INVALID');
    if(!await acquire(env,'search-cooldown',[session],COOLDOWN))return limited('নতুন অনুসন্ধানের আগে একটু অপেক্ষা করুন।');
    return Response.json({verified:true,grant:issueGrant(session,data,env),expiresIn:GRANT_TTL,cooldown:COOLDOWN},{headers:{'Cache-Control':'no-store'}});
   }catch{return error('যাচাইকরণ সেবায় সাময়িক সমস্যা। আবার চেষ্টা করুন।',503,'HUMAN_UNAVAILABLE');}
  }
  let lock=null,grantData=null,requestData=null;
  if(settings.required&&path.startsWith('/api/')){
   const grant=readGrant(headers.get('x-visadesk-search-grant'),cookie,env);
   if(!grant)return error('নতুন নিরাপত্তা যাচাইকরণ সম্পন্ন করুন।',403,'HUMAN_REQUIRED');
   headers.set('x-visadesk-search-id',grant.id);grantData=grant;
   if(['prepare','read-captcha','check-status'].includes(path.slice(5))){
    if(request.method!=='POST')return error('Method not allowed',405);
    let data;try{data=JSON.parse(body);}catch{return error('অনুরোধ গ্রহণযোগ্য নয়।',400,'INVALID_INPUT');}
    requestData=data;if(!['visa','ivac'].includes(data?.source))return error('সঠিক উৎস নির্বাচন করুন।',400,'INVALID_INPUT');
    if(path==='/api/check-status'&&!matchesGrant(grant,data,env))return error('তথ্য বদলেছে। নতুন যাচাইকরণ প্রয়োজন।',403,'HUMAN_REQUIRED');
    if(path!=='/api/prepare'&&(typeof data.token!=='string'||!data.token||data.token.length>30000))return error('সঠিক ক্যাপচা সেশন প্রয়োজন।',400,'INVALID_INPUT');
    try{
     if(await isMarked(env,'source-completed',[grant.id,data.source]))return error('এই উৎসের অনুসন্ধান সম্পন্ন হয়েছে। নতুন যাচাই করুন।',403,'HUMAN_REQUIRED');
     if(path==='/api/prepare'){
      lock=await acquire(env,'prepare-running',[grant.id,data.source],65);
      if(!lock)return limited('এই উৎসের ছবি ইতিমধ্যে প্রস্তুত হচ্ছে।',5);
      if(!await acquire(env,'prepare-spacing',[grant.id,data.source],3)){await release(env,lock);return limited('নতুন ছবির আগে একটু অপেক্ষা করুন।',3);}
     }else{
      if(path==='/api/check-status'){lock=await acquire(env,'check-running',[grant.id,data.source],65);if(!lock)return limited('এই উৎসের ফলাফল ইতিমধ্যে আনা হচ্ছে।',5);}
      // A given encrypted CAPTCHA token is usable once per action. Fresh images remain available.
      if(!await acquire(env,path,[grant.id,data.source,data.token],300)){if(lock)await release(env,lock);return limited('এই অনুরোধটি ইতিমধ্যে পাঠানো হয়েছে। নতুন ছবি নিয়ে চেষ্টা করুন।',5);}
     }
    }catch{if(lock)try{await release(env,lock);}catch{}return error('নিরাপত্তা সেবায় সাময়িক সমস্যা। আবার চেষ্টা করুন।',503,'HUMAN_UNAVAILABLE');}
   }
  }
  headers.delete('x-visadesk-search-grant');
  const forwarded=new Request(url,{method:request.method==='HEAD'?'GET':request.method,headers,body});
  // The home response establishes the browser cookie, as in the earlier flow.
  // Direct first prepare remains available only in unconfigured local development.
  let response;try{response=await worker.fetch(forwarded,env);if(grantData&&path==='/api/check-status'&&response.ok){const result=await response.clone().json();if(result?.result?.stage)await acquire(env,'source-completed',[grantData.id,requestData.source],Math.max(1,grantData.exp-Math.floor(Date.now()/1000)));}}finally{if(lock)try{await release(env,lock);}catch{}}
  if(path==='/'&&settings.ready&&response.ok)response=await trackerWithHumanVerification(response,settings.site,false);
  const out=new Headers(response.headers);out.set('X-Frame-Options','DENY');
  if(!cookie)out.append('Set-Cookie',`visadesk_session=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${url.protocol==='https:'?'; Secure':''}`);
  return new Response(request.method==='HEAD'?null:response.body,{status:response.status,headers:out});
 } catch {return error('সার্ভারে সমস্যা হয়েছে। সেটআপ যাচাই করে আবার চেষ্টা করুন।',500);}
}
