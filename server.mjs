// 独立的"验证码提醒器"——不改动看板任何业务代码。
// 打开 http://127.0.0.1:8894/ 有一个开关页面。
// 开启后，每 N 秒检查指定店铺页面是否卡在人机验证；发现就发钉钉文本提醒。
// 关闭/删除本目录即可完全移除，对看板零影响。
import http from 'node:http';
import {execFile, exec as childExec} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve,join} from 'node:path';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {createHash, createHmac} from 'node:crypto';

const exec = promisify(execFile);
const execShell = promisify(childExec);
import {existsSync as fsExists} from 'node:fs';
const root = resolve(import.meta.dirname, '../..');
const here = import.meta.dirname;
// 独立包模式：包内有 bin/ 目录时，配置和运行时都在包内（完全自包含，可拷到任何电脑）
const standalone = fsExists(join(here, 'bin', 'ziniao-cli.exe'));
// 配置存到不入库的位置：独立包存包内 config/，项目内存 .local/（均 gitignore）
const cfgPath = standalone ? join(here, 'config', 'config.json') : join(root, '.local/captcha-alert/config.json');
const notifyCfgPath = join(root, '.local/health-notifications/config.json');
const dwsBin = join(root, '.runtime/dws/cli-connector-packages/node_modules/dingtalk-workspace-cli/bin/dws.js');
const dwsCfg = join(root, '.dws-recharge/.dws');
// ziniao-cli：优先包内自带 exe → 项目 runtime → WorkBuddy 安装 → PATH
const ZINIAO_CANDIDATES = [
  join(here, 'bin', 'ziniao-cli.exe'),
  join(root, 'runtime', 'ziniao-cli.exe'),
  'C:/Users/rumian/.workbuddy/binaries/node/versions/22.22.2/ziniao-cli.cmd',
];
const ZINIAO = ZINIAO_CANDIDATES.find(p => fsExists(p)) || 'ziniao-cli';
const PORT = 8894;

const defaults = {
  enabled: false,
  intervalSec: 20,
  cooldownSec: 180,
  storeIds: [],            // 要监控的店铺 ID，留空=监控所有已登录店铺
  minStuckSec: 45,         // 页面停留验证页超过这个秒数才提醒，避免误报
  sendMode: 'dm',          // robot=发钉钉群机器人(需先填webhook,有强提示可@人) / dm=发个人私聊
  atAll: true,             // 机器人模式下是否 @所有人
  webhookUrl: '',          // 钉钉群机器人 webhook（网页可填，优先于 .dev.vars）
  webhookSecret: '',       // 加签 Secret（可选）
};
function readJson(p, fb){ try { return JSON.parse(readFileSync(p,'utf8')); } catch { return fb; } }
function saveJson(p,v){ mkdirSync(resolve(p,'..'),{recursive:true}); const t=p+'.tmp'; writeFileSync(t,JSON.stringify(v,null,2),'utf8'); renameSync(t,p); }
import {renameSync} from 'node:fs';
function cfg(){ return {...defaults, ...readJson(cfgPath,{})}; }
function notifyCfg(){ return readJson(notifyCfgPath, {enabled:false,profile:'',recipients:[]}); }

const state = { lastSeen: {}, lastAlert: {}, log: [], running:false, activeCount:0, lastScan:'', monitorSource:'none' };

function logLine(msg){
  const t = new Date().toLocaleTimeString('zh-CN',{hour12:false});
  state.log.unshift(`[${t}] ${msg}`);
  if(state.log.length>60) state.log.length=60;
}

