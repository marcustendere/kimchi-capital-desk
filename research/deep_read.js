#!/usr/bin/env node
/* Kimchi Capital v3.3 desk script: pull every Deep Read feed, screen social / news posts with TypeSafe Jev, write deep_read.json.
     node research/deep_read.js [--out research/out/deep_read.json] [--state research/out/deep_state.json] [--study research/out/event_study.json] [--max-jev 300] [--no-jev] [--hours 72]
   - Ontology, parsers, de-duplication and scoring come from src/onto33.js (the same module the app runs).
   - Jev (TypeSafe System One): POST {TYPESAFE_BASE_URL or https://api.typesafe.ai}/v1/systemone
       {state: {instrument, post}, model: TYPESAFE_DEFAULT_MODEL or "jev-latest", questions: {about (noul), stance (choice)}}
     Request shape taken from TauricResearch/TradingAgents tradingagents/agents/post_screen.py (Apache-2.0).
     The API key is NOT in this file: in the Hark sandbox it is injected on the wire for api.typesafe.ai. Elsewhere set
     TYPESAFE_API_KEY and it is sent as a Bearer header. Posts Jev rates < 0.3 "about the coin" are dropped; a stance with
     confidence < 0.5 counts as "unclear". If Jev fails, every post falls back to the lexicon stance and the file says so.
   Research only, no trading, not financial advice. */
"use strict";
const fs = require("fs"), path = require("path");
// Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY=1; the Hark sandbox injects the TypeSafe key at that proxy.
if (process.env.HTTPS_PROXY && !process.env.NODE_USE_ENV_PROXY) {
  const r = require("child_process").spawnSync(process.execPath, ["--no-warnings"].concat(process.argv.slice(1)), { env: Object.assign({}, process.env, { NODE_USE_ENV_PROXY: "1" }), stdio: "inherit" });
  process.exit(r.status == null ? 1 : r.status);
}
const O = require(path.join(__dirname, "..", "src", "onto33.js"));
const R = path.dirname(__dirname);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = arg("--out", path.join(R, "research", "out", "deep_read.json"));
const MAXJEV = +arg("--max-jev", 300), HOURS = +arg("--hours", 72), NOJEV = process.argv.includes("--no-jev");
const STATE = arg("--state", process.env.KC_STATE || path.join(R, "research", "out", "deep_state.json"));   // v3.4: configurable (GitHub desk keeps it on the data branch)
const STUDY = arg("--study", process.env.KC_STUDY || path.join(R, "research", "out", "event_study.json"));
const UA = { "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36 KimchiCapitalDesk/3.4", Accept: "*/*" };

async function get(url, ms) {
  const t0 = Date.now();
  const r = await fetch(url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(ms || 20000) });
  const txt = await r.text();
  return { status: r.status, txt, ms: Date.now() - t0, acao: r.headers.get("access-control-allow-origin") };
}

/* ---------------- Jev ---------------- */
const JEV_BASE = (process.env.TYPESAFE_BASE_URL || "https://api.typesafe.ai").replace(/\/+$/, "");
const JEV_MODEL = process.env.TYPESAFE_DEFAULT_MODEL || "jev-latest";
const QUESTIONS = {
  about: { type: "noul", instructions: "Is `post` about `instrument`: the crypto asset itself, its token, its network, its exchange listings or its price outlook?",
    criteria: { true: "`post` discusses `instrument` itself.", false: "`post` names `instrument` only in passing or in a list of tickers, is spam, an airdrop or referral promotion, or is about a different asset." } },
  stance: { type: "choice", instructions: "What does `post` imply for the price of `instrument` over the next day?",
    criteria: { bullish: "The post expects or reports news likely to push `instrument`'s price up (buying, listing, approval, rally).",
      bearish: "The post expects or reports news likely to push `instrument`'s price down (selling, delisting, hack, warning, dump).",
      neutral: "No directional implication for `instrument`'s price: a question, routine news, maintenance, or someone else's view quoted." } }
};
async function jevAsk(instrument, post) {
  const headers = { "Content-Type": "application/json" };
  if (process.env.TYPESAFE_API_KEY) headers.Authorization = "Bearer " + process.env.TYPESAFE_API_KEY; // outside Hark only
  const body = JSON.stringify({ state: { instrument, post: post.slice(0, 1200) }, model: JEV_MODEL, questions: QUESTIONS });
  let wait = 1000, fail = "";
  for (let a = 0; a < 3; a++) {
    if (a) await new Promise(r => setTimeout(r, wait)), wait *= 2;
    try {
      const r = await fetch(JEV_BASE + "/v1/systemone", { method: "POST", headers, body, signal: AbortSignal.timeout(20000) });
      if (r.status === 200) {
        const j = await r.json(), A = j && j.answers;
        if (!A || !A.about || A.about.type !== "noul" || !A.stance || A.stance.type !== "choice") throw new Error("malformed response");
        const conf = +A.stance.confidence, label = conf >= 0.5 && QUESTIONS.stance.criteria[A.stance.choice] ? A.stance.choice : "unclear";
        return { about: +A.about.noul, label, conf: +conf.toFixed(3), model: j.model };
      }
      fail = "HTTP " + r.status; if (r.status !== 429 && r.status !== 529 && r.status < 500) break;
    } catch (e) { fail = String(e.message || e); }
  }
  throw new Error(fail || "unknown");
}
async function pool(items, n, fn) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }

