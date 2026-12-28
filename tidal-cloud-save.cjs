const upstream = 'https://xenogeneic-mule-d1fugww8c59c50f4.api.tcloudbasegateway.com';
const saves = '/v1/rdb/rest/tidal_saves';
const cookieName = '__Host-tidalSession';
const sendTimes = new Map();

async function cloudRequest(path, method, token, body) {
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (path.startsWith(saves)) headers.Prefer = 'return=representation';
  const response = await fetch(upstream + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000), redirect: 'error'
  });
  const data = await response.json().catch(() => null);
  return { response, data };
}

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 410000) throw Error('存档过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function reply(res, status, data) {
  res.writeHead(status, {'Content-Type':'application/json;charset=utf-8'});
  res.end(JSON.stringify(data));
}

function setSession(res, credential, duration) {
  res.setHeader('Set-Cookie', cookieName + '=' + encodeURIComponent(credential) +
    '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + duration);
}

async function handleCloudSave(req, res) {
  const key = process.env.TIDAL_CLOUDBASE_PUBLISHABLE_KEY;
  if (!key) return reply(res, 503, {message:'此版本尚未配置云存档'});
  if (req.headers['sec-fetch-site'] !== 'same-origin') return reply(res, 403, {message:'请求来源无效'});
  const token = (req.headers.cookie || '').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='));
  const access = token ? decodeURIComponent(token.slice(cookieName.length+1)) : '';
  if (req.method === 'GET' && req.url === '/cloud-save/state') {
    if (!access) return reply(res, 200, {signedIn:false});
    const {response,data} = await cloudRequest(saves+'?select=revision,updated_at,payload&limit=1','GET',access);
    if (response.status===401) {
      setSession(res,'',0);
      return reply(res,200,{signedIn:false});
    }
    return response.ok && Array.isArray(data) ? reply(res,200,{signedIn:true,record:data[0]||null})
      : reply(res,502,{message:'无法读取云存档，请稍后重试'});
  }
  if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return reply(res,405,{message:'请求方式无效'});
  const body = await readBody(req);
  if (req.url === '/cloud-save/logout') {
    setSession(res,'',0);
    return reply(res,200,{});
  }
  if (req.url === '/cloud-save/send') {
    const email = typeof body.email==='string' ? body.email.trim().toLowerCase() : '';
    if (email.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply(res,400,{message:'请输入有效邮箱'});
    const now=Date.now();
    for(const [address,time] of sendTimes) if(now-time>=60000)sendTimes.delete(address);
    if(sendTimes.has(email)||sendTimes.size>=20)return reply(res,429,{message:'发送过于频繁，请稍后重试'});
    sendTimes.set(email,now);
    const {response,data}=await cloudRequest('/auth/v1/verification','POST',key,{email,target:'ANY'});
    return response.ok && data?.verification_id ? reply(res,200,{id:data.verification_id})
      : reply(res,400,{message:'验证码发送失败，请稍后重试'});
  }
  if (req.url === '/cloud-save/verify') {
    if(typeof body.id!=='string'||!body.id||body.id.length>8192||typeof body.email!=='string'||body.email.length>254)
      return reply(res,400,{message:'发码会话无效，请重新发码'});
    const code=typeof body.code==='string'?body.code.normalize('NFKC').replace(/\s+/g,''):'';
    if(!/^\d{6}$/.test(code))return reply(res,400,{message:'请输入邮件中的 6 位数字验证码'});
    const verification=await cloudRequest('/auth/v1/verification/verify','POST',key,{verification_id:body.id,verification_code:code});
    if(!verification.response.ok||!verification.data?.verification_token)return reply(res,400,{message:'验证码错误或已失效'});
    const fields={verification_token:verification.data.verification_token};
    let login=await cloudRequest('/auth/v1/signin','POST',key,fields);
    if(!login.response.ok && [400,401,404].includes(login.response.status)){
      login=await cloudRequest('/auth/v1/signup','POST',key,{...fields,email:body.email});
    }
    if(!login.response.ok||!login.data?.access_token)return reply(res,400,{message:'邮箱登录未完成，请重新获取验证码'});
    setSession(res,login.data.access_token,Math.min(7200,login.data.expires_in||3600));
    return reply(res,200,{});
  }
  if (req.url === '/cloud-save/write') {
    if(!access)return reply(res,401,{message:'请先验证邮箱'});
    const {revision,payload}=body;
    if(!Number.isSafeInteger(revision)||revision<0||revision>=2147483647||
      !payload||!Number.isSafeInteger(payload.bank)||payload.bank<0||
      !Array.isArray(payload.ship)||payload.ship.length>1600||!payload.ship.length||
      !payload.owned||typeof payload.owned!=='object'||Array.isArray(payload.owned))
      return reply(res,400,{message:'存档格式无效'});
    if(payload.parked!==undefined&&(!Array.isArray(payload.parked)||payload.parked.length!==10||
      !Number.isInteger(payload.activeSlot)||payload.activeSlot<0||payload.activeSlot>=10||payload.parked[payload.activeSlot]!==null||
      payload.parked.some(layout=>layout!==null&&(!Array.isArray(layout?.ship)||!layout.ship.length||layout.ship.length>1600||
        !Number.isInteger(layout.model)||layout.model< -1||layout.model>4))))
      return reply(res,400,{message:'飞船布局格式无效，最多保存 10 个'});
    if(Buffer.byteLength(JSON.stringify(payload))>380000)
      return reply(res,413,{message:'云存档过大，请减少布局部件'});
    const {response,data}=await cloudRequest(saves+(revision?'?revision=eq.'+revision:''),revision?'PATCH':'POST',access,
      {revision:revision+1,payload,updated_at:new Date().toISOString()});
    if(response.status===409||response.ok&&Array.isArray(data)&&!data.length)
      return reply(res,409,{message:'云端存档已更新，请重新比较两份进度'});
    if(response.status===401)return reply(res,401,{message:'登录已过期，请重新验证邮箱'});
    return response.ok&&data?.[0]?reply(res,200,{record:data[0]}):reply(res,502,{message:'云端保存失败，请稍后重试'});
  }
  return reply(res,404,{message:'此云存档操作不存在'});
}

module.exports = {handleCloudSave};