// 读店铺页面，判断是否有验证码/滑块，返回 {captcha,url,title}
async function inspectStore(storeId){
  // 用数组拼正则，避免源码里反斜杠在模板字符串/base64 传递中被二次转义导致 INVALID_ARGS
  const js = [
    '(function(){',
    'var url=location.href;',
    'var onCoupon=url.indexOf("promotion")>-1||url.indexOf("voucher")>-1;',
    'var t=document.body.innerText||"";',
    'var words=["verify to continue","drag the puzzle","not a robot","verify you are human","安全验证","滑动验证","拖动滑块"];',
    'var cap=false;for(var i=0;i<words.length;i++){if(t.toLowerCase().indexOf(words[i].toLowerCase())>-1){cap=true;break;}}',
    'return JSON.stringify({captcha:cap,onCoupon:onCoupon,url:url.slice(0,140)});',
    '})()'
  ].join('');
  try {
    const b64 = Buffer.from(js,'utf8').toString('base64');
    const {stdout} = await execShell(`"${ZINIAO}" page exec --store-id "${storeId}" --base64 "${b64}" --timeout 12000`, {
      cwd: root, windowsHide:true, timeout:25000, maxBuffer:1e6,
      env: {...process.env, PYTHONIOENCODING:'utf-8'}
    });
    // 稳健解析：先 parse 整个 CLI 响应 → 取 data.data.result（转义的 JSON 字符串）→ 再 parse
    let outer=null;
    try{ outer=JSON.parse(String(stdout||'').trim()); }catch{}
    if(!outer){ const m=String(stdout||'').match(/\{[\s\S]*\}/); if(m) try{ outer=JSON.parse(m[0]); }catch{} }
    let result = outer?.data?.data?.result ?? outer?.data?.result ?? outer?.result;
    if(typeof result==='string'){
      try{ const parsed=JSON.parse(result); if(parsed && 'captcha' in parsed) return parsed; }catch{}
    }
    if(result && typeof result==='object' && 'captcha' in result) return result;
    // 兜底：正则找内嵌 JSON
    const m = String(stdout||'').match(/\{\\?"captcha\\?"[^{}]*\}/);
    if(m){ try{ return JSON.parse(m[0].replace(/\\"/g,'"')); }catch{} }
    return {captcha:false, parseFail:true, raw:String(stdout||'').slice(0,120)};
  } catch(e){
    return {captcha:false, error:String(e.message||e).slice(0,80)};
  }
}

// 从 ziniao-cli 取已登录店铺列表（store list）
async function listStores(){
  try {
    const {stdout} = await execShell(`"${ZINIAO}" store list`, {cwd:root, windowsHide:true, timeout:25000, maxBuffer:1e6});
    let data = null;
    try { data = JSON.parse(String(stdout||'').trim()); } catch {}
    if(!data){ const m = String(stdout||'').match(/\{[\s\S]*\}/); if(m) try{ data = JSON.parse(m[0]); }catch{} }
    if(data){
      const arr = data.data?.items || data.data?.stores || data.stores || (Array.isArray(data.data)?data.data:[]);
      if(Array.isArray(arr)){
        const out = arr.map(s=>({id:String(s.id||s.storeId||s.environmentId||''), name:s.name||s.storeName||s.alias||''})).filter(x=>x.id);
        if(out.length) return out;
      }
    }
  } catch{}
  return [];
}

// 只取"正在改价"的店铺：读改价流程写的短命标记文件。
// 没有标记 = 当前没有改价任务 = 一家都不监控（绝不主动打开任何店铺）。
// 用户在网页手动填的 storeIds 作为兜底（高级用法）。
const activeMarkerPath = join(root, '.local/captcha-alert/reprice-active.json');
async function getActiveStores(){
  const manualRaw = (cfg().storeIds||[]).map(x=>String(x).trim()).filter(Boolean);
  if(manualRaw.length){
    // 每一项既可以是数字 ID，也可以是店铺编号/名称（如 BS0987、YS0588）。
    // 非纯数字的，用 store list（只读，不打开店铺）解析成真实数字 ID。
    let catalog = null;
    const needLookup = manualRaw.some(x=>!/^\d+$/.test(x));
    if(needLookup){ try{ catalog = await listStores(); }catch{} }
    const manual = manualRaw.map(x=>{
      if(/^\d+$/.test(x)) return {id:x, name:x};
      if(catalog){
        const up=x.toUpperCase();
        const hit=catalog.find(s=>{
          const n=String(s.name||'').toUpperCase();
          return n===up || n.indexOf(up)===0 || String(s.id)===x;
        });
        if(hit) return {id:hit.id, name:hit.name||x};
        return {id:x, name:x, unresolved:true};
      }
      return {id:x, name:x, unresolved:!catalog};
    });
    return {stores:manual, source:'manual'};
  }
  try{
    const m = JSON.parse(readFileSync(activeMarkerPath,'utf8'));
    const ids = Array.isArray(m.storeIds)?m.storeIds.map(String):[];
    // 标记超过 30 分钟视为残留，忽略（防止改价异常退出后一直盯着）
    if(ids.length && (!m.ts || Date.now()/1000 - m.ts < 1800)){
      return {stores: ids.map(id=>({id, name:id})), source:'reprice'};
    }
  }catch{}
  return {stores:[], source:'none'};
}

async function dws(args){
  const nc = notifyCfg();
  const {stdout} = await exec(process.execPath, [dwsBin,'--profile',nc.profile,...args], {
    cwd: root, windowsHide:true, timeout:45000, maxBuffer:2e6,
    env:{...process.env, DWS_CONFIG_DIR:dwsCfg}
  });
  return JSON.parse(stdout);
}
function values(obj,key){ if(!obj||typeof obj!=='object')return []; return Object.entries(obj).flatMap(([k,v])=>k===key?[v]:values(v,key)); }

// 读取机器人 webhook：优先用网页上填的（存本工具 config），没有才回退 .dev.vars
function robotConfig(){
  const c = cfg();
  let url = (c.webhookUrl||'').trim(), secret = (c.webhookSecret||'').trim();
  if(!url || !/^https?:\/\//.test(url)){
    try{
      const vars = readFileSync(join(root,'.dev.vars'),'utf8');
      const get = k => { const m=vars.match(new RegExp('^'+k+'[ \\t]*=[ \\t]*(.*)$','m')); return m?m[1].trim().replace(/^["\']|["\']$/g,''):''; };
      if(!url) url = get('DINGTALK_RECHARGE_WEBHOOK_URL');
      if(!secret) secret = get('DINGTALK_RECHARGE_WEBHOOK_SECRET');
    }catch{}
  }
  return { url, secret };
}
function signedUrl(url, secret){
  if(!secret) return url;
  const ts = String(Date.now());
  const sign = createHmac('sha256', secret).update(ts+'\n'+secret).digest('base64');
  return `${url}${url.includes('?')?'&':'?'}timestamp=${ts}&sign=${encodeURIComponent(sign)}`;
}
async function sendRobot(text){
  const rc = robotConfig();
  if(!rc.url || rc.url==='<hidden>' || !/^https?:\/\//.test(rc.url)) return {ok:false, reason:'钉钉机器人 webhook 未填写（请在上方「Webhook 地址」框里填）'};
  const c = cfg();
  const title = '验证码提醒';
  const md = `### 🔔 ${title}\n\n${text.replace(/\n/g,'\n\n')}${c.atAll?'\n\n@所有人':''}`;
  try{
    const res = await fetch(signedUrl(rc.url, rc.secret), {
      method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({msgtype:'markdown', markdown:{title, text:md}})
    });
    const data = await res.json().catch(()=>null);
    if(res.ok && data && data.errcode===0) return {ok:true, sent:1, via:'robot'};
    return {ok:false, sent:0, err:`机器人返回 ${res.status}: ${JSON.stringify(data)}`};
  }catch(e){ return {ok:false, sent:0, err:String(e.message||e).slice(0,120)}; }
}

async function sendDing(text){
  const c = cfg();
  if(c.sendMode==='robot') return sendRobot(text);
  const nc = notifyCfg();
  if(!nc.enabled || !nc.profile || !(nc.recipients||[]).length) return {ok:false, reason:'钉钉通知未配置或已关闭，请先在「钉钉通知设置」里启用'};
  let sent=0, err='';
  for(const r of nc.recipients){
    try{
      const key = createHash('sha256').update(`captcha-alert:${r.id}:${Date.now()}`).digest('hex');
      const res = await dws(['chat','message','send','--open-dingtalk-id',r.id,'--title','验证码提醒','--content',text,'--idempotency-key',key]);
      if(values(res,'openMessageId')[0] || values(res,'openTaskId')[0] || values(res,'taskId')[0]) sent++;
      else err = '未返回任务ID';
    }catch(e){ err = String(e.message||e).slice(0,100); }
  }
  return {ok:sent>0, sent, err, via:'dm'};
}

async function tick(){
  const c = cfg();
  if(!c.enabled){ return; }
  state.running = true;
  try{
    const {stores, source} = await getActiveStores();
    // 没有改价任务就什么都不做——不列店铺、不碰浏览器、不打开任何店铺。
    if(!stores.length){ state.activeCount=0; state.lastScan=new Date().toLocaleTimeString('zh-CN',{hour12:false}); return; }
    state.monitorSource = source;
    let activeCount = 0, skipped = 0;
    for(const s of stores){
      const r = await inspectStore(s.id);
      const now = Date.now();
      // 只关注"正在改优惠券"的店铺：页面停在 优惠券/建券/promotion 页才算。
      // 其他店铺（首页、商品页等）直接跳过，不计时、不提醒。
      if(!r.onCoupon){
        state.lastSeen[s.id]=0;  // 离开改价页，重置计时
        skipped++;
        continue;
      }
      activeCount++;
      if(r.captcha){
        if(!state.lastSeen[s.id]) state.lastSeen[s.id]=now;
        const stuckSec = (now-state.lastSeen[s.id])/1000;
        const cooled = !state.lastAlert[s.id] || (now-state.lastAlert[s.id])/1000 >= c.cooldownSec;
        if(stuckSec >= c.minStuckSec && cooled){
          state.lastAlert[s.id]=now;
          const name = s.name||s.id;
          logLine(`${name} 改价时卡在验证页 ${Math.round(stuckSec)}s，发送钉钉提醒`);
          const res = await sendDing(`【验证码提醒】店铺 ${name} 正在改优惠券时卡在人机验证页面（已 ${Math.round(stuckSec)} 秒）。\n请到紫鸟店铺窗口手动拖一下滑块，程序会自动继续。\n时间：${new Date().toLocaleString('zh-CN')}`);
          logLine(res.ok?`钉钉提醒已发送给 ${res.sent} 人`:(`钉钉提醒失败：${res.reason||res.err}`));
        }
      } else {
        state.lastSeen[s.id]=0;  // 验证消失，重置计时
      }
    }
    state.activeCount = activeCount;
    state.lastScan = new Date().toLocaleTimeString('zh-CN',{hour12:false});
  }catch(e){ logLine('检测异常：'+String(e.message||e).slice(0,100)); }
  finally{ state.running=false; }
}

setInterval(()=>{ try{ tick(); }catch{} }, Math.max(5, cfg().intervalSec)*1000);

const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>验证码提醒器</title>
<style>
*{box-sizing:border-box}body{font-family:"Microsoft YaHei",sans-serif;margin:0;background:#f5f7fa;color:#1a1a1a}
.wrap{max-width:720px;margin:32px auto;padding:0 20px}
h1{font-size:20px;color:#1a3a5c;margin:0 0 4px}.sub{color:#666;font-size:13px;margin-bottom:20px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;margin-bottom:16px}
.row{display:flex;align-items:center;gap:12px;margin:12px 0;flex-wrap:wrap}
label{font-size:14px}input[type=number]{width:90px;padding:6px 8px;border:1px solid #cbd5e0;border-radius:6px}
input[type=text]{flex:1;min-width:220px;padding:6px 8px;border:1px solid #cbd5e0;border-radius:6px}
button{padding:8px 16px;border:0;border-radius:8px;cursor:pointer;font-size:14px}
.primary{background:#2b6cb0;color:#fff}.ghost{background:#edf2f7;color:#2d3748}.save{background:#0f6e56;color:#fff}
.sw{position:relative;width:52px;height:28px;background:#cbd5e0;border-radius:14px;cursor:pointer;transition:.2s}
.sw.on{background:#1d9e75}.sw::after{content:"";position:absolute;top:3px;left:3px;width:22px;height:22px;background:#fff;border-radius:50%;transition:.2s}
.sw.on::after{left:27px}
.state{font-size:13px;color:#0f6e56;font-weight:bold}.off{color:#999}
.log{background:#1a202c;color:#c7f9e5;font-family:monospace;font-size:12px;padding:12px;border-radius:8px;max-height:240px;overflow:auto;line-height:1.7}
.note{background:#fffbea;border-left:3px solid #d69e2e;padding:10px 12px;font-size:13px;color:#744210;border-radius:6px}
</style></head><body><div class="wrap">
<h1>验证码提醒器</h1>
<div class="sub">独立小工具 · 不改动看板 · <b>只盯正在改优惠券的店铺</b> · 卡在人机验证时发钉钉提醒（不自动绕过，需本人拖动）</div>
<div class="card">
  <div class="row"><div id="sw" class="sw" onclick="toggle()"></div><b id="swtext">已关闭</b><span id="ding" class="state"></span></div>
  <div class="row"><span id="active" class="state"></span><span id="lastscan" style="font-size:12px;color:#888"></span></div>
  <div class="row"><label>发送方式</label>
    <label><input type="radio" name="mode" value="robot" onchange="save();load()"/> 🤖 群机器人（有提示、可@人）</label>
    <label><input type="radio" name="mode" value="dm" checked onchange="save();load()"/> 私聊通知</label>
  </div>
  <div class="row" id="atallrow"><label><input type="checkbox" id="atall" checked onchange="save()"/> 机器人模式 @所有人</label></div>
  <div id="robotfields" style="background:#f7fafc;padding:8px 10px;border-radius:8px;margin:6px 0">
    <div class="row"><label style="width:120px">Webhook 地址</label><input id="webhook" type="text" placeholder="https://oapi.dingtalk.com/robot/send?access_token=..." onchange="save()"/></div>
    <div class="row"><label style="width:120px">加签 Secret</label><input id="secret" type="text" placeholder="留空=未启用加签" onchange="save()"/></div>
    <div style="font-size:11px;color:#888">填好后点「发送测试提醒」验证；改完立即生效，不用重启。</div>
  </div>
  <div id="channel" style="font-size:12px;margin:2px 0 8px"></div>
  <div class="row"><label>检查间隔（秒）</label><input id="interval" type="number" min="5" value="20"></div>
  <div class="row"><label>停留多少秒才提醒</label><input id="minStuck" type="number" min="10" value="45"></div>
  <div class="row"><label>同一店铺冷却（秒）</label><input id="cooldown" type="number" min="30" value="180"></div>
  <div class="row"><label>监控店铺（逗号分隔）</label></div>
  <div class="row"><input id="stores" type="text" placeholder="填店铺编号即可，如 BS0987,YS0588"></div>
  <div style="font-size:11px;color:#888;margin:-4px 0 8px">支持店铺编号（如 BS0987、YS0588）或数字 ID；工具会自动识别，不用去查数字。留空=配合改价任务自动盯（无任务则不监控）。</div>
  <div class="row"><button class="save" onclick="save()">保存设置</button><button class="ghost" onclick="test()">发送测试提醒</button><button class="ghost" onclick="check()">立即检查店铺</button></div>
  <div id="msg" style="font-size:13px;margin-top:8px"></div>
</div>
<div class="card"><b>运行日志</b><div class="log" id="log" style="margin-top:8px">（空）</div></div>
<div class="note"><b>只盯正在改价的店铺</b>：改价任务开始时才监控那几家店，任务结束自动停止；没有改价任务时一家店都不碰，也不会打开任何店铺。<br><b>群机器人（推荐）</b>：发到钉钉群，消息更醒目、还能@人。在上方「Webhook 地址」框粘贴即可（钉钉群→设置→智能群助手→添加机器人→自定义→复制 webhook；开了加签再填 Secret）。<br><b>私聊通知</b>：用「钉钉通知设置」里已配置的账号和收件人发私聊。</div>
</div><script>
async function api(p,body){const r=await fetch(p,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});return r.json();}
function toggle(){const el=document.getElementById('sw');const on=!el.classList.contains('on');el.classList.toggle('on',on);document.getElementById('swtext').textContent=on?'已开启':'已关闭';save();}
async function save(){const mode=document.querySelector('input[name=mode]:checked').value;const b={enabled:document.getElementById('sw').classList.contains('on'),intervalSec:+document.getElementById('interval').value,minStuckSec:+document.getElementById('minStuck').value,cooldownSec:+document.getElementById('cooldown').value,storeIds:document.getElementById('stores').value.split(',').map(x=>x.trim()).filter(Boolean),sendMode:mode,atAll:document.getElementById('atall').checked,webhookUrl:document.getElementById('webhook').value.trim()};const sec=document.getElementById('secret').value.trim();if(sec && sec!=='********(已填写)')b.webhookSecret=sec;const r=await api('/config',b);document.getElementById('msg').textContent=r.ok?'已保存（立即生效）':'保存失败';}
async function test(){document.getElementById('msg').textContent='发送中…';const r=await api('/test',{});document.getElementById('msg').textContent=r.ok?(r.via==='robot'?'测试提醒已发到钉钉群':('测试提醒已发送给 '+r.sent+' 人')):('失败：'+(r.reason||r.err));}
async function check(){document.getElementById('msg').textContent='检查中（约需十几秒）…';const r=await api('/check');const act=(r.results||[]).filter(x=>x.onCoupon);const hit=act.filter(x=>x.captcha);document.getElementById('msg').textContent='正在改价 '+act.length+' 家'+(act.length?('（'+act.map(x=>x.store).join('、')+'）'):'')+(hit.length?('；发现验证：'+hit.map(x=>x.store).join('、')):'；无需处理的验证');}
async function load(){const r=await api('/state');const c=r.config;const sw=document.getElementById('sw');sw.classList.toggle('on',!!c.enabled);document.getElementById('swtext').textContent=c.enabled?'已开启':'已关闭';document.getElementById('interval').value=c.intervalSec;document.getElementById('minStuck').value=c.minStuckSec;document.getElementById('cooldown').value=c.cooldownSec;document.getElementById('stores').value=(c.storeIds||[]).join(',');const modeRadios=document.querySelectorAll('input[name=mode]');modeRadios.forEach(x=>x.checked=(x.value===(c.sendMode||'dm')));document.getElementById('atall').checked=c.atAll!==false;if(document.activeElement!==document.getElementById('webhook'))document.getElementById('webhook').value=c.webhookUrl||'';if(document.activeElement!==document.getElementById('secret'))document.getElementById('secret').value=c.webhookSecret||'';const robotOn=(c.sendMode||'dm')==='robot';document.getElementById('atallrow').style.display=robotOn?'':'none';document.getElementById('robotfields').style.display=robotOn?'':'none';document.getElementById('ding').textContent=robotOn?(r.robotOk?'群机器人已配置':'群机器人未配置'):(r.dingOk?'私聊通道已就绪':'私聊未配置');document.getElementById('ding').className='state'+((robotOn?r.robotOk:r.dingOk)?'':' off');document.getElementById('channel').innerHTML=robotOn&&!r.robotOk?'<span style="color:#c0392b">⚠ 群机器人 webhook 还没填，当前发不出去。在上方「Webhook 地址」框里填好后点发送测试提醒。</span>':'';document.getElementById('active').textContent=(r.monitorSource==='reprice'?'改价中：':r.monitorSource==='manual'?'手动指定：':'当前无改价任务，不监控任何店铺')+((r.activeCount||0)&&r.monitorSource!=='none'?r.activeCount+' 家':'');document.getElementById('lastscan').textContent=r.lastScan?('上次扫描 '+r.lastScan):'';renderLog(r.log);}
function renderLog(l){document.getElementById('log').innerText=l&&l.length?l.join('\\n'):'（空）';}
load();setInterval(load,4000);
</script></body></html>`;

function reply(res,code,body,type='application/json; charset=utf-8'){
  res.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});
  res.end(typeof body==='string'?body:JSON.stringify(body));
}

const server = http.createServer(async (req,res)=>{
  try{
    const url = new URL(req.url, 'http://127.0.0.1');
    if(url.pathname==='/' || url.pathname==='/index.html'){ return reply(res,200,HTML,'text/html; charset=utf-8'); }
    if(url.pathname==='/state'){
      const nc=notifyCfg();
      const rc=robotConfig();
      const full=cfg();
      const safe={...full, webhookSecret: full.webhookSecret ? '********(已填写)' : '', webhookUrl: full.webhookUrl || rc.url || ''};
      return reply(res,200,{config:safe,log:state.log,dingOk:!!(nc.enabled&&nc.profile&&(nc.recipients||[]).length),robotOk:!!(/^https?:\/\//.test(rc.url)),activeCount:state.activeCount,lastScan:state.lastScan,monitorSource:state.monitorSource});
    }
    if(url.pathname==='/check'){
      const {stores, source} = await getActiveStores();
      const results=[];
      for(const s of stores){ const r=await inspectStore(s.id); results.push({store:s.name||s.id, id:s.id, captcha:!!r.captcha, onCoupon:!!r.onCoupon, url:r.url||'', error:r.error||'', parseFail:!!r.parseFail}); }
      return reply(res,200,{count:stores.length, source, results});
    }
    if(url.pathname==='/config' && req.method==='POST'){
      let body=''; for await(const c of req) body+=c;
      const b=JSON.parse(body||'{}');
      const cur=cfg();
      const next={...cur};
      if('enabled' in b) next.enabled=!!b.enabled;
      if('intervalSec' in b) next.intervalSec=Math.max(5,Number(b.intervalSec)||20);
      if('minStuckSec' in b) next.minStuckSec=Math.max(10,Number(b.minStuckSec)||45);
      if('cooldownSec' in b) next.cooldownSec=Math.max(30,Number(b.cooldownSec)||180);
      if('storeIds' in b) next.storeIds=Array.isArray(b.storeIds)?b.storeIds.map(String):[];
      if('sendMode' in b) next.sendMode=(b.sendMode==='dm')?'dm':'robot';
      if('atAll' in b) next.atAll=!!b.atAll;
      if('webhookUrl' in b) next.webhookUrl=String(b.webhookUrl||'').trim();
      if('webhookSecret' in b) next.webhookSecret=String(b.webhookSecret||'').trim();
      saveJson(cfgPath,next);
      logLine(`设置已保存（开启=${next.enabled}）`);
      return reply(res,200,{ok:true});
    }
    if(url.pathname==='/test' && req.method==='POST'){
      const r=await sendDing('【验证码提醒·测试】这是一条测试消息，收到即表示钉钉通道正常。');
      logLine(r.ok?'测试提醒已发送':'测试提醒失败：'+(r.reason||r.err));
      return reply(res,200,r);
    }
    return reply(res,404,{error:'not found'});
  }catch(e){ return reply(res,500,{error:String(e.message||e)}); }
});

server.listen(PORT,'127.0.0.1',()=>{
  logLine('验证码提醒器已启动 '+'http://127.0.0.1:'+PORT+'/');
  console.log(`captcha-alert listening on http://127.0.0.1:${PORT}/`);
});