/* ---------------- main ---------------- */
(async () => {
  const now = Date.now(), feeds = [], items = [];
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { flags: {}, dw: {} };
  // 1) entities: every KRW coin on Upbit and Bithumb (superset of the app's universe)
  let up = [], bt = [];
  try { up = JSON.parse((await get("https://api.upbit.com/v1/market/all?isDetails=true")).txt); } catch (e) { console.error("upbit markets:", e.message); }
  try { bt = JSON.parse((await get("https://api.bithumb.com/v1/market/all?isDetails=false")).txt); } catch (e) { console.error("bithumb markets:", e.message); }
  const list = []; for (const m of up.concat(bt)) if (m && /^KRW-/.test(m.market)) list.push({ sym: m.market.slice(4), ko: m.korean_name, en: m.english_name });
  const ent = O.buildEntities(list);
  const enName = {}; for (const s of ent.syms) enName[s] = ent.by[s].en || s;
  // 2) feeds
  await pool(O.FEEDS, 6, async F => {
    const rec = { id: F.id, name: O.source(F.src).name, url: F.url, cors: F.cors, ok: false, n: 0, status: null, ms: null, err: "" };
    try {
      const r = await get(F.url); rec.status = r.status; rec.ms = r.ms; rec.acao = r.acao || null;
      if (r.status !== 200) throw new Error("HTTP " + r.status + (/cloudflare/i.test(r.txt) ? " (Cloudflare block)" : ""));
      let got = [];
      if (F.fmt === "rss") got = O.parseRSS(r.txt, F.src);
      else if (F.fmt === "tg") got = O.parseTg(r.txt, F.src.slice(3));
      else if (F.fmt === "upbit_notice") got = O.parseUpbitNotice(r.txt);
      else if (F.fmt === "bithumb_notice") got = O.parseBithumbNotice(r.txt);
      else if (F.fmt === "coinone_html") got = O.parseCoinone(r.txt);
      else if (F.fmt === "upbit_markets") { // warning / caution flags: state, first-seen time kept in deep_state.json
        for (const m of JSON.parse(r.txt)) {
          if (!/^KRW-/.test(m.market)) continue; const b = m.market.slice(4), ev = m.market_event || {};
          const warn = !!ev.warning, cau = Object.keys(ev.caution || {}).filter(k => ev.caution[k]);
          for (const [k, on, title] of [["w:" + b, warn, (m.korean_name || b) + "(" + b + ") 투자유의 종목 지정 (Upbit market flag: investment warning)"], ["c:" + b, cau.length > 0, (m.korean_name || b) + "(" + b + ") 주의 종목 (Upbit caution flag: " + cau.join(", ") + ")"]]) {
            if (on) { state.flags[k] = state.flags[k] || now; got.push({ src: "upbit_flags", title, text: "", url: "https://upbit.com/exchange?code=CRIX.UPBIT.KRW-" + b, t: state.flags[k], tPrec: "first seen" }); }
            else delete state.flags[k];
          }
        }
      } else if (F.fmt === "bithumb_status") {
        const d = JSON.parse(r.txt).data || {};
        for (const b in d) { const s = d[b], sus = s.deposit_status === 0 || s.withdrawal_status === 0; if (sus) { state.dw[b] = state.dw[b] || now; got.push({ src: "bithumb_status", title: ((ent.by[b] && ent.by[b].ko) || b) + "(" + b + ") 입출금 일시 중단 (Bithumb status: " + (s.deposit_status === 0 ? "deposits " : "") + (s.withdrawal_status === 0 ? "withdrawals " : "") + "suspended)", text: "", url: "https://www.bithumb.com/react/info/inout-condition#" + b, t: state.dw[b], tPrec: "first seen" }); } else delete state.dw[b]; }
      }
      got = got.filter(x => x.t == null || now - x.t <= HOURS * 3600e3);
      rec.ok = true; rec.n = got.length; items.push(...got);
    } catch (e) { rec.err = String(e.message || e).slice(0, 120); }
    feeds.push(rec);
  });
  feeds.sort((a, b) => a.id < b.id ? -1 : 1);
  // 3) clusters + Jev screening of social / news posts that name a coin
  const clusters = O.dedupe(items), jobs = [];
  for (const c of clusters) {
    const kinds = c.srcs.map(s => O.source(s).kind); if (!kinds.some(k => k === "social" || k === "news")) continue;
    if (kinds.includes("exchange")) continue; // official notices are facts; not screened
    const text = c.items.map(i => i.title + " " + (i.text || "")).join(" ");
    for (const sym of O.tagCoins(text, ent)) jobs.push({ key: c.id + "|" + sym, sym, post: (c.items[0].text && c.items[0].text.length > c.title.length ? c.items[0].text : c.title) });
  }
  const jev = { used: false, model: null, requested: Math.min(jobs.length, MAXJEV), answered: 0, dropped: 0, failures: 0, kept: 0, stances: { bullish: 0, bearish: 0, neutral: 0, unclear: 0 }, note: "" };
  const stance = {};
  if (NOJEV) jev.note = "Jev disabled (--no-jev): lexicon stance used for every post";
  else if (jobs.length) {
    try { const first = await jevAsk((enName[jobs[0].sym] || jobs[0].sym) + " (" + jobs[0].sym + ")", jobs[0].post); jev.model = first.model; stance[jobs[0].key] = first; jev.answered++; }
    catch (e) { jev.note = "Jev unavailable (" + e.message + "): lexicon stance used for every post"; }
    if (jev.model) {
      jev.used = true;
      await pool(jobs.slice(1, MAXJEV), 8, async j => { try { stance[j.key] = await jevAsk((enName[j.sym] || j.sym) + " (" + j.sym + ")", j.post); jev.answered++; } catch (e) { jev.failures++; } });
      for (const k in stance) { const a = stance[k]; if (a.about < 0.3) jev.dropped++; else { jev.kept++; jev.stances[a.label]++; } }
      jev.note = "Screened by Jev (" + jev.model + "): " + jev.answered + " post-coin pairs answered, " + jev.dropped + " dropped as off-topic, " + jev.failures + " failed (lexicon used for those)" + (jobs.length > MAXJEV ? "; " + (jobs.length - MAXJEV) + " beyond the cap used the lexicon" : "") + ".";
    }
  } else jev.note = "no social / news posts named a tracked coin";
  const facts = O.analyse(items, ent, { stance });
  // 4) attach the event-study headline when it exists
  let study = null; const sp = STUDY;
  if (fs.existsSync(sp)) { try { const s = JSON.parse(fs.readFileSync(sp, "utf8")); study = { generated: s.generated, headline: s.headline, table: s.table }; } catch (_) {} }
  const file = O.buildFile(facts, now, { jev, feeds: feeds.map(f => ({ id: f.id, name: f.name, cors: f.cors, ok: f.ok, n: f.n, status: f.status, err: f.err, acao: f.acao || null })), study, items: items.length, clusters: clusters.length });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(file));
  fs.writeFileSync(STATE, JSON.stringify(state));
  const top = Object.entries(file.coins).sort((a, b) => Math.abs(b[1].s) - Math.abs(a[1].s)).slice(0, 10);
  console.log(JSON.stringify({ out: OUT, bytes: fs.statSync(OUT).size, generated: file.generated, entities: ent.n, items: items.length, clusters: clusters.length, facts: facts.length, coins: Object.keys(file.coins).length,
    feedsOk: feeds.filter(f => f.ok).map(f => f.id + ":" + f.n), feedsFail: feeds.filter(f => !f.ok).map(f => f.id + " " + f.err), jev, top: top.map(([k, v]) => k + " " + v.rating + " " + v.s) }, null, 1));
})().catch(e => { console.error(e); process.exit(1); });
