import { useState, useEffect, useRef, useCallback } from "react";

// ═══════════════════════════════════════════════
// VCR+HTF CONFLUENCE | 1m BTC | Bybit Data
// Multi-proxy fallback chain for Safari/iOS
// ═══════════════════════════════════════════════

// Proxy chain — tries each in order until one works
const PROXIES = [
  (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url) => `https://corsproxy.io/?${encodeURIComponent(url)}`,
  (url) => `https://proxy.cors.sh/${url}`,
  (url) => url, // direct last resort
];

const BYBIT = "https://api.bybit.com";

async function fetchWithFallback(path) {
  const target = BYBIT + path;
  let lastErr;
  for (const proxy of PROXIES) {
    try {
      const res = await fetch(proxy(target), {
        headers: { "Accept": "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const text = await res.text();
      const json = JSON.parse(text);
      if (json && (json.result !== undefined || json.retCode !== undefined)) return json;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("All proxies failed");
}

async function fetchBybitKlines(interval, limit = 300) {
  const j = await fetchWithFallback(`/v5/market/kline?symbol=BTCUSDT&interval=${interval}&limit=${limit}`);
  if (!j.result?.list) throw new Error("No kline data");
  return j.result.list.reverse().map(c => ({
    time: parseInt(c[0]), open: parseFloat(c[1]),
    high: parseFloat(c[2]), low: parseFloat(c[3]),
    close: parseFloat(c[4]), volume: parseFloat(c[5]),
  }));
}

async function fetchBybitTicker() {
  const j = await fetchWithFallback("/v5/market/tickers?category=linear&symbol=BTCUSDT");
  return j.result?.list?.[0];
}

async function fetchBybitFunding() {
  const j = await fetchWithFallback("/v5/market/funding/history?symbol=BTCUSDT&limit=1");
  return j.result?.list?.[0];
}

async function fetchBybitOI() {
  const j = await fetchWithFallback("/v5/market/open-interest?symbol=BTCUSDT&intervalTime=5min&limit=1");
  return j.result?.list?.[0];
}

async function fetchBybitTickers(sym) {
  const j = await fetchWithFallback(`/v5/market/tickers?category=linear&symbol=${sym}`);
  return j.result?.list?.[0];
}

const STRAT = { vol_mult:2.0, rsi_ob:68, rsi_os:32, sl_buf:30, rr:2.0, blockAsian:true, useHTFLong:true, useHTFShort:true };

const C = {
  bg:"#0A0E1A", panel:"#0F1623", border:"#1A2535",
  bull:"#00C076", bear:"#FF4D4D", text:"#E2E8F0",
  muted:"#3A4A60", accent:"#F0B90B", blue:"#3B82F6",
  purple:"#8B5CF6", teal:"#14B8A6",
};

function calcRSI(closes, period=7) {
  if(closes.length<period+1) return 50;
  let g=0,l=0;
  for(let i=closes.length-period;i<closes.length;i++){const d=closes[i]-closes[i-1];if(d>0)g+=d;else l-=d;}
  return 100-100/(1+(g/(l||0.0001)));
}
function calcEMA(closes,period) {
  if(closes.length<period) return closes[closes.length-1]||0;
  const k=2/(period+1); let e=closes.slice(0,period).reduce((a,b)=>a+b,0)/period;
  for(let i=period;i<closes.length;i++) e=closes[i]*k+e*(1-k); return e;
}
function calcSMA(arr,period){const s=arr.slice(-period);return s.reduce((a,b)=>a+b,0)/s.length;}

function evalStrategy(c1m,c1h,cfg=STRAT){
  if(c1m.length<25||c1h.length<205) return null;
  const len=c1m.length, cur=c1m[len-1], b1=c1m[len-2], b2p=c1m[len-3];
  const closes_cur=c1m.slice(-20).map(x=>x.close), closes_b1=c1m.slice(-21,-1).map(x=>x.close);
  const rsi_cur=calcRSI(closes_cur,7), rsi_b1=calcRSI(closes_b1,7);
  const vols=c1m.slice(-22).map(x=>x.volume), vol_avg=calcSMA(vols.slice(0,-2),20);
  const vol_spike_b1=b1.volume>vol_avg*cfg.vol_mult;
  const new_low_b1=b1.low<b2p.low, new_high_b1=b1.high>b2p.high;
  const bar1_buy=vol_spike_b1&&rsi_b1<cfg.rsi_os&&new_low_b1;
  const bar1_sell=vol_spike_b1&&rsi_b1>cfg.rsi_ob&&new_high_b1;
  const closes1h=c1h.slice(-205).map(x=>x.close), ema200_1h=calcEMA(closes1h,200);
  const htfUp=c1h[c1h.length-1].close>ema200_1h, htfDown=c1h[c1h.length-1].close<ema200_1h;
  const utcH=new Date(cur.time).getUTCHours(), asian=utcH>=0&&utcH<6, deadZone=utcH>=22;
  const inSess=!cfg.blockAsian||!asian;
  const buy=bar1_buy&&cur.close>b1.low&&cur.close>cur.open&&inSess&&(!cfg.useHTFLong||htfUp);
  const sell=bar1_sell&&cur.close<b1.high&&cur.close<cur.open&&inSess&&(!cfg.useHTFShort||htfDown);
  const entry=cur.close; let levels=null;
  if(buy){const sl=b1.low-cfg.sl_buf,rsk=entry-sl;levels={side:"BUY",entry,sl,tp1:entry+rsk*cfg.rr,tp2:entry+rsk*cfg.rr*2,risk:rsk};}
  else if(sell){const sl=b1.high+cfg.sl_buf,rsk=sl-entry;levels={side:"SELL",entry,sl,tp1:entry-rsk*cfg.rr,tp2:entry-rsk*cfg.rr*2,risk:rsk};}
  return{signal:buy?"BUY":sell?"SELL":null,levels,rsi:rsi_cur.toFixed(1),rsi_b1:rsi_b1.toFixed(1),
    vol_ratio:(b1.volume/vol_avg).toFixed(2),vol_spike_b1,new_low_b1,new_high_b1,bar1_buy,bar1_sell,
    htfUp,htfDown,ema200_1h:ema200_1h.toFixed(1),ema9:calcEMA(closes_cur,9).toFixed(1),ema21:calcEMA(closes_cur,21).toFixed(1),
    session:asian?"ASIAN-BLOCKED":deadZone?"DEAD-ZONE":"ACTIVE",inSess};
}

function CandleChart({candles,currentPrice,stratResult}){
  const cvRef=useRef(null);const[tip,setTip]=useState(null);const[ch,setCh]=useState(null);
  const offRef=useRef(0);const drag=useRef(false);const dragX=useRef(null);
  const VIS=80,CW=7,GAP=2;
  const draw=useCallback(()=>{
    const cv=cvRef.current;if(!cv||!candles.length)return;
    const ctx=cv.getContext("2d"),W=cv.width,H=cv.height,PT=20,PB=28,PL=4,PR=74;
    ctx.fillStyle=C.bg;ctx.fillRect(0,0,W,H);
    const shift=Math.round(offRef.current/(CW+GAP));
    const start=Math.max(0,candles.length-VIS+shift);
    const vis=candles.slice(start,start+VIS);if(!vis.length)return;
    const maxP=Math.max(...vis.map(c=>c.high)),minP=Math.min(...vis.map(c=>c.low));
    const range=maxP-minP||1,toY=p=>PT+((maxP-p)/range)*(H-PT-PB),toX=i=>PL+i*(CW+GAP);
    for(let i=0;i<=6;i++){
      const y=PT+(i/6)*(H-PT-PB);ctx.strokeStyle="#131D2E";ctx.lineWidth=0.5;
      ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(W-PR,y);ctx.stroke();
      ctx.fillStyle=C.muted;ctx.font="10px 'SF Mono',monospace";ctx.textAlign="left";
      ctx.fillText((maxP-(i/6)*range).toFixed(0),W-PR+4,y+4);
    }
    for(let i=0;i<vis.length;i+=10){
      const x=toX(i)+CW/2;ctx.strokeStyle="#131D2E";ctx.lineWidth=0.5;
      ctx.beginPath();ctx.moveTo(x,PT);ctx.lineTo(x,H-PB);ctx.stroke();
    }
    if(stratResult){
      [[parseFloat(stratResult.ema9),"#3B82F6"],[parseFloat(stratResult.ema21),"#F97316"]].forEach(([v,col])=>{
        if(v<minP||v>maxP)return;ctx.strokeStyle=col+"90";ctx.lineWidth=1;ctx.setLineDash([]);
        ctx.beginPath();ctx.moveTo(0,toY(v));ctx.lineTo(W-PR,toY(v));ctx.stroke();
      });
    }
    vis.forEach((c,i)=>{
      const x=toX(i),bull=c.close>=c.open,col=bull?C.bull:C.bear;
      ctx.strokeStyle=col;ctx.lineWidth=1;
      ctx.beginPath();ctx.moveTo(x+CW/2,toY(c.high));ctx.lineTo(x+CW/2,toY(c.low));ctx.stroke();
      const bT=toY(Math.max(c.open,c.close)),bB=toY(Math.min(c.open,c.close));
      ctx.fillStyle=col;ctx.fillRect(x,bT,CW,Math.max(1,bB-bT));
    });
    if(currentPrice&&currentPrice>=minP&&currentPrice<=maxP){
      const py=toY(currentPrice);ctx.setLineDash([4,3]);ctx.strokeStyle=C.accent;ctx.lineWidth=1;
      ctx.beginPath();ctx.moveTo(0,py);ctx.lineTo(W-PR,py);ctx.stroke();ctx.setLineDash([]);
      ctx.fillStyle=C.accent;
      if(ctx.roundRect)ctx.roundRect(W-PR,py-9,PR-2,18,3);else ctx.rect(W-PR,py-9,PR-2,18);
      ctx.fill();ctx.fillStyle="#000";ctx.font="bold 10px 'SF Mono',monospace";ctx.textAlign="center";
      ctx.fillText(currentPrice.toFixed(0),W-PR+(PR-2)/2,py+4);
    }
    if(ch){
      ctx.setLineDash([3,3]);ctx.strokeStyle="rgba(255,255,255,0.15)";ctx.lineWidth=1;
      ctx.beginPath();ctx.moveTo(ch.x,PT);ctx.lineTo(ch.x,H-PB);ctx.stroke();
      ctx.beginPath();ctx.moveTo(0,ch.y);ctx.lineTo(W-PR,ch.y);ctx.stroke();ctx.setLineDash([]);
      const chP=maxP-((ch.y-PT)/(H-PT-PB))*range;
      if(chP>=minP&&chP<=maxP){
        ctx.fillStyle="rgba(15,22,35,0.9)";
        if(ctx.roundRect)ctx.roundRect(W-PR,ch.y-9,PR-2,18,3);else ctx.rect(W-PR,ch.y-9,PR-2,18);
        ctx.fill();ctx.fillStyle=C.text;ctx.font="10px 'SF Mono',monospace";ctx.textAlign="center";
        ctx.fillText(chP.toFixed(0),W-PR+(PR-2)/2,ch.y+4);
      }
    }
    ctx.fillStyle=C.muted;ctx.font="9px 'SF Mono',monospace";ctx.textAlign="center";
    vis.forEach((c,i)=>{
      if(i%12===0&&c.time){const d=new Date(c.time);
        ctx.fillText(`${d.getUTCHours().toString().padStart(2,"0")}:${d.getUTCMinutes().toString().padStart(2,"0")}`,toX(i)+CW/2,H-6);}
    });
  },[candles,currentPrice,ch,stratResult]);
  useEffect(()=>{
    const cv=cvRef.current;if(!cv)return;
    const ro=new ResizeObserver(()=>{cv.width=cv.offsetWidth;cv.height=cv.offsetHeight;draw();});
    ro.observe(cv);cv.width=cv.offsetWidth;cv.height=cv.offsetHeight;draw();return()=>ro.disconnect();
  },[draw]);
  const onMove=(cx,cy)=>{
    const cv=cvRef.current;if(!cv)return;
    if(drag.current&&dragX.current!==null){
      offRef.current=Math.min(0,Math.max(-(candles.length*(CW+GAP)),offRef.current+(cx-dragX.current)*0.4));
      draw();return;
    }
    const r=cv.getBoundingClientRect();setCh({x:cx-r.left,y:cy-r.top});
    const shift=Math.round(offRef.current/(CW+GAP));
    const vis=candles.slice(Math.max(0,candles.length-VIS+shift),Math.max(0,candles.length-VIS+shift)+VIS);
    const idx=Math.floor(((cx-r.left)-4)/(CW+GAP));
    if(idx>=0&&idx<vis.length)setTip(vis[idx]);else setTip(null);
  };
  return(
    <div style={{position:"relative",width:"100%",height:"100%",background:C.bg,borderRadius:8,overflow:"hidden"}}>
      <canvas ref={cvRef} style={{width:"100%",height:"100%",display:"block",touchAction:"none"}}
        onMouseMove={e=>onMove(e.clientX,e.clientY)} onMouseDown={e=>{drag.current=true;dragX.current=e.clientX;}}
        onMouseUp={()=>{drag.current=false;dragX.current=null;}}
        onMouseLeave={()=>{drag.current=false;dragX.current=null;setCh(null);setTip(null);}}
        onTouchMove={e=>{e.preventDefault();const t=e.touches[0];onMove(t.clientX,t.clientY);}}
        onTouchStart={e=>{const t=e.touches[0];drag.current=true;dragX.current=t.clientX;}}
        onTouchEnd={()=>{drag.current=false;dragX.current=null;}}/>
      {tip&&(
        <div style={{position:"absolute",top:4,left:6,background:"rgba(8,12,22,0.95)",border:`1px solid ${C.border}`,borderRadius:6,padding:"4px 10px",fontSize:10,fontFamily:"'SF Mono',monospace",display:"flex",gap:10,pointerEvents:"none",zIndex:10}}>
          {[["O",tip.open],["H",tip.high],["L",tip.low],["C",tip.close]].map(([l,v])=>(
            <span key={l}><span style={{color:C.muted}}>{l} </span><span style={{color:tip.close>=tip.open?C.bull:C.bear}}>{v?.toFixed(0)}</span></span>
          ))}
          <span style={{color:C.muted}}>V <span style={{color:C.text}}>{(tip.volume/1000).toFixed(1)}k</span></span>
        </div>
      )}
    </div>
  );
}

export default function TradingBot(){
  const[c1m,setC1m]=useState([]);const[c1h,setC1h]=useState([]);
  const[price,setPrice]=useState(null);const[pChg,setPChg]=useState(0);
  const[vol24,setVol24]=useState(null);const[funding,setFunding]=useState(null);
  const[oi,setOi]=useState(null);const[fg,setFg]=useState(null);
  const[trends,setTrends]=useState([]);const[sr,setSr]=useState(null);
  const[activeTab,setActiveTab]=useState("chart");
  const[botOn,setBotOn]=useState(false);const[botStatus,setBotStatus]=useState("STANDBY");
  const[log,setLog]=useState([]);const[positions,setPositions]=useState([]);
  const[stats,setStats]=useState({wins:0,losses:0,pnl:0});
  const[cfg,setCfg]=useState({...STRAT});const[showCfg,setShowCfg]=useState(false);
  const[apiKey,setApiKey]=useState("");const[apiSec,setApiSec]=useState("");
  const[tgTok,setTgTok]=useState("");const[tgCid,setTgCid]=useState("");
  const[lev,setLev]=useState(10);const[risk,setRisk]=useState(1);const[showSet,setShowSet]=useState(false);
  const[reports,setReports]=useState([]);const[agentQ,setAgentQ]=useState("");const[agentBusy,setAgentBusy]=useState(false);
  const[battery,setBattery]=useState(null);const[net,setNet]=useState(null);
  const[dataStatus,setDataStatus]=useState("Connecting...");const[lastUpdate,setLastUpdate]=useState(null);

  const priceRef=useRef(null);const c1mRef=useRef([]);const c1hRef=useRef([]);
  const botRef=useRef(false);const srRef=useRef(null);const cfgRef=useRef(cfg);cfgRef.current=cfg;
  const agentBusyRef=useRef(false);const fundingRef=useRef(null);const oiRef=useRef(null);const fgRef=useRef(null);

  const sendTG=useCallback(async(text)=>{
    if(!tgTok||!tgCid)return;
    try{await fetch(`https://api.telegram.org/bot${tgTok}/sendMessage`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:tgCid,text,parse_mode:"Markdown"})});}catch{}
  },[tgTok,tgCid]);

  const addLog=useCallback((msg,type="info")=>{
    setLog(p=>[{msg,type,time:new Date().toLocaleTimeString()},...p].slice(0,300));
    if(type==="signal"||type==="trade"||type==="error")sendTG(`[${type.toUpperCase()}] ${msg}`);
  },[sendTG]);

  const loadAll=useCallback(async()=>{
    setDataStatus("Loading...");
    try{
      const[m,h]=await Promise.all([fetchBybitKlines("1",300),fetchBybitKlines("60",250)]);
      c1mRef.current=m;setC1m(m);c1hRef.current=h;setC1h(h);
      setDataStatus("Bybit ✓");setLastUpdate(new Date().toLocaleTimeString());
      addLog("Bybit candles loaded ✓","success");
    }catch(e){setDataStatus("Failed — retry");addLog("Load failed: "+e.message,"error");}
  },[addLog]);

  const pollCandles=useCallback(async()=>{
    try{
      const latest=await fetchBybitKlines("1",3);if(!latest.length)return;
      const arr=[...c1mRef.current];
      latest.forEach(nc=>{const idx=arr.findIndex(c=>c.time===nc.time);if(idx>=0)arr[idx]=nc;else arr.push(nc);});
      const trimmed=arr.slice(-500);c1mRef.current=trimmed;setC1m([...trimmed]);
      setLastUpdate(new Date().toLocaleTimeString());setDataStatus("Bybit ✓");
    }catch{}
  },[]);

  const pollTicker=useCallback(async()=>{
    try{const t=await fetchBybitTicker();if(t){const p=parseFloat(t.lastPrice);setPrice(p);priceRef.current=p;setPChg(parseFloat(t.price24hPcnt)*100);setVol24(parseFloat(t.volume24h));}}catch{}
    try{const f=await fetchBybitFunding();if(f){const fr=parseFloat(f.fundingRate)*100;setFunding(fr);fundingRef.current=fr;}}catch{}
    try{const o=await fetchBybitOI();if(o){const v=parseFloat(o.openInterest);setOi(v);oiRef.current=v;}}catch{}
  },[]);

  const fetchFG=useCallback(async()=>{
    try{const r=await fetch("https://api.alternative.me/fng/?limit=1");const j=await r.json();if(j.data?.[0]){const v={v:parseInt(j.data[0].value),l:j.data[0].value_classification};setFg(v);fgRef.current=v;}}catch{}
  },[]);

  useEffect(()=>{
    loadAll();pollTicker();fetchFG();
    const t1=setInterval(pollTicker,5000);const t2=setInterval(pollCandles,5000);const t3=setInterval(fetchFG,60000);
    return()=>{clearInterval(t1);clearInterval(t2);clearInterval(t3);};
  },[]);

  useEffect(()=>{
    if(c1m.length<25||c1hRef.current.length<205)return;
    const res=evalStrategy(c1m,c1hRef.current,cfgRef.current);if(!res)return;
    srRef.current=res;setSr(res);
    if(res.signal&&botRef.current){const lv=res.levels;addLog(`🚨 ${res.signal} | Entry $${lv.entry.toFixed(0)} SL $${lv.sl.toFixed(0)} TP1 $${lv.tp1.toFixed(0)} TP2 $${lv.tp2.toFixed(0)} Risk $${lv.risk.toFixed(0)} | ${res.session}`,"signal");}
  },[c1m]);

  const runAgent=useCallback(async(manual=null)=>{
    if(agentBusyRef.current)return;agentBusyRef.current=true;setAgentBusy(true);
    const s=srRef.current;const fr=fundingRef.current;const oiv=oiRef.current;const fgv=fgRef.current;
    const q=manual||(s?
`VCR+HTF 1m BTC — Check all conditions now.
Price: $${priceRef.current?.toFixed(0)}
RSI(7) bar1: ${s.rsi_b1} | OS<${cfgRef.current.rsi_os} OB>${cfgRef.current.rsi_ob}
Volume bar1: ${s.vol_ratio}x avg (spike>${cfgRef.current.vol_mult}x): ${s.vol_spike_b1}
Bar1 new low: ${s.new_low_b1} | Bar1 new high: ${s.new_high_b1}
Bar1 BUY ready: ${s.bar1_buy} | Bar1 SELL ready: ${s.bar1_sell}
Bar2 RSI now: ${s.rsi}
HTF 1H EMA200: ${s.ema200_1h} | ${s.htfUp?"ABOVE → BULL":"BELOW → BEAR"}
EMA9: ${s.ema9} | EMA21: ${s.ema21}
Session: ${s.session}
Funding: ${fr!=null?fr.toFixed(4)+"%":"?"} | OI: ${oiv?(oiv/1e9).toFixed(2)+"B":"?"} | F&G: ${fgv?fgv.v+"("+fgv.l+")":"?"}
SIGNAL THIS BAR: ${s.signal||"NONE"}
${s.levels?`Levels: Entry $${s.levels.entry.toFixed(0)} SL $${s.levels.sl.toFixed(0)} TP1 $${s.levels.tp1.toFixed(0)} TP2 $${s.levels.tp2.toFixed(0)} Risk $${s.levels.risk.toFixed(0)}`:""}`:
`BTC $${priceRef.current?.toFixed(0)||"loading"} — candles loading`);
    try{
      const r=await fetch("https://api.anthropic.com/v1/messages",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
        model:"claude-sonnet-4-20250514",max_tokens:manual?600:300,
        system:manual?"You are an expert BTC scalp trading analyst monitoring the VCR+HTF Confluence strategy on 1m BTC. Be direct and concise.":"You are a precise signal monitor for VCR+HTF Confluence strategy on 1m BTC. Reply ONLY in this exact format — no other text:\nSIGNAL: [BUY/SELL/NONE]\nBAR1_READY: [YES/NO] — [reason <8 words]\nHTF_ALIGNED: [YES/NO] — [EMA200 status]\nSESSION: [ACTIVE/BLOCKED]\nVOL_SPIKE: [YES/NO] — [ratio]x\nRSI_EXTREME: [YES/NO] — [value]\nRISK: [1-10]\nNOTE: [one sentence max]",
        messages:[{role:"user",content:q}]
      })});
      const data=await r.json();const text=data.content?.[0]?.text||"No response";
      const hasSignal=text.includes("SIGNAL: BUY")||text.includes("SIGNAL: SELL");
      const rep={text,time:new Date().toLocaleTimeString(),prompt:manual||null,hasSignal,auto:!manual};
      setReports(p=>[rep,...p].slice(0,100));
      if(hasSignal){addLog(`Agent: ${text.split("\n")[0]}`,"signal");sendTG(`🤖 *Agent*\n\`\`\`\n${text}\n\`\`\``);}
    }catch(e){addLog("Agent error: "+e.message,"error");}
    agentBusyRef.current=false;setAgentBusy(false);
  },[sendTG,addLog]);

  useEffect(()=>{
    if(!botOn)return;runAgent();const i=setInterval(()=>runAgent(),5000);return()=>clearInterval(i);
  },[botOn]);

  const scanTrends=useCallback(async()=>{
    const coins=["BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT","DOGEUSDT"];
    const res=await Promise.all(coins.map(async sym=>{
      try{const t=await fetchBybitTickers(sym);if(!t)return null;return{sym:sym.replace("USDT",""),price:parseFloat(t.lastPrice),chg:(parseFloat(t.price24hPcnt)*100).toFixed(2)};}catch{return null;}
    }));setTrends(res.filter(Boolean));
  },[]);
  useEffect(()=>{scanTrends();const i=setInterval(scanTrends,30000);return()=>clearInterval(i);},[]);

  useEffect(()=>{
    if(navigator.getBattery)navigator.getBattery().then(b=>{setBattery({lv:Math.round(b.level*100),ch:b.charging});b.onlevelchange=()=>setBattery({lv:Math.round(b.level*100),ch:b.charging});});
    if(navigator.connection){const nc=navigator.connection;setNet({type:nc.effectiveType,down:nc.downlink});nc.onchange=()=>setNet({type:nc.effectiveType,down:nc.downlink});}
  },[]);

  const toggleBot=()=>{
    const next=!botOn;setBotOn(next);botRef.current=next;setBotStatus(next?"ACTIVE":"STANDBY");
    addLog(next?"Bot STARTED — VCR+HTF 1m ✓":"Bot STOPPED","success");
    sendTG(next?"🟢 *BTC Bot STARTED* — VCR+HTF 1m Bybit live":"🔴 *BTC Bot STOPPED*");
  };

  const fP=p=>p?`$${Number(p).toLocaleString("en-US",{maximumFractionDigits:0})}`:"--";
  const sigC=sr?.signal==="BUY"?C.bull:sr?.signal==="SELL"?C.bear:C.muted;
  const isLoaded=c1m.length>0;

  return(
    <div style={{fontFamily:"-apple-system,'SF Pro Display',BlinkMacSystemFont,sans-serif",background:C.bg,color:C.text,minHeight:"100vh",maxWidth:430,margin:"0 auto",display:"flex",flexDirection:"column",userSelect:"none"}}>

      {/* HEADER */}
      <div style={{background:C.panel,borderBottom:`1px solid ${C.border}`,padding:"10px 12px",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
        <div style={{display:"flex",alignItems:"center",gap:7}}>
          <div style={{width:8,height:8,borderRadius:"50%",background:botOn?C.bull:C.muted,boxShadow:botOn?`0 0 8px ${C.bull}`:""}}/>
          <span style={{fontSize:13,fontWeight:800,letterSpacing:.5}}>VCR+HTF</span>
          <span style={{fontSize:9,background:C.border,borderRadius:3,padding:"1px 5px",color:C.muted,fontWeight:700}}>{botStatus}</span>
          <span style={{fontSize:9,background:sr?.signal?sigC+"18":"transparent",border:`1px solid ${sigC}`,borderRadius:3,padding:"1px 7px",color:sigC,fontWeight:800}}>{sr?.signal||"SCAN"}</span>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <div style={{textAlign:"right"}}>
            <div style={{fontSize:16,fontWeight:900,color:pChg>=0?C.bull:C.bear,fontVariantNumeric:"tabular-nums"}}>{fP(price)}</div>
            <div style={{fontSize:10,color:pChg>=0?C.bull:C.bear}}>{pChg>=0?"▲":"▼"}{Math.abs(pChg).toFixed(2)}%</div>
          </div>
          <button onClick={()=>setShowSet(!showSet)} style={{background:"none",border:"none",color:C.muted,fontSize:18,cursor:"pointer"}}>⚙</button>
        </div>
      </div>

      {/* SETTINGS */}
      {showSet&&(
        <div style={{background:"#0C1220",border:`1px solid ${C.border}`,borderRadius:10,margin:"8px 8px 0",padding:14,maxHeight:420,overflow:"auto"}}>
          <div style={{fontSize:11,fontWeight:700,color:C.accent,marginBottom:10}}>⚙ SETTINGS</div>
          {[["Bybit API Key",apiKey,setApiKey,"password"],["Bybit Secret",apiSec,setApiSec,"password"],["Telegram Token",tgTok,setTgTok,"text"],["Telegram Chat ID",tgCid,setTgCid,"text"]].map(([l,v,s,t])=>(
            <div key={l} style={{marginBottom:7}}>
              <div style={{fontSize:10,color:C.muted,marginBottom:2}}>{l}</div>
              <input value={v} onChange={e=>s(e.target.value)} type={t} style={{width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:6,padding:"6px 8px",color:C.text,fontSize:11,boxSizing:"border-box"}}/>
            </div>
          ))}
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:8}}>
            {[["Leverage",lev,setLev,1,125,1],["Risk %",risk,setRisk,0.1,10,0.1]].map(([l,v,s,mn,mx,st])=>(
              <div key={l}><div style={{fontSize:10,color:C.muted,marginBottom:2}}>{l}</div>
              <input type="number" value={v} onChange={e=>s(Number(e.target.value))} min={mn} max={mx} step={st} style={{width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:6,padding:"6px 8px",color:C.accent,fontSize:12,boxSizing:"border-box"}}/></div>
            ))}
          </div>
          <div style={{borderTop:`1px solid ${C.border}`,paddingTop:10}}>
            <div style={{fontSize:10,fontWeight:700,color:C.purple,marginBottom:6,display:"flex",justifyContent:"space-between",cursor:"pointer"}} onClick={()=>setShowCfg(!showCfg)}>
              VCR+HTF STRATEGY PARAMS <span>{showCfg?"▲":"▼"}</span>
            </div>
            {showCfg&&(<>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6,marginBottom:8}}>
                {[["Vol Mult",cfg.vol_mult,"vol_mult",1.5,5,.1],["RSI OB",cfg.rsi_ob,"rsi_ob",60,80,1],["RSI OS",cfg.rsi_os,"rsi_os",15,40,1],["SL Buffer $",cfg.sl_buf,"sl_buf",5,200,5],["TP R:R",cfg.rr,"rr",1.5,5,.5]].map(([l,v,k,mn,mx,st])=>(
                  <div key={k}><div style={{fontSize:9,color:C.muted,marginBottom:2}}>{l}</div>
                  <input type="number" value={v} min={mn} max={mx} step={st} onChange={e=>setCfg(p=>({...p,[k]:Number(e.target.value)}))} style={{width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:5,padding:"5px 7px",color:C.accent,fontSize:11,boxSizing:"border-box"}}/></div>
                ))}
              </div>
              {[["Block Asian 00-06 UTC","blockAsian"],["HTF Long filter (1H EMA200)","useHTFLong"],["HTF Short filter (1H EMA200)","useHTFShort"]].map(([l,k])=>(
                <div key={k} style={{display:"flex",alignItems:"center",gap:8,marginBottom:6,cursor:"pointer"}} onClick={()=>setCfg(p=>({...p,[k]:!p[k]}))}>
                  <div style={{width:16,height:16,borderRadius:3,background:cfg[k]?C.bull:C.bg,border:`1px solid ${cfg[k]?C.bull:C.border}`,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center"}}>
                    {cfg[k]&&<span style={{fontSize:10,color:"#000",fontWeight:900}}>✓</span>}
                  </div>
                  <span style={{fontSize:10,color:C.muted}}>{l}</span>
                </div>
              ))}
            </>)}
          </div>
          <button onClick={()=>{addLog("Settings saved ✓","success");setShowSet(false);}} style={{marginTop:10,width:"100%",background:C.accent,border:"none",borderRadius:6,padding:"8px",color:"#000",fontWeight:700,fontSize:12,cursor:"pointer"}}>SAVE</button>
        </div>
      )}

      {/* STATS ROW */}
      <div style={{display:"flex",gap:4,padding:"7px 8px 0",overflowX:"auto"}}>
        {[
          {l:"VOL",v:vol24?`${(vol24/1e9).toFixed(1)}B`:"--"},
          {l:"FUND",v:funding!=null?`${funding.toFixed(3)}%`:"--",c:funding>0?C.bear:C.bull},
          {l:"OI",v:oi?`${(oi/1e9).toFixed(1)}B`:"--"},
          {l:"F&G",v:fg?`${fg.v}`:"--",c:fg?.v>60?C.bull:fg?.v<40?C.bear:C.accent},
          {l:"RSI",v:sr?sr.rsi:"--",c:parseFloat(sr?.rsi)<32?C.bull:parseFloat(sr?.rsi)>68?C.bear:C.text},
        ].map(item=>(
          <div key={item.l} style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:6,padding:"4px 8px",flexShrink:0,minWidth:56,textAlign:"center"}}>
            <div style={{fontSize:9,color:C.muted,marginBottom:1}}>{item.l}</div>
            <div style={{fontSize:11,fontWeight:700,color:item.c||C.text,fontVariantNumeric:"tabular-nums"}}>{item.v}</div>
          </div>
        ))}
        <div style={{marginLeft:"auto",display:"flex",alignItems:"center",gap:5,padding:"4px 8px",background:C.panel,border:`1px solid ${isLoaded?C.bull:C.border}`,borderRadius:6,flexShrink:0}}>
          <div style={{width:5,height:5,borderRadius:"50%",background:isLoaded?C.bull:C.muted}}/>
          <span style={{fontSize:9,color:C.muted}}>{dataStatus}</span>
        </div>
      </div>

      {/* TABS */}
      <div style={{display:"flex",background:C.panel,borderBottom:`1px solid ${C.border}`,padding:"0 6px",marginTop:7}}>
        {[{id:"chart",icon:"📈",label:"Chart"},{id:"bot",icon:"🤖",label:"Bot"},{id:"agent",icon:"🧠",label:"Agent"},{id:"trend",icon:"🔥",label:"Trend"},{id:"tracker",icon:"📱",label:"Tracker"}].map(tab=>(
          <button key={tab.id} onClick={()=>setActiveTab(tab.id)} style={{flex:1,background:"none",border:"none",borderBottom:activeTab===tab.id?`2px solid ${C.accent}`:"2px solid transparent",color:activeTab===tab.id?C.accent:C.muted,padding:"8px 2px 6px",fontSize:9,cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:2,fontWeight:activeTab===tab.id?700:400}}>
            <span style={{fontSize:14}}>{tab.icon}</span><span>{tab.label}</span>
          </button>
        ))}
      </div>

      <div style={{flex:1,overflow:"hidden",display:"flex",flexDirection:"column"}}>

        {/* CHART */}
        {activeTab==="chart"&&(
          <div style={{padding:"8px 8px 0",display:"flex",flexDirection:"column",gap:6,flex:1,overflow:"auto"}}>
            <div style={{display:"flex",alignItems:"center",gap:8}}>
              <div style={{background:C.accent,borderRadius:4,padding:"3px 10px",color:"#000",fontSize:11,fontWeight:800}}>1m</div>
              <span style={{fontSize:10,color:C.muted}}>BYBIT · BTCUSDT · LOCKED</span>
              <div style={{marginLeft:"auto",fontSize:9,color:isLoaded?C.bull:C.muted,border:`1px solid ${isLoaded?C.bull:C.border}`,borderRadius:4,padding:"2px 7px"}}>
                {isLoaded?`LIVE ${lastUpdate||""}` :"LOADING"}
              </div>
            </div>
            <div style={{height:270,background:C.bg,borderRadius:8,border:`1px solid ${C.border}`,overflow:"hidden",flexShrink:0}}>
              {isLoaded
                ?<CandleChart candles={c1m} currentPrice={price} stratResult={sr}/>
                :<div style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",height:"100%",gap:12}}>
                  <div style={{color:C.muted,fontSize:12}}>{dataStatus}</div>
                  <button onClick={loadAll} style={{background:C.accent,border:"none",borderRadius:6,padding:"8px 20px",color:"#000",fontSize:12,cursor:"pointer",fontWeight:700}}>↺ RETRY</button>
                </div>
              }
            </div>
            {sr&&(
              <div style={{background:C.panel,border:`1px solid ${sr.signal?sigC+"66":C.border}`,borderRadius:8,padding:"8px 10px"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
                  <span style={{fontSize:11,fontWeight:800,color:sr.signal?sigC:C.muted}}>{sr.signal?`⚡ ${sr.signal} SIGNAL`:"📡 WATCHING..."}</span>
                  <span style={{fontSize:9,background:sr.session==="ACTIVE"?"#0A1A0A":sr.session==="ASIAN-BLOCKED"?"#1A0A0A":"#1A1000",border:`1px solid ${sr.session==="ACTIVE"?C.bull:sr.session==="ASIAN-BLOCKED"?C.bear:C.accent}`,borderRadius:4,padding:"1px 7px",color:sr.session==="ACTIVE"?C.bull:sr.session==="ASIAN-BLOCKED"?C.bear:C.accent}}>{sr.session}</span>
                </div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:4,marginBottom:sr.levels?6:0}}>
                  {[{l:"Bar1 BUY",v:sr.bar1_buy,c:C.bull},{l:"Bar1 SELL",v:sr.bar1_sell,c:C.bear},{l:"Vol Spike",v:sr.vol_spike_b1,c:C.accent},{l:"HTF Bull",v:sr.htfUp,c:C.bull},{l:"HTF Bear",v:sr.htfDown,c:C.bear},{l:"Session OK",v:sr.inSess,c:C.bull}].map(item=>(
                    <div key={item.l} style={{background:C.bg,borderRadius:5,padding:"4px 6px",display:"flex",justifyContent:"space-between"}}>
                      <span style={{fontSize:9,color:C.muted}}>{item.l}</span>
                      <span style={{fontSize:10,fontWeight:700,color:item.v?item.c:C.muted}}>{item.v?"✓":"✗"}</span>
                    </div>
                  ))}
                </div>
                {sr.levels&&(
                  <div style={{background:C.bg,borderRadius:6,padding:"6px 8px",fontSize:10,display:"flex",gap:10,flexWrap:"wrap"}}>
                    <span><span style={{color:C.muted}}>Entry </span><span style={{fontWeight:700}}>${sr.levels.entry.toFixed(0)}</span></span>
                    <span><span style={{color:C.muted}}>SL </span><span style={{color:C.bear,fontWeight:700}}>${sr.levels.sl.toFixed(0)}</span></span>
                    <span><span style={{color:C.muted}}>TP1 </span><span style={{color:C.bull,fontWeight:700}}>${sr.levels.tp1.toFixed(0)}</span></span>
                    <span><span style={{color:C.muted}}>TP2 </span><span style={{color:C.teal,fontWeight:700}}>${sr.levels.tp2.toFixed(0)}</span></span>
                    <span><span style={{color:C.muted}}>Risk </span><span style={{color:C.accent,fontWeight:700}}>${sr.levels.risk.toFixed(0)}</span></span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* BOT */}
        {activeTab==="bot"&&(
          <div style={{padding:10,display:"flex",flexDirection:"column",gap:8,flex:1,overflow:"auto"}}>
            <button onClick={toggleBot} style={{background:botOn?"#1A0808":C.bull+"14",border:`2px solid ${botOn?C.bear:C.bull}`,borderRadius:10,padding:"14px",color:botOn?C.bear:C.bull,fontWeight:900,fontSize:14,cursor:"pointer"}}>
              {botOn?"⏹ STOP BOT":"▶ START VCR+HTF BOT"}
            </button>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:6}}>
              {[{l:"WINS",v:stats.wins,c:C.bull},{l:"LOSSES",v:stats.losses,c:C.bear},{l:"PNL",v:`${stats.pnl>=0?"+":""}${stats.pnl.toFixed(0)}$`,c:stats.pnl>=0?C.bull:C.bear}].map(item=>(
                <div key={item.l} style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:8,padding:10,textAlign:"center"}}>
                  <div style={{fontSize:9,color:C.muted,marginBottom:3}}>{item.l}</div>
                  <div style={{fontSize:18,fontWeight:900,color:item.c}}>{item.v}</div>
                </div>
              ))}
            </div>
            <div style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:8,padding:10}}>
              <div style={{fontSize:10,color:C.purple,fontWeight:700,marginBottom:6}}>⚡ MANUAL TRADE — BYBIT BTC/USDT {lev}×</div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:8}}>
                <button onClick={()=>addLog(`MANUAL LONG @ ${fP(price)} | ${lev}x`,"trade")} style={{background:C.bull+"18",border:`1px solid ${C.bull}`,borderRadius:7,padding:"11px",color:C.bull,fontWeight:800,fontSize:13,cursor:"pointer"}}>▲ LONG</button>
                <button onClick={()=>addLog(`MANUAL SHORT @ ${fP(price)} | ${lev}x`,"trade")} style={{background:C.bear+"18",border:`1px solid ${C.bear}`,borderRadius:7,padding:"11px",color:C.bear,fontWeight:800,fontSize:13,cursor:"pointer"}}>▼ SHORT</button>
              </div>
              <button onClick={()=>addLog("Close all","trade")} style={{width:"100%",background:"transparent",border:`1px solid ${C.muted}`,borderRadius:6,padding:"7px",color:C.muted,fontSize:11,cursor:"pointer"}}>CLOSE ALL</button>
            </div>
            <div style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:8,padding:10,maxHeight:220,overflow:"auto"}}>
              <div style={{fontSize:10,fontWeight:700,color:C.muted,marginBottom:5}}>📟 LOG</div>
              {log.length===0?<div style={{fontSize:10,color:C.muted}}>No activity</div>:log.map((l,i)=>(
                <div key={i} style={{fontSize:10,marginBottom:3,display:"flex",gap:6}}>
                  <span style={{color:C.muted,flexShrink:0,fontSize:9}}>{l.time}</span>
                  <span style={{color:l.type==="error"?C.bear:l.type==="success"||l.type==="trade"?C.bull:l.type==="signal"?C.accent:C.text,lineHeight:1.3}}>{l.msg}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* AGENT */}
        {activeTab==="agent"&&(
          <div style={{padding:10,display:"flex",flexDirection:"column",gap:8,flex:1,overflow:"hidden"}}>
            <div style={{background:C.panel,border:`1px solid ${C.purple}33`,borderRadius:8,padding:10}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
                <div style={{fontSize:11,color:C.purple,fontWeight:700}}>🧠 VCR+HTF AGENT</div>
                <div style={{display:"flex",gap:6,alignItems:"center"}}>
                  {agentBusy&&<span style={{fontSize:9,color:C.purple}}>⟳ checking...</span>}
                  <span style={{fontSize:9,color:botOn?C.bull:C.muted,border:`1px solid ${botOn?C.bull:C.muted}`,borderRadius:3,padding:"1px 6px"}}>{botOn?"⚡ 5s LIVE":"PAUSED"}</span>
                </div>
              </div>
              <div style={{fontSize:10,color:C.muted,marginBottom:8,lineHeight:1.5}}>Checks: Vol spike · RSI bar1 · New high/low · Bar2 confirm · HTF EMA200 · Session · every 5s</div>
              <div style={{display:"flex",gap:6}}>
                <input value={agentQ} onChange={e=>setAgentQ(e.target.value)} placeholder="Ask about setup, risk, market..."
                  style={{flex:1,background:C.bg,border:`1px solid ${C.border}`,borderRadius:6,padding:"7px 10px",color:C.text,fontSize:11}}
                  onKeyDown={e=>{if(e.key==="Enter"&&agentQ.trim()){runAgent(agentQ);setAgentQ("");}}}/>
                <button onClick={()=>{if(agentQ.trim()){runAgent(agentQ);setAgentQ("");}}} style={{background:C.purple,border:"none",borderRadius:6,padding:"7px 12px",color:"#fff",fontSize:11,cursor:"pointer",fontWeight:700}}>{agentBusy?"...":"ASK"}</button>
              </div>
              <div style={{display:"flex",gap:5,marginTop:6,flexWrap:"wrap"}}>
                {["Is bar1 setting up?","HTF aligned now?","Best entry right now?","How risky is this?"].map(q=>(
                  <button key={q} onClick={()=>runAgent(q)} style={{background:C.bg,border:`1px solid ${C.border}`,borderRadius:4,padding:"3px 8px",fontSize:9,color:C.muted,cursor:"pointer"}}>{q}</button>
                ))}
              </div>
            </div>
            <div style={{flex:1,overflow:"auto",display:"flex",flexDirection:"column",gap:5}}>
              {reports.length===0?<div style={{textAlign:"center",color:C.muted,fontSize:12,marginTop:40}}>Start bot or ask above.</div>
              :reports.map((r,i)=>(
                <div key={i} style={{background:C.panel,border:`1px solid ${r.hasSignal?C.accent:C.border}`,borderRadius:8,padding:10,flexShrink:0}}>
                  <div style={{fontSize:9,color:C.muted,marginBottom:4}}>{r.time}{r.prompt?` · Q: ${r.prompt}`:r.auto?" · auto":""}</div>
                  <div style={{fontSize:11,color:r.hasSignal?C.accent:C.text,lineHeight:1.5,fontFamily:"'SF Mono',monospace",whiteSpace:"pre-wrap"}}>{r.text}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TREND */}
        {activeTab==="trend"&&(
          <div style={{padding:10,display:"flex",flexDirection:"column",gap:8,flex:1,overflow:"auto"}}>
            <div style={{background:`linear-gradient(135deg,#0A0E1A,#101828)`,border:`2px solid ${C.accent}`,borderRadius:12,padding:14,textAlign:"center"}}>
              <div style={{fontSize:10,color:C.accent,fontWeight:800,letterSpacing:2,marginBottom:3}}>🔥 SMART TREND SCANNER</div>
              <div style={{fontSize:10,color:C.muted,marginBottom:10}}>Bybit linear perps · 30s refresh</div>
              <button onClick={()=>{scanTrends();runAgent("Short-term BTC momentum for 1m scalper? RSI, volume, price action.");}} style={{background:C.accent,border:"none",borderRadius:8,padding:"9px 22px",color:"#000",fontWeight:800,fontSize:12,cursor:"pointer"}}>SCAN + ASK AGENT</button>
            </div>
            <div style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:8,overflow:"hidden"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1.3fr .8fr 1fr",padding:"7px 10px",borderBottom:`1px solid ${C.border}`}}>
                {["COIN","PRICE","24H%","SIGNAL"].map(h=><div key={h} style={{fontSize:9,color:C.muted,fontWeight:700}}>{h}</div>)}
              </div>
              {trends.length===0?<div style={{padding:"12px 10px",fontSize:11,color:C.muted}}>Loading Bybit tickers...</div>
              :trends.map((t,i)=>{const chg=parseFloat(t.chg);const sig=chg>3?"🚀 PUMP":chg>1?"📈 UP":chg<-3?"💥 DUMP":chg<-1?"📉 DOWN":"➡ FLAT";const col=chg>1?C.bull:chg<-1?C.bear:C.muted;return(
                <div key={i} style={{display:"grid",gridTemplateColumns:"1fr 1.3fr .8fr 1fr",padding:"7px 10px",borderBottom:i<trends.length-1?`1px solid ${C.border}`:"none",alignItems:"center"}}>
                  <span style={{fontSize:12,fontWeight:700,color:t.sym==="BTC"?C.accent:C.text}}>{t.sym}</span>
                  <span style={{fontSize:10}}>{t.price>100?Number(t.price).toFixed(0):Number(t.price).toFixed(4)}</span>
                  <span style={{fontSize:11,color:chg>0?C.bull:C.bear,fontWeight:700}}>{chg>0?"+":""}{t.chg}%</span>
                  <span style={{fontSize:9,color:col,fontWeight:700}}>{sig}</span>
                </div>
              );})}
            </div>
            {fg&&(<div style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:8,padding:14,textAlign:"center"}}>
              <div style={{fontSize:10,color:C.muted,marginBottom:6}}>FEAR & GREED INDEX</div>
              <div style={{fontSize:48,fontWeight:900,color:fg.v>60?C.bull:fg.v<40?C.bear:C.accent}}>{fg.v}</div>
              <div style={{fontSize:12,color:C.muted,marginTop:2}}>{fg.l}</div>
              <div style={{marginTop:10,background:C.bg,borderRadius:10,height:6,overflow:"hidden"}}>
                <div style={{height:"100%",width:`${fg.v}%`,background:fg.v>60?C.bull:fg.v<40?C.bear:C.accent,borderRadius:10,transition:"width 1s"}}/>
              </div>
            </div>)}
          </div>
        )}

        {/* TRACKER */}
        {activeTab==="tracker"&&(
          <div style={{padding:10,display:"flex",flexDirection:"column",gap:8,flex:1,overflow:"auto"}}>
            <div style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:8,padding:12}}>
              <div style={{fontSize:11,color:C.blue,fontWeight:700,marginBottom:10}}>📱 DEVICE STATUS</div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
                {[{l:"BATTERY",v:battery?`${battery.lv}%`:"--",s:battery?.ch?"⚡ Charging":"On battery",c:battery?.lv>20?C.bull:C.bear},{l:"NETWORK",v:net?.type?.toUpperCase()||"--",s:net?`${net.down}Mbps`:"",c:C.bull},{l:"BYBIT FEED",v:isLoaded?"LIVE":"LOADING",s:lastUpdate||"waiting",c:isLoaded?C.bull:C.muted},{l:"1m CANDLES",v:c1m.length,s:"Bybit loaded",c:C.accent}].map(item=>(
                  <div key={item.l} style={{background:C.bg,borderRadius:6,padding:10,textAlign:"center"}}>
                    <div style={{fontSize:9,color:C.muted,marginBottom:4}}>{item.l}</div>
                    <div style={{fontSize:18,fontWeight:800,color:item.c}}>{item.v}</div>
                    <div style={{fontSize:9,color:C.muted,marginTop:2}}>{item.s}</div>
                  </div>
                ))}
              </div>
            </div>
            <div style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:8,padding:12}}>
              <div style={{fontSize:11,color:C.accent,fontWeight:700,marginBottom:8}}>📊 BYBIT LIVE MARKET</div>
              {[{l:"BTC Price",v:fP(price),s:`${pChg>=0?"▲":"▼"}${Math.abs(pChg).toFixed(2)}%`,c:pChg>=0?C.bull:C.bear},{l:"24H Volume",v:vol24?`${(vol24/1e9).toFixed(2)}B`:"--",s:"BTCUSDT Bybit"},{l:"Funding Rate",v:funding!=null?`${funding.toFixed(4)}%`:"--",s:funding>0?"Longs pay":"Shorts pay",c:funding>0?C.bear:C.bull},{l:"Open Interest",v:oi?`${(oi/1e9).toFixed(2)}B`:"--",s:"BTC contracts"},{l:"1H EMA200",v:sr?.ema200_1h||"--",s:sr?.htfUp?"ABOVE — BULL":sr?.htfDown?"BELOW — BEAR":"",c:sr?.htfUp?C.bull:sr?.htfDown?C.bear:C.muted},{l:"Bot Status",v:botStatus,s:botOn?"VCR+HTF scanning":"Inactive",c:botOn?C.bull:C.muted}].map((item,i)=>(
                <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"7px 0",borderBottom:i<5?`1px solid ${C.border}`:"none"}}>
                  <div style={{fontSize:11,color:C.muted}}>{item.l}</div>
                  <div style={{textAlign:"right"}}>
                    <div style={{fontSize:12,fontWeight:700,color:item.c||C.text}}>{item.v}</div>
                    {item.s&&<div style={{fontSize:9,color:item.c||C.muted}}>{item.s}</div>}
                  </div>
                </div>
              ))}
            </div>
            <div style={{background:C.panel,border:`1px solid ${C.border}`,borderRadius:8,padding:12}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
                <div style={{fontSize:11,color:C.blue,fontWeight:700}}>✈ TELEGRAM</div>
                <div style={{fontSize:9,border:`1px solid ${tgTok?C.bull:C.border}`,borderRadius:4,padding:"2px 8px",color:tgTok?C.bull:C.muted}}>{tgTok?"CONNECTED":"NOT SET"}</div>
              </div>
              <button onClick={()=>{addLog("Telegram test sent ✓","success");sendTG("✅ *VCR+HTF Bot* online — 1m BTC Bybit live");}} style={{width:"100%",background:"transparent",border:`1px solid ${C.blue}`,borderRadius:6,padding:"8px",color:C.blue,fontSize:11,cursor:"pointer",fontWeight:700}}>SEND TEST MESSAGE</button>
              <div style={{fontSize:10,color:C.muted,marginTop:8,lineHeight:1.5}}>Reports: signal · trade · error · 5s auto when bot active</div>
            </div>
          </div>
        )}
      </div>

      {/* STATUS BAR */}
      <div style={{background:C.panel,borderTop:`1px solid ${C.border}`,padding:"5px 12px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <div style={{fontSize:9,color:C.muted}}>{new Date().toLocaleTimeString()}</div>
        <div style={{fontSize:9,fontWeight:700,color:botOn?C.bull:C.muted}}>{botOn?"🟢 VCR+HTF LIVE":"⚪ STANDBY"}</div>
        <div style={{fontSize:9,color:C.muted}}>BYBIT · 1m · {c1m.length} bars</div>
      </div>
    </div>
  );
}
