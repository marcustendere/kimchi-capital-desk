/* Kimchi Capital v3.3 - Deep Read ontology / knowledge graph ("KCOnto").
   One pure, deterministic module shared by the app (window.KCOnto) and the Node desk script (research/deep_read.js):
     - entities: coins (Korean / English names, tickers, aliases), exchanges, event types
     - Korean + English keyword / regex lexicons per event type, with polarity, severity and decay half-life
     - source trust weights, independent-source confirmation boost, near-duplicate clustering
     - feed parsers (Upbit / Bithumb / Coinone notices, RSS, Telegram t.me/s previews) that work on plain strings
     - per-coin scoring with the facts that drove it, lexicon stance (the fallback when Jev is unavailable)
     - settle-and-reflect memory: settlement at 1h / 4h / 24h with no lookahead, reflection, scorecard, Brier gate
   No LLM, no network, no keys. Same input -> same output. Inspired by TauricResearch/TradingAgents (Apache-2.0):
   ideas only (analyst roles, bull/bear debate, PM, decision log settled against realised returns), no code copied. */
(function (root, factory) {
  const core = factory();
  if (typeof module === "object" && module.exports) module.exports = core;
  else root.KCOnto = core;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const VER = "onto-3.3.0";
  const SCHEMA = "kc-deep-read/1";
  const HOUR = 3600e3;
  const clip = (x, a, b) => Math.max(a, Math.min(b, x));

  /* ---------------- exchanges ---------------- */
  const EXCHANGES = [
    { id: "upbit", en: "Upbit", ko: "업비트", re: /업비트|upbit|두나무|dunamu/i },
    { id: "bithumb", en: "Bithumb", ko: "빗썸", re: /빗썸|bithumb/i },
    { id: "coinone", en: "Coinone", ko: "코인원", re: /코인원|coinone/i },
    { id: "okx", en: "OKX", ko: "OKX", re: /\bOKX\b|오케이엑스/i },
    { id: "hyperliquid", en: "Hyperliquid", ko: "하이퍼리퀴드", re: /hyperliquid|하이퍼리퀴드/i },
    { id: "binance", en: "Binance", ko: "바이낸스", re: /binance|바이낸스/i }
  ];

  /* ---------------- event types ----------------
     pol: signed price polarity (-1..+1) of a fresh, confirmed event; hl: decay half-life in hours; sev: 1 low, 2 medium, 3 high.
     ko / en: patterns that tag the type; not: patterns that veto it (checked on the same text).
     Flags refine an event after tagging: lift (warning released), resolved (halt finished), krw (KRW-market listing). */
  const EVENTS = {
    delisting: { label: "Delisting", ko: "거래지원 종료", pol: -1, hl: 72, sev: 3,
      kre: [/거래\s*지원\s*종료/, /상장\s*폐지/, /거래\s*종료\s*안내/], ere: [/\bdelist(s|ed|ing)?\b/i, /termination of (market|trading) support/i, /end of (market|trading) support/i] },
    warning: { label: "Investment warning", ko: "유의 종목", pol: -0.8, hl: 72, sev: 3,
      kre: [/유의\s*종목/, /투자\s*유의/, /거래\s*유의/], ere: [/investment warning/i] },
    caution: { label: "Caution designation", ko: "주의 / 유의 촉구", pol: -0.5, hl: 24, sev: 2,
      kre: [/유의\s*촉구/, /주의\s*종목/, /투자\s*주의/, /경고\s*종목/], ere: [/attention urged/i, /caution (designation|for investment)/i, /\bcaution\b.*\b(flag|designat)/i] },
    listing: { label: "Listing", ko: "상장 / 거래지원", pol: 0.8, hl: 12, sev: 2,
      kre: [/신규\s*(거래\s*지원|상장)/, /마켓\s*(디지털\s*자산\s*)?추가/, /거래\s*지원\s*(개시|안내)/, /상장\s*(확정|예정|소식)?/, /원화\s*마켓.*(추가|지원)/],
      ere: [/market support for/i, /new digital asset on/i, /\b(will )?list(s|ed|ing)?\b.*\b(on|at)\b.*\b(upbit|bithumb|coinone|binance|okx|coinbase|bybit)\b/i, /\b(upbit|bithumb|coinone|binance|okx|coinbase)\b.*\blist(s|ed|ing)?\b/i],
      not: [/거래\s*지원\s*종료/, /상장\s*폐지/, /delist/i, /termination of/i, /end of (market|trading)/i] },
    dw_halt: { label: "Deposit / withdrawal halt", ko: "입출금 중단", pol: -0.35, hl: 24, sev: 3,
      kre: [/입출금\s*(일시\s*)?(중단|중지|정지)/, /(입금|출금)\s*(일시\s*)?(중단|중지|정지)/], ere: [/(suspension|halt|suspend\w*|paus\w*) of .*(deposit|withdrawal)/i, /(deposit|withdrawal)s?\b.*\b(suspend|halt|paus)/i] },
    hack: { label: "Hack / exploit", ko: "해킹", pol: -1, hl: 48, sev: 3,
      kre: [/해킹/, /탈취/, /익스플로잇/, /보안\s*(사고|이슈|취약)/, /자금\s*유출/], ere: [/\bhack(s|ed|er|ers)?\b/i, /\bexploit(s|ed)?\b/i, /\bdrain(ed|er)?\b/i, /\bstolen\b/i, /security (breach|incident|issue)/i, /\bbreach\b/i] },
    airdrop: { label: "Airdrop", ko: "에어드랍", pol: 0.3, hl: 48, sev: 1,
      kre: [/에어\s*드[랍롭]/], ere: [/\bairdrop(s|ped)?\b/i] },
    unlock: { label: "Token unlock", ko: "언락", pol: -0.4, hl: 72, sev: 2,
      kre: [/언락/, /락업\s*해제/, /물량\s*해제/, /토큰\s*해제/, /유통량\s*(증가|계획)/], ere: [/token unlock/i, /\bunlock(s|ed|ing)?\b/i, /vesting (cliff|release)/i] },
    regulation: { label: "Regulation (FSC / FSS)", ko: "규제 / 금융당국", pol: -0.3, hl: 72, sev: 2,
      kre: [/금융위(원회)?/, /금감원/, /금융감독원/, /금융당국/, /규제/, /제재/, /과징금/, /압수\s*수색/, /소송/, /특금법/], ere: [/\bFSC\b/, /\bFSS\b/, /\bSEC\b/, /regulat(or|ion|ory)/i, /\bsanction/i, /\blawsuit\b/i, /\bban(s|ned)?\b/i, /\bcrackdown\b/i, /\bfine[ds]?\b/i] },
    etf: { label: "ETF", ko: "ETF", pol: 0.5, hl: 72, sev: 2,
      kre: [/ETF/, /현물\s*ETF/], ere: [/\bETFs?\b/] },
    partnership: { label: "Partnership", ko: "제휴 / 협력", pol: 0.3, hl: 48, sev: 1,
      kre: [/파트너십/, /제휴/, /업무\s*협약/, /협력/, /MOU/], ere: [/partnership/i, /partners with/i, /\bteams up\b/i, /\bintegrat(es|ion|ed)\b/i, /\bcollaborat/i] },
    whale: { label: "Whale / large transfer", ko: "고래 / 대량 이체", pol: -0.2, hl: 6, sev: 1,
      kre: [/고래/, /대량\s*(이체|이동|매도|입금)/, /대규모\s*(이체|이동|매도)/], ere: [/\bwhale(s)?\b/i, /large transfer/i, /\btransferred\b.*\bto (binance|coinbase|upbit|okx|bybit)\b/i, /\bmoved\b.*\$\s?\d/i] },
    maintenance: { label: "Maintenance", ko: "점검", pol: 0, hl: 12, sev: 1,
      kre: [/점검/, /서비스\s*(일시\s*)?중단/], ere: [/\bmaintenance\b/i, /\bdowntime\b/i] },
    mainnet: { label: "Mainnet / upgrade", ko: "메인넷 / 업그레이드", pol: 0.2, hl: 48, sev: 1,
      kre: [/메인넷/, /하드\s*포크/, /네트워크\s*업그레이드/, /업그레이드/, /토큰\s*스왑/], ere: [/\bmainnet\b/i, /hard ?fork/i, /network upgrade/i, /\bupgrade\b/i, /token swap/i] }
  };
  const EVENT_IDS = Object.keys(EVENTS);
  const HIGH = { delisting: 1, warning: 1, hack: 1, dw_halt: 1 }; // + KRW listing (flag) -> alert-worthy

  /* generic stance lexicon: the deterministic fallback when Jev is unavailable */
  const BULL = { ko: [/급등/, /상승/, /강세/, /돌파/, /매수/, /신고가/, /반등/, /랠리/, /호재/, /폭등/], en: [/\bsurg(e|es|ed|ing)\b/i, /\bsoar/i, /\brall(y|ies|ied)\b/i, /\bjump(s|ed)?\b/i, /\bgain(s|ed)?\b/i, /\bbullish\b/i, /all[- ]time high/i, /\bATH\b/, /\bbreakout\b/i, /\bpump(s|ed|ing)?\b/i, /\brebound/i] };
  const BEAR = { ko: [/급락/, /하락/, /약세/, /매도/, /폭락/, /청산/, /악재/, /붕괴/], en: [/\bplung/i, /\bcrash/i, /\bdrop(s|ped)?\b/i, /\bfall(s|en|ing)?\b/i, /\bslump/i, /\bbearish\b/i, /sell-?off/i, /\bliquidat/i, /\bdump(s|ed|ing)?\b/i, /\btumbl/i] };

  /* ---------------- sources ---------------- */
  const SOURCES = {
    upbit_notice: { name: "Upbit notice 공지", trust: 1.0, fam: "upbit", kind: "exchange" },
    upbit_flags: { name: "Upbit market flags", trust: 0.95, fam: "upbit", kind: "exchange" },
    bithumb_notice: { name: "Bithumb notice 공지", trust: 0.95, fam: "bithumb", kind: "exchange" },
    bithumb_status: { name: "Bithumb D/W status", trust: 0.9, fam: "bithumb", kind: "exchange" },
    coinone_notice: { name: "Coinone notice 공지", trust: 0.9, fam: "coinone", kind: "exchange" },
    coindesk: { name: "CoinDesk", trust: 0.75, fam: "coindesk", kind: "news" },
    theblock: { name: "The Block", trust: 0.75, fam: "theblock", kind: "news" },
    cointelegraph: { name: "Cointelegraph", trust: 0.6, fam: "cointelegraph", kind: "news" },
    decrypt: { name: "Decrypt", trust: 0.6, fam: "decrypt", kind: "news" },
    tokenpost: { name: "TokenPost 토큰포스트", trust: 0.6, fam: "tokenpost", kind: "news" },
    blockmedia: { name: "Blockmedia 블록미디어", trust: 0.65, fam: "blockmedia", kind: "news" },
    digitaltoday: { name: "Digital Today 디지털투데이", trust: 0.5, fam: "digitaltoday", kind: "news" },
    market: { name: "Funding / OI (live)", trust: 0.7, fam: "market", kind: "market" }
  };
  /* the app's Telegram reading list (ui.js, Korea GTM directory top 20). News wires get news trust and share a family
     with their own site, so a repost is not counted as independent confirmation. */
  const TG_CHANNELS = [
    ["twitchoong", "우리는 트윗충"], ["enjoymyhobby", "취미생활방"], ["WeCryptoTogether", "코인같이투자"], ["emperorcoin", "CEN"], ["fireantcrypto", "불개미 CRYPTO"],
    ["blockmedia", "블록미디어", 0.6, "blockmedia"], ["coinnesskr", "코인니스", 0.6, "coinness"], ["seaotterbtc", "해달의 투자 정보"], ["Bounty_ATM", "에어드랍ATM", 0.2], ["crypto_fundraising", "Crypto Fundraising", 0.35],
    ["mujammin123", "잼민123"], ["BChoSN", "코인사관학교 BCH"], ["MBMweb3", "MBM Crypto Insider"], ["yobeullyANN", "요블이 세상살이"], ["officialunivercityofcry", "졸업준비위원회"],
    ["tlsrltnf", "신기술은 돈이 된다"], ["airdrop_kor", "에어드랍코리아", 0.2], ["marshallog", "마샬 공유방"], ["dogeland01", "코인 갤러리"], ["nftimagod", "원미닛 크립토"]
  ];
  for (const c of TG_CHANNELS) SOURCES["tg:" + c[0]] = { name: "Telegram " + c[1], trust: c[2] || 0.3, fam: c[3] || "tg:" + c[0], kind: "social", handle: c[0] };
  function source(id) { return SOURCES[id] || { name: id, trust: 0.3, fam: id, kind: "other" }; }

  /* feeds: where each one can be read from. cors: "open" (any browser), "native" (APK bridge only - no CORS header),
     "desk" (desk script only). The app re-checks at runtime; this is the default observed on 3 Nov 2026. */
  const FEEDS = [
    { id: "upbit_flags", src: "upbit_flags", url: "https://api.upbit.com/v1/market/all?isDetails=true", fmt: "upbit_markets", cors: "open" },
    { id: "bithumb_status", src: "bithumb_status", url: "https://api.bithumb.com/public/assetsstatus/ALL", fmt: "bithumb_status", cors: "open" },
    { id: "upbit_notice", src: "upbit_notice", url: "https://api-manager.upbit.com/api/v1/announcements?os=web&page=1&per_page=20&category=all", fmt: "upbit_notice", cors: "desk" },
    { id: "bithumb_notice", src: "bithumb_notice", url: "https://api.bithumb.com/v1/notices", fmt: "bithumb_notice", cors: "native" },
    { id: "coinone_notice", src: "coinone_notice", url: "https://coinone.co.kr/info/notice", fmt: "coinone_html", cors: "native" },
    { id: "coindesk", src: "coindesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/", fmt: "rss", cors: "native" },
    { id: "cointelegraph", src: "cointelegraph", url: "https://cointelegraph.com/rss", fmt: "rss", cors: "native" },
    { id: "theblock", src: "theblock", url: "https://www.theblock.co/rss.xml", fmt: "rss", cors: "native" },
    { id: "decrypt", src: "decrypt", url: "https://decrypt.co/feed", fmt: "rss", cors: "native" },
    { id: "tokenpost", src: "tokenpost", url: "https://www.tokenpost.kr/rss", fmt: "rss", cors: "native" },
    { id: "blockmedia", src: "blockmedia", url: "https://www.blockmedia.co.kr/feed", fmt: "rss", cors: "native" },
    { id: "digitaltoday", src: "digitaltoday", url: "https://www.digitaltoday.co.kr/rss/allArticle.xml", fmt: "rss", cors: "native" }
  ].concat(TG_CHANNELS.map(c => ({ id: "tg:" + c[0], src: "tg:" + c[0], url: "https://t.me/s/" + c[0], fmt: "tg", cors: "native" })));

  /* ---------------- coin entities ---------------- */
  const ALIASES = {
    BTC: ["비트코인", "Bitcoin", "XBT"], ETH: ["이더리움", "이더", "Ethereum", "Ether"], XRP: ["리플", "엑스알피", "Ripple"], SOL: ["솔라나", "Solana"],
    DOGE: ["도지코인", "도지", "Dogecoin"], ADA: ["에이다", "카르다노", "Cardano"], TRX: ["트론", "Tron", "TRON"], LINK: ["체인링크", "Chainlink"],
    AVAX: ["아발란체", "Avalanche"], DOT: ["폴카닷", "Polkadot"], SUI: ["수이"], HBAR: ["헤데라", "Hedera"], XLM: ["스텔라루멘", "스텔라", "Stellar"],
    SHIB: ["시바이누", "Shiba Inu"], PEPE: ["페페"], BCH: ["비트코인캐시", "Bitcoin Cash"], ETC: ["이더리움클래식", "Ethereum Classic"], USDT: ["테더", "Tether"],
    ENA: ["에테나", "Ethena"], ONDO: ["온도파이낸스", "Ondo"], ARB: ["아비트럼", "Arbitrum"], TON: ["톤코인", "Toncoin"], NEAR: ["니어프로토콜", "니어"], APT: ["앱토스", "Aptos"],
    SEI: ["세이"], WLD: ["월드코인", "Worldcoin"], HYPE: ["하이퍼리퀴드 토큰"], UNI: ["유니스왑", "Uniswap"], AAVE: ["에이브"], POL: ["폴리곤", "Polygon"]
  };
  /* tickers that are also common words / acronyms: only matched in an explicit form - (SYM), $SYM, KRW-SYM, SYM/KRW */
  const TICK_STOP = new Set(["THE", "FOR", "AND", "NEW", "ALL", "ONE", "CEO", "USD", "KRW", "ETF", "SEC", "FSC", "FSS", "API", "NFT", "DAO", "AI", "ID", "MAX", "TOP", "BIG", "WAY", "WIN", "HOT", "SUN", "GAS",
    "FUN", "SAFE", "FUEL", "CORE", "MOVE", "OPEN", "NOT", "BOUNTY", "ME", "IQ", "T", "S", "A", "G", "W", "C", "IP", "OP", "AT", "IN", "ON", "UP", "GO", "BY", "OR", "IT", "AS", "AN", "BE", "DO", "TO",
    "LA", "ZRO", "MOCA", "AERO", "ARK", "NEAR", "FLOW", "SIGN", "TRUMP", "PUMP", "USA", "EU", "UK", "CEX", "DEX", "TVL", "ATH", "OI", "FED", "CPI", "GDP", "BIO", "ANIME", "LAYER", "TOKEN", "DATA",
    "GRASS", "STORY", "WAVES", "WAVE", "ZETA", "MASK", "HIGH", "LOW", "PROM", "BOBA", "DRIFT", "OMNI", "SAND", "ORCA", "KAITO", "PUNDIX", "AVAIL", "SOON", "RED", "BLUE", "OM", "IO", "XAI", "HOOK", "SKY", "BLAST", "CAT", "DOG", "AUCTION", "GHO"]);
  const EN_STOP = new Set(["flow", "status", "maker", "story", "gas", "sun", "swell", "movement", "ark", "near", "one", "core", "safe", "sign", "wave", "waves", "threshold", "origin", "pundi x", "mask network",
    "layer", "data", "omni", "orca", "drift", "blast", "high", "kaito", "bounty", "red", "sky", "hook", "auction", "civic", "power", "space", "open", "bio", "anime", "grass", "zeta", "soon", "moca",
    "avail", "aergo", "particle", "loopring", "sonic", "magic", "render", "access", "polymesh", "storj", "bounce", "orbs", "cyber", "celo", "chiliz", "kava", "the graph", "graph", "theta", "terra", "luna", "humanity"]);
  const isHangul = ch => !!ch && /[\uac00-\ud7a3]/.test(ch);
  const PARTICLE = /^(은|는|이|가|을|를|의|도|에|과|와|로|만|측|코인|토큰)/;
  const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  /* buildEntities(list): list of {sym, ko, en, aliases?}. Returns an index object used by tagCoins. Deterministic order. */
  function buildEntities(list) {
    const by = {}, names = [];
    for (const e of list || []) {
      const sym = String(e.sym || e.base || "").toUpperCase(); if (!/^[A-Z0-9]{1,12}$/.test(sym)) continue;
      const o = by[sym] || (by[sym] = { sym, ko: e.ko || "", en: e.en || "", aliases: [] });
      if (!o.ko && e.ko) o.ko = e.ko; if (!o.en && e.en) o.en = e.en;
      for (const a of (e.aliases || [])) if (o.aliases.indexOf(a) < 0) o.aliases.push(a);
    }
    for (const sym in ALIASES) if (by[sym]) for (const a of ALIASES[sym]) if (by[sym].aliases.indexOf(a) < 0) by[sym].aliases.push(a);
    const syms = Object.keys(by).sort();
    for (const sym of syms) {
      const o = by[sym], cand = [o.ko, o.en].concat(o.aliases).filter(Boolean);
      for (const n of cand) {
        const ko = /[\uac00-\ud7a3]/.test(n);
        if (ko) { if (n.length >= 2) names.push({ n, sym, ko: true, len: n.length }); }
        else if (n.length >= 3 && !EN_STOP.has(n.toLowerCase()) && n.toUpperCase() !== sym) names.push({ n, sym, ko: false, len: n.length, re: new RegExp("(^|[^A-Za-z0-9])" + reEsc(n) + "(?![A-Za-z0-9])", "i") });
      }
    }
    names.sort((a, b) => b.len - a.len || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0));
    return { by, syms, names, n: syms.length };
  }
  /* venues / media whose names contain a coin name: not a mention of the coin */
  const VENUE_NAMES = /Mercado Bitcoin|Bitcoin Suisse|Bitcoin\.com|Bitcoin Magazine|Bitcoin Depot|Bitcoin Core|Bitcoinist|비트코인\s*매거진|Ethereum Foundation|이더리움\s*재단|Solana Foundation|솔라나\s*재단|Ripple Labs|Tron DAO|Bitcoin Policy Institute/g;
  /* market lists ("(KRW, BTC, USDT Market)", "BTC, USDT 마켓") name quote markets, not the coin: blank them (same length) */
  function stripMarkets(s) {
    const blank = m => " ".repeat(m.length);
    return s.replace(/\(\s*(?:KRW|BTC|USDT)(?:\s*,\s*(?:KRW|BTC|USDT))*\s*(?:Markets?|마켓)?\s*\)/gi, blank)
      .replace(/(?:KRW|BTC|USDT)(?:\s*,\s*(?:KRW|BTC|USDT))*\s*(?:마켓|[Mm]arkets?)/g, blank)
      .replace(/(?:on|in) the (?:KRW|BTC|USDT) market/gi, blank)
      .replace(VENUE_NAMES, blank);
  }
  /* tagCoins(text, ent) -> sorted unique symbols. Longest name first; overlapping spans are consumed. */
  function tagCoins(text, ent) {
    if (!text || !ent) return [];
    const s = stripMarkets(String(text)), used = new Array(s.length).fill(false), out = new Set();
    const take = (i, j, sym) => { for (let k = i; k < j; k++) if (used[k]) return false; for (let k = i; k < j; k++) used[k] = true; out.add(sym); return true; };
    for (const nm of ent.names) {
      if (nm.ko) {
        let from = 0, i;
        while ((i = s.indexOf(nm.n, from)) >= 0) {
          from = i + 1;
          if (nm.n.length <= 2) { // short Korean names: a whole word, optionally followed by a particle
            const after = s.slice(i + nm.n.length);
            if (isHangul(s[i - 1])) continue;
            if (isHangul(after[0]) && !PARTICLE.test(after)) continue;
          }
          take(i, i + nm.n.length, nm.sym);
        }
      } else {
        const g = new RegExp(nm.re.source, "gi"); let m;
        while ((m = g.exec(s))) { const st = m.index + m[1].length; take(st, st + nm.n.length, nm.sym); if (g.lastIndex === m.index) g.lastIndex++; }
      }
    }
    // tickers: explicit forms always; bare uppercase words for tickers of 3+ chars that are not common words
    const tre = /\$([A-Z][A-Z0-9]{1,11})\b|\(([A-Z][A-Z0-9]{0,11})\)|KRW-([A-Z0-9]{1,12})\b|\b([A-Z][A-Z0-9]{0,11})\/(?:KRW|USDT|BTC)\b|(?:^|[^A-Za-z0-9$])([A-Z][A-Z0-9]{2,11})(?![A-Za-z0-9])/g;
    let m;
    while ((m = tre.exec(s))) {
      const explicit = m[1] || m[2] || m[3] || m[4], bare = m[5], sym = explicit || bare;
      if (!sym || !ent.by[sym]) continue;
      if (!explicit && TICK_STOP.has(sym)) continue;
      out.add(sym);
    }
    // (SYM, SYM2) lists in notices: "Investment Warning (DAWN, RFR, MARO)" / "(BICO, BMT, NIL, GWEI)"
    const lre = /\(([A-Z0-9]{2,12}(?:\s*,\s*[A-Z0-9]{2,12})+)\)/g;
    while ((m = lre.exec(s))) for (const t of m[1].split(/\s*,\s*/)) if (ent.by[t]) out.add(t);
    return Array.from(out).sort();
  }
  /* tickers in parentheses even if not in the entity index (event study on delisted / unlisted coins) */
  function parenTickers(text) {
    const out = new Set(); let m; const re = /\(([A-Z0-9]{2,12}(?:\s*,\s*[A-Z0-9]{2,12})*)\)/g;
    while ((m = re.exec(String(text || "")))) for (const t of m[1].split(/\s*,\s*/)) if (!/^(KRW|BTC|USDT|UTC|KST)$/.test(t) && !/^\d+$/.test(t)) out.add(t);
    return Array.from(out);
  }

  /* ---------------- event tagging ---------------- */
  const anyRe = (arr, s) => { for (const r of arr || []) if (r.test(s)) return true; return false; };
  function tagEvents(text) {
    const s = String(text || ""), out = [];
    for (const id of EVENT_IDS) {
      const E = EVENTS[id];
      if (!(anyRe(E.kre, s) || anyRe(E.ere, s))) continue;
      if (E.not && anyRe(E.not, s)) continue;
      const ev = { type: id, pol: E.pol, sev: E.sev, hl: E.hl, flags: {} };
      if (id === "warning" || id === "caution") {
        if (/해제|removal|removed|lift(ed)?|release[ds]?/i.test(s)) { ev.flags.lift = true; ev.pol = 0.4; ev.sev = 2; }
        else if (/연장|extension|extended/i.test(s)) { ev.flags.ext = true; ev.pol = E.pol * 0.6; }
      }
      if (id === "dw_halt" && /완료|재개|정상화|completed|resum|reopen/i.test(s)) { ev.flags.resolved = true; ev.pol = 0; ev.sev = 1; }
      if (id === "listing") {
        if (/KRW|원화/.test(s)) { ev.flags.krw = true; ev.sev = 3; }
        if (/(BTC|USDT)\s*마켓|(BTC|USDT)(,\s*USDT)?\s*Market\)/.test(s) && !/KRW|원화/.test(s)) { ev.pol = 0.4; }
      }
      if (id === "hack" && /(복구|회복|보전|보상|환수|restor|recover|backed again|reimburs|cover (all )?(user )?loss|returned|refund)/i.test(s)) { ev.flags.recovered = true; ev.pol = -0.3; ev.sev = 2; }
      if (id === "etf" && /(거부|연기|반려|철회|순유출|reject|delay|postpon|withdraw|denied|outflow)/i.test(s)) { ev.pol = -0.3; ev.flags.neg = true; }
      if (id === "regulation" && /(승인|허용|완화|approv|clarity|legaliz|greenlight)/i.test(s)) { ev.pol = 0.2; ev.flags.pos = true; }
      out.push(ev);
    }
    // a delisting or warning notice also says "trading support" - keep the stronger, drop listing if it slipped through
    if (out.some(e => e.type === "delisting")) return out.filter(e => e.type !== "listing");
    return out;
  }
  function exchangesIn(text) { const s = String(text || ""); return EXCHANGES.filter(x => x.re.test(s)).map(x => x.id); }
  function isHigh(ev) { return !!ev && ((HIGH[ev.type] && !ev.flags.lift && !ev.flags.resolved && !ev.flags.ext && !ev.flags.recovered) || (ev.type === "listing" && ev.flags.krw)); }

  /* lexicon stance: bullish / bearish / neutral / unclear, with a pseudo-confidence */
  function lexStance(text) {
    const s = String(text || ""); let b = 0, r = 0;
    for (const re of BULL.ko.concat(BULL.en)) if (re.test(s)) b++;
    for (const re of BEAR.ko.concat(BEAR.en)) if (re.test(s)) r++;
    if (!b && !r) return { label: "neutral", conf: 0.5, how: "lexicon" };
    if (b === r) return { label: "unclear", conf: 0.4, how: "lexicon" };
    return { label: b > r ? "bullish" : "bearish", conf: clip(0.5 + 0.15 * Math.abs(b - r), 0.5, 0.8), how: "lexicon" };
  }

  /* ---------------- dates ---------------- */
  const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  /* parseTime(s, assumeOffsetH): ISO with offset, RFC 822, "YYYY-MM-DD HH:MM[:SS]" (in assumeOffsetH, default KST +9),
     "YYYY-MM-DD" (midnight in assumeOffsetH), and humanised "Tue 2026-11-03 7:50 AM GMT (UTC+00:00)" / "2026-10-09 9:06 AM BST". */
  function parseTime(s, assumeOffsetH) {
    if (s == null) return null; if (typeof s === "number") return isFinite(s) ? s : null;
    s = String(s).trim(); const off = assumeOffsetH == null ? 9 : assumeOffsetH;
    let m = s.match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})\s*(AM|PM)\s*([A-Z]{2,4})?(?:\s*\(UTC([+-]\d{2}):?(\d{2})\))?/i);
    if (m) {
      let h = +m[4] % 12; if (/pm/i.test(m[6])) h += 12;
      let oh = null; if (m[8] != null) oh = +m[8] + Math.sign(+m[8] || 1) * (+m[9] / 60); else if (m[7]) oh = { GMT: 0, UTC: 0, BST: 1, KST: 9, EST: -5, EDT: -4, PST: -8, PDT: -7, CET: 1, CEST: 2 }[m[7].toUpperCase()];
      if (oh == null) oh = off;
      return Date.UTC(+m[1], +m[2] - 1, +m[3], h, +m[5]) - oh * HOUR;
    }
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { const t = Date.parse(s); return isFinite(t) ? t : null; }
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - off * HOUR;
    m = s.match(/(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{4}|GMT|UTC|Z)?/);
    if (m && MON[m[2].toLowerCase()] != null) {
      let oh = 0; if (m[7] && /^[+-]/.test(m[7])) oh = (m[7][0] === "-" ? -1 : 1) * (+m[7].slice(1, 3) + +m[7].slice(3) / 60);
      return Date.UTC(+m[3], MON[m[2].toLowerCase()], +m[1], +m[4], +m[5], +(m[6] || 0)) - oh * HOUR;
    }
    const t = Date.parse(s); return isFinite(t) ? t : null;
  }
  const iso = t => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");

  /* ---------------- parsers (plain strings in, items out) ---------------- */
  const decode = s => String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#039;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, " ").trim();
  const safeUrl = u => /^https?:\/\/[^\s"'<>]+$/i.test(String(u || "")) ? String(u) : "";
  function parseRSS(xml, src) {
    const out = [], s = String(xml || ""), re = /<item[\s>][\s\S]*?<\/item>/gi; let m;
    while ((m = re.exec(s))) {
      const b = m[0], g = tag => { const r = b.match(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">", "i")); return r ? r[1] : ""; };
      const title = decode(g("title")); let url = decode(g("link")); if (!url) { const l = b.match(/<link[^>]*href="([^"]+)"/i); url = l ? l[1] : ""; }
      const t = parseTime(decode(g("pubDate")) || decode(g("dc:date")) || decode(g("published")), 0);
      if (title) out.push({ src, title, text: decode(g("description")).slice(0, 400), url: safeUrl(url), t, tPrec: "min" });
    }
    return out;
  }
  function parseTg(html, handle) {
    const out = [], s = String(html || ""), re = /data-post="([^"\/]+)\/(\d+)"/g; let m; const idx = [];
    while ((m = re.exec(s))) idx.push({ i: m.index, ch: m[1], id: m[2] });
    for (let k = 0; k < idx.length; k++) {
      const blk = s.slice(idx[k].i, k + 1 < idx.length ? idx[k + 1].i : s.length);
      const tm = blk.match(/js-message_text[^>]*>([\s\S]*?)<\/div>/), dt = blk.match(/datetime="([^"]+)"/);
      const text = tm ? decode(tm[1].replace(/<br\s*\/?>/gi, " ")) : "";
      if (!text) continue;
      out.push({ src: "tg:" + (handle || idx[k].ch), title: text.slice(0, 160), text: text.slice(0, 600), url: "https://t.me/" + idx[k].ch + "/" + idx[k].id, t: dt ? parseTime(dt[1], 0) : null, tPrec: "min" });
    }
    return out;
  }
  function parseUpbitNotice(json) {
    const d = typeof json === "string" ? JSON.parse(json) : json, list = (d && d.data && d.data.notices) || [];
    return list.map(n => ({ src: "upbit_notice", title: String(n.title || ""), text: "", url: "https://upbit.com/service_center/notice?id=" + (+n.id || ""), t: parseTime(n.first_listed_at || n.listed_at, 9), tPrec: "sec", cat: n.category || "" }));
  }
  function parseBithumbNotice(json) {
    const list = typeof json === "string" ? JSON.parse(json) : json;
    return (Array.isArray(list) ? list : []).map(n => ({ src: "bithumb_notice", title: String(n.title || ""), text: "", url: safeUrl(n.pc_url), t: parseTime(n.published_at, 9), tPrec: "sec", cat: (n.categories || []).join(",") }));
  }
  function parseCoinone(html) {
    const out = [], s = String(html || ""), re = /href="\/info\/notice\/(\d+)"[^>]*>[\s\S]*?Category">([^<]*)<[\s\S]*?Title">([^<]*)<[\s\S]*?Date">([\d-]+)</g; let m;
    while ((m = re.exec(s))) out.push({ src: "coinone_notice", title: decode(m[3]), text: "", url: "https://coinone.co.kr/info/notice/" + m[1], t: parseTime(m[4], 9), tPrec: "day", cat: decode(m[2]) });
    return out;
  }

  /* ---------------- de-duplication ---------------- */
  function norm(s) { return String(s || "").toLowerCase().replace(/\[[^\]]*\]|\([^)]*속보[^)]*\)/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
  function grams(s) { const t = norm(s).replace(/\s+/g, ""), g = new Set(); for (let i = 0; i + 3 <= t.length; i++) g.add(t.slice(i, i + 3)); if (!g.size && t) g.add(t); return g; }
  function jaccard(a, b) { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); }
  /* dedupe(items, opts) -> clusters. Same URL, or 3-gram Jaccard >= thr within winH hours, joins a cluster.
     Each cluster: {id, t (earliest), title, url, srcs:[ids], fams:[families], items:[...]}. Input order does not matter. */
  function dedupe(items, opts) {
    opts = opts || {}; const thr = opts.thr || 0.55, win = (opts.winH || 48) * HOUR;
    const arr = (items || []).filter(x => x && x.title).slice().sort((a, b) => (a.t || 0) - (b.t || 0) || (a.src < b.src ? -1 : a.src > b.src ? 1 : 0) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
    const cl = [];
    for (const it of arr) {
      const g = grams(it.title + " " + (it.text || "").slice(0, 80)), tk = parenTickers(it.title).sort().join(","); let hit = null;
      for (let k = cl.length - 1; k >= 0; k--) {
        const c = cl[k]; if (it.t != null && c.t != null && it.t - c.tLast > win) continue;
        if (tk && c.tk && tk !== c.tk && !(it.url && c.urls.has(it.url))) continue;   // templated notices about different coins never merge
        if ((it.url && c.urls.has(it.url)) || jaccard(g, c.g) >= thr || jaccard(grams(it.title), c.gt) >= thr) { hit = c; break; }
      }
      if (!hit) { hit = { t: it.t, tLast: it.t || 0, title: it.title, url: it.url, g, gt: grams(it.title), tk, urls: new Set(), srcs: [], fams: [], items: [] }; cl.push(hit); }
      else if (!hit.tk && tk) hit.tk = tk;
      hit.items.push(it); if (it.url) hit.urls.add(it.url); hit.tLast = Math.max(hit.tLast, it.t || 0);
      if (hit.srcs.indexOf(it.src) < 0) hit.srcs.push(it.src);
      const f = source(it.src).fam; if (hit.fams.indexOf(f) < 0) hit.fams.push(f);
    }
    return cl.map(c => ({ id: hashId(c.title + "|" + (c.t || 0)), t: c.t, title: c.title, url: c.url, srcs: c.srcs, fams: c.fams, items: c.items }));
  }
  function hashId(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
  function confirmBoost(nFam) { return Math.min(2, 1 + 0.35 * Math.max(0, (nFam || 1) - 1)); }
  function decay(ageH, hl) { if (!(ageH >= 0)) ageH = 0; return Math.pow(0.5, ageH / Math.max(0.1, hl || 24)); }

  /* ---------------- enrich: clusters -> facts ----------------
     analyse(items, ent, opts) tags coins + events per cluster, attaches stance (Jev answers if given, else lexicon),
     and returns compact facts. opts.stance: map clusterTitle|sym -> {label, conf, about, how:"jev"} from the desk. */
  function analyse(items, ent, opts) {
    opts = opts || {}; const cls = dedupe(items, opts), facts = [];
    for (const c of cls) {
      const text = c.items.map(i => i.title + " " + (i.text || "")).join(" ");
      const coins = tagCoins(text, ent); if (!coins.length) continue;
      const events = tagEvents(c.items.map(i => i.title).join(" ") + " " + (c.items[0].text || "").slice(0, 300));
      const trust = Math.max.apply(null, c.srcs.map(s => source(s).trust));
      // an exchange-level incident (hack / halt at a venue) is weak evidence about each coin it names: damp it
      const venue = events.some(e => e.type === "hack" || e.type === "dw_halt") && (exchangesIn(text).length > 0 || /exchange|거래소/i.test(text)) && !c.srcs.some(s => source(s).kind === "exchange");
      const kind = c.srcs.map(s => source(s).kind).sort()[0];
      for (const sym of coins) {
        const key = c.id + "|" + sym, j = opts.stance && opts.stance[key];
        if (j && j.about != null && j.about < 0.3) continue;              // Jev: clearly not about this coin -> drop
        const st = j ? { label: j.label, conf: j.conf, how: "jev" } : (events.length ? { label: "neutral", conf: 0.5, how: "event" } : lexStance(text));
        if (!events.length && (st.label === "neutral" || st.label === "unclear")) continue; // nothing priced-in to say
        const tp = c.items[0].tPrec === "first seen" ? "seen" : c.items[0].tPrec === "day" ? "day" : undefined;
        facts.push({ id: key, sym, t: c.t, tp, title: c.title.slice(0, 180), url: c.url || "", srcs: c.srcs.slice(0, 6), fams: c.fams.length, trust: +(trust * (venue && coins.length !== 1 ? 0.35 : venue ? 0.6 : 1)).toFixed(2), kind,
          events: events.map(e => ({ type: e.type, pol: +e.pol.toFixed(2), sev: e.sev, hl: e.hl, flags: e.flags })), stance: st });
      }
    }
    return facts;
  }

  /* ---------------- scoring ---------------- */
  const SEVW = { 1: 0.5, 2: 1, 3: 1.5 };
  const STANCE_POL = { bullish: 0.6, bearish: -0.6, neutral: 0, unclear: 0 };
  /* factWeight: what one fact contributes now. Events: polarity x severity x trust x confirmation x decay(half-life).
     Stance-only posts: +-0.6 x confidence x trust x confirmation x decay(6 h). Future-dated facts (clock skew) count as age 0. */
  function factContrib(f, now) {
    const ageH = Math.max(0, (now - (f.t || now)) / HOUR), boost = confirmBoost(f.fams);
    let v = 0, w = 0, top = null;
    // Jev's read of the post tempers the lexicon's event polarity: agreeing 1.0, unclear 0.75, neutral 0.5, opposite 0.25
    const js = f.stance && f.stance.how === "jev" ? f.stance.label : null;
    const jf = pol => !js ? 1 : js === "unclear" ? 0.75 : js === "neutral" ? 0.5 : (STANCE_POL[js] > 0) === (pol > 0) ? 1 : 0.25;
    for (const e of f.events || []) { const x = e.pol * (SEVW[e.sev] || 1) * f.trust * boost * decay(ageH, e.hl) * jf(e.pol); if (!top || Math.abs(x) > Math.abs(v)) top = e.type; v += x; w += Math.abs(x); }
    if (!(f.events || []).length && f.stance) { const x = (STANCE_POL[f.stance.label] || 0) * (f.stance.conf || 0.5) * f.trust * boost * decay(ageH, 6); v += x; w += Math.abs(x); top = "social"; }
    return { v, w, ageH, top };
  }
  /* score(facts, sym, now, extra) -> verdict. extra: optional market facts [{txt, v}] (funding / OI) added at face value. */
  function score(facts, sym, now, extra) {
    const mine = (facts || []).filter(f => f.sym === sym && (f.t == null || f.t <= now + 5 * 60e3));
    let raw = 0, gross = 0; const drivers = [];
    for (const f of mine) {
      const c = factContrib(f, now); if (c.w < 0.01) continue; raw += c.v; gross += c.w;
      drivers.push({ txt: f.title, v: +c.v.toFixed(3), ageH: +c.ageH.toFixed(2), tp: f.tp, url: f.url, srcs: f.srcs, fams: f.fams, type: c.top, events: (f.events || []).map(e => e.type + (e.flags && e.flags.krw ? ":krw" : "") + (e.flags && e.flags.lift ? ":lift" : "") + (e.flags && e.flags.resolved ? ":done" : "")), stance: f.stance ? f.stance.label + (f.stance.how ? "/" + f.stance.how : "") : "", high: (f.events || []).some(isHigh) && c.ageH < 24 });
    }
    for (const x of extra || []) { raw += x.v; gross += Math.abs(x.v); drivers.push({ txt: x.txt, v: +x.v.toFixed(3), ageH: 0, url: x.url || "", srcs: [x.src || "market"], fams: 1, type: x.type || "market", events: [], stance: "", high: false }); }
    drivers.sort((a, b) => Math.abs(b.v) - Math.abs(a.v) || (a.txt < b.txt ? -1 : 1));
    const s = Math.tanh(raw / (1.5 + 0.25 * gross)), rating = !drivers.length ? "no news" : s >= 0.25 ? "bullish" : s <= -0.25 ? "bearish" : "neutral";
    const pUp = +(0.5 + 0.2 * s).toFixed(4);
    return { sym, s: +s.toFixed(4), raw: +raw.toFixed(4), rating, p: { h1: pUp, h4: pUp, h24: pUp }, n: drivers.length, high: drivers.filter(d => d.high).map(d => d.type + ": " + d.txt.slice(0, 80)), drivers: drivers.slice(0, 8), types: Array.from(new Set(drivers.map(d => d.type))).sort() };
  }

  /* ---------------- settle-and-reflect memory ---------------- */
  const HZ = { h1: HOUR, h4: 4 * HOUR, h24: 24 * HOUR };
  /* priceAfter(series, t, tolMs): first sample [ts, px] with ts >= t and ts <= t + tol. Never a sample before t. */
  function priceAfter(series, t, tolMs) {
    let best = null;
    for (const p of series || []) { if (p[0] >= t && p[0] <= t + tolMs && (!best || p[0] < best[0])) best = p; }
    return best;
  }
  /* settle(entry, series, now): fills entry.out[h] = {ret, y, at} once now >= t + h. A missing price within the tolerance
     (max(15 min, h/8): 15 min, 30 min, 3 h) after the horizon censors it ("miss") instead of guessing. */
  function settle(entry, series, now) {
    entry.out = entry.out || {};
    for (const h in HZ) {
      if (entry.out[h]) continue;
      const due = entry.t + HZ[h]; if (now < due) continue;
      const tol = Math.max(15 * 60e3, HZ[h] / 8), p = priceAfter(series, due, tol);
      if (p && entry.px > 0) { const ret = p[1] / entry.px - 1; entry.out[h] = { ret: +ret.toFixed(6), y: ret > 0 ? 1 : 0, at: p[0] }; }
      else if (now > due + tol) entry.out[h] = { miss: true };
    }
    return entry;
  }
  /* brierGate(log, h): expanding base rate (only entries settled before each entry's own time), Brier of the model p vs
     that base rate, and a normal-approximation 95% CI on the mean improvement. proven only if n >= 30 and CI low > 0. */
  function brierGate(log, h) {
    h = h || "h4";
    const done = (log || []).filter(e => e.out && e.out[h] && !e.out[h].miss && e.p && e.p[h] != null).slice().sort((a, b) => a.t - b.t);
    let ys = 0, ny = 0; const d = []; let bm = 0, bb = 0;
    for (const e of done) {
      const known = done.filter(x => x.t + HZ[h] <= e.t);                 // settled before this verdict was made
      ny = known.length; ys = known.reduce((s, x) => s + x.out[h].y, 0);
      const p0 = ny >= 10 ? (ys + 1) / (ny + 2) : 0.5, y = e.out[h].y, pm = e.p[h];
      const di = (p0 - y) ** 2 - (pm - y) ** 2; d.push(di); bm += (pm - y) ** 2; bb += (p0 - y) ** 2;
    }
    const n = d.length; if (!n) return { h, n: 0, proven: false, why: "no settled verdicts yet" };
    const mu = d.reduce((s, x) => s + x, 0) / n, sd = Math.sqrt(d.reduce((s, x) => s + (x - mu) ** 2, 0) / Math.max(1, n - 1)), se = sd / Math.sqrt(n);
    const lo = mu - 1.96 * se, hi = mu + 1.96 * se, proven = n >= 30 && lo > 0;
    return { h, n, brier: +(bm / n).toFixed(4), base: +(bb / n).toFixed(4), skill: +mu.toFixed(5), lo: +lo.toFixed(5), hi: +hi.toFixed(5), proven,
      why: proven ? "OOS Brier beats the base rate (95% CI above 0)" : n < 30 ? "unproven: " + n + " of 30 settled verdicts needed" : "unproven: Brier improvement CI includes 0" };
  }
  /* scorecard + reflection: deterministic text on which event types / sources were right (direction of s vs return sign) */
  function scorecard(log, h) {
    h = h || "h4"; const by = { rating: {}, type: {}, src: {} };
    const add = (tbl, k, e) => { const r = tbl[k] || (tbl[k] = { n: 0, hit: 0, sumRet: 0, rets: [] }); const o = e.out[h], dir = e.s > 0 ? 1 : e.s < 0 ? -1 : 0; r.n++; r.sumRet += o.ret; r.rets.push(o.ret); if (dir && Math.sign(o.ret) === dir) r.hit++; };
    const done = (log || []).filter(e => e.out && e.out[h] && !e.out[h].miss);
    for (const e of done) { add(by.rating, e.rating, e); for (const t of e.types || []) add(by.type, t, e); for (const s of e.srcs || []) add(by.src, s, e); }
    const fin = tbl => Object.keys(tbl).sort().map(k => { const r = tbl[k], m = r.sumRet / r.n, sd = Math.sqrt(r.rets.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, r.n - 1)); return { k, n: r.n, hit: r.n ? +(r.hit / r.n).toFixed(3) : null, mean: +m.toFixed(5), ci: r.n > 1 ? [+(m - 1.96 * sd / Math.sqrt(r.n)).toFixed(5), +(m + 1.96 * sd / Math.sqrt(r.n)).toFixed(5)] : null }; });
    const out = { h, n: done.length, rating: fin(by.rating), type: fin(by.type), src: fin(by.src) };
    out.reflection = reflect(out);
    return out;
  }
  function reflect(sc) {
    if (!sc.n) return "No settled Deep Read verdicts yet - nothing to reflect on.";
    const ok = sc.type.filter(r => r.n >= 3).sort((a, b) => b.hit - a.hit || b.n - a.n), src = sc.src.filter(r => r.n >= 3).sort((a, b) => b.hit - a.hit || b.n - a.n);
    const parts = ["Settled " + sc.n + " verdicts at " + sc.h + "."];
    if (ok.length) parts.push("Most often right: " + ok.slice(0, 2).map(r => r.k + " " + Math.round(r.hit * 100) + "% of " + r.n).join(", ") + ". Least: " + ok.slice(-1).map(r => r.k + " " + Math.round(r.hit * 100) + "% of " + r.n).join(", ") + ".");
    else parts.push("No event type has 3+ settled verdicts yet.");
    if (src.length) parts.push("Sources: best " + src[0].k + " (" + Math.round(src[0].hit * 100) + "% of " + src[0].n + "), worst " + src[src.length - 1].k + " (" + Math.round(src[src.length - 1].hit * 100) + "% of " + src[src.length - 1].n + ").");
    parts.push("Small samples - treat as anecdotes until n is large.");
    return parts.join(" ");
  }

  /* ---------------- deep_read.json: build + validate (import) ---------------- */
  function buildFile(facts, now, meta) {
    const syms = Array.from(new Set(facts.map(f => f.sym))).sort(), coins = {};
    for (const s of syms) { const v = score(facts, s, now); coins[s] = { s: v.s, rating: v.rating, n: v.n, high: v.high, types: v.types }; }
    return Object.assign({ schema: SCHEMA, ver: VER, generated: iso(now), generatedMs: now, coins, facts }, meta || {});
  }
  /* validateFile(obj, now): returns {ok, why, file}. Drops malformed facts, unsafe URLs and absurd numbers; never throws. */
  function validateFile(o, now) {
    try {
      if (typeof o === "string") o = JSON.parse(o);
      if (!o || o.schema !== SCHEMA) return { ok: false, why: "not a Kimchi Capital deep_read.json (schema " + (o && o.schema) + ")" };
      const g = parseTime(o.generated, 0); if (!g) return { ok: false, why: "missing generated time" };
      const facts = (Array.isArray(o.facts) ? o.facts : []).filter(f => f && /^[A-Z0-9]{1,12}$/.test(f.sym) && typeof f.title === "string" && isFinite(f.trust) && f.trust >= 0 && f.trust <= 1).slice(0, 3000).map(f => ({
        id: String(f.id || "").slice(0, 80), sym: f.sym, t: isFinite(f.t) ? +f.t : null, tp: f.tp === "seen" || f.tp === "day" ? f.tp : undefined, title: f.title.slice(0, 200), url: safeUrl(f.url), srcs: (f.srcs || []).map(String).slice(0, 6), fams: clip(+f.fams || 1, 1, 10), trust: +f.trust, kind: String(f.kind || ""),
        events: (f.events || []).filter(e => e && EVENTS[e.type]).map(e => ({ type: e.type, pol: clip(+e.pol || 0, -1, 1), sev: clip(+e.sev || 1, 1, 3), hl: clip(+e.hl || 24, 0.5, 720), flags: e.flags && typeof e.flags === "object" ? { lift: !!e.flags.lift, resolved: !!e.flags.resolved, krw: !!e.flags.krw, ext: !!e.flags.ext, recovered: !!e.flags.recovered } : {} })),
        stance: f.stance && STANCE_POL[f.stance.label] != null ? { label: f.stance.label, conf: clip(+f.stance.conf || 0.5, 0, 1), how: String(f.stance.how || "") } : null }));
      const ageH = now ? (now - g) / HOUR : 0;
      return { ok: true, why: "", file: { schema: SCHEMA, generated: iso(g), generatedMs: g, ageH: +ageH.toFixed(2), stale: ageH > 6, jev: o.jev || null, feeds: Array.isArray(o.feeds) ? o.feeds.slice(0, 60) : [], study: o.study || null, facts } };
    } catch (e) { return { ok: false, why: "unreadable JSON: " + (e.message || e) }; }
  }

  return { VER, SCHEMA, HOUR, EXCHANGES, EVENTS, EVENT_IDS, SOURCES, TG_CHANNELS, FEEDS, ALIASES, source, buildEntities, tagCoins, stripMarkets, parenTickers, tagEvents, exchangesIn, isHigh, lexStance,
    parseTime, iso, parseRSS, parseTg, parseUpbitNotice, parseBithumbNotice, parseCoinone, decode, safeUrl, norm, dedupe, jaccard, grams, confirmBoost, decay, analyse, factContrib, score,
    HZ, priceAfter, settle, brierGate, scorecard, reflect, buildFile, validateFile, hashId };
});
