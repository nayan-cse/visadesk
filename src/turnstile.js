import {createHmac,timingSafeEqual} from 'node:crypto';

const TTL=8*60*60;
const ACTION='visadesk_entry';
const CLOUDFLARE='https://challenges.cloudflare.com';
export function turnstileSettings(env){
 const site=env.TURNSTILE_SITE_KEY?.trim()||'', secret=env.TURNSTILE_SECRET_KEY?.trim()||'';
 const required=!!(site||secret||env.VERCEL==='1'||env.VERCEL_ENV||env.NODE_ENV==='production');
 return {site,secret,required,ready:!!(site&&secret&&/^[A-Za-z0-9_-]{43}$/.test(env.SESSION_ENCRYPTION_KEY||''))};
}
function mac(exp,session,env){return createHmac('sha256',env.SESSION_ENCRYPTION_KEY).update(JSON.stringify(['visadesk-turnstile-v1',exp,session,env.TURNSTILE_SECRET_KEY.trim(),env.TURNSTILE_SITE_KEY.trim()])).digest('hex');}
export function humanVerified(headers,session,env,now=Date.now()){
 const token=(headers.get('cookie')||'').match(/(?:^|;\s*)visadesk_human=(\d{1,12}\.[a-f0-9]{64})(?:;|$)/)?.[1];
 if(!token||!session)return false;
 const [expiry,signature]=token.split('.'), current=Math.floor(now/1000), exp=Number(expiry);
 if(exp<=current||exp>current+TTL)return false;
 return timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(mac(expiry,session,env),'hex'));
}
export function humanCookie(session,env,secure,now=Date.now()){
 const expiry=String(Math.floor(now/1000)+TTL);
 // No Max-Age: browser session cookie, with an absolute server-enforced expiry.
 return `visadesk_human=${expiry}.${mac(expiry,session,env)}; Path=/; HttpOnly; SameSite=Strict${secure?'; Secure':''}`;
}
export async function validateHuman(token,env,hostname){
 if(typeof token!=='string'||!token||token.length>2048)return false;
 const response=await fetch(`${CLOUDFLARE}/turnstile/v0/siteverify`,{
  method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({secret:env.TURNSTILE_SECRET_KEY.trim(),response:token}),signal:AbortSignal.timeout(10000),redirect:'error'
 });
 if(!response.ok)throw new Error('Turnstile service unavailable');
 const result=await response.json();
 if(Array.isArray(result['error-codes'])&&result['error-codes'].some(code=>['internal-error','invalid-input-secret','missing-input-secret'].includes(code)))throw new Error('Turnstile service unavailable');
 return result.success===true&&result.hostname===hostname&&result.action===ACTION;
}
const escapeAttr=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// Expose only the public site key and a server-validated session state in the tracker HTML.
export async function trackerWithHumanVerification(response,site,verified){
 const mode=verified?'verified':'required';
 const html=(await response.text()).replace('data-human-mode="off" data-sitekey=""',()=>`data-human-mode="${mode}" data-sitekey="${escapeAttr(site)}"`)
  .replace('id="checkBtn"',()=>verified?'id="checkBtn"':'id="checkBtn" disabled');
 const headers=new Headers(response.headers);
 const csp=headers.get('Content-Security-Policy')||'';
 headers.set('Content-Security-Policy',csp.replace(/(script-src [^;]+)/,`$1 ${CLOUDFLARE}`).replace(/(connect-src [^;]+)/,`$1 ${CLOUDFLARE}`)+`; frame-src ${CLOUDFLARE}`);
 headers.set('Referrer-Policy','strict-origin-when-cross-origin');
 headers.set('Cache-Control','no-store');
 headers.delete('Content-Length');
 return new Response(html,{status:response.status,headers});
}
