// OpenCode Model Router (display ad) - per-agent primary/secondary/tertiary model routing
// OpenCode 2.6.x (V2 plugin API) uyumlu:
//  1) Zincir girisi { providerID, id, variant? }; dedup anahtari providerID/id/variant.
//  2) Ajan kesfi: ctx.agent.list() ({location,data}) -> id + model; list yoksa senkron transform capture.
//     Elemanlar Agent.Info objesidir (id, model:{providerID,id,variant?}). Bilinen grup sabit sirada,
//     bilinmeyenler alfabetik.
//  3) Katalog: ctx.model.list() ({location,data}); ctx.catalog kaldirildi. Transform callback'leri SENKRON.
//  4) hasOhMy: oh-my plugin'i ctx.plugin.list()'te aktif VEYA oh-my config dosyasi var.
//  5) `/model-router` komutu: execute({sessionID,prompt,delivery}) -> ctx.session.prompt({sessionID,text,delivery})
//     ile question akisi TALIMATI gonderilir; sonuc state dosyasina yazilir.
//  6) Apply: oh-my varsa agents.<ajan>.model dizisi (oh-my failover'u icin) + host opencode.jsonc
//     agents/agent model alanlari + runtime ctx.agent.transform ile TUM ajanlara (alt/gizli/custom dahil)
//     primary model atanir.
//  7) Fallback: oh-my plugin'i aktifse ve oh-my config'inde o ajan icin zincir varsa oh-my'nin kendi
//     failover'u yonetir (router susar). Diger tum ajanlar icin router retry hook'u state zincirini okur,
//     ctx.session.switchModel ile sirali modele gecirir ve event.decision = { retry: true, delay: 0 } yazar.
//  Katalog disi model/provider adi hardcode YOK; liste her zaman ctx'ten. `setup` async, dispose senkron.

// State dosyasi formati: { version: 1, updatedAt, chains: { <ajan>: {
//   primary: { providerID, id, variant? }, secondary: { ... }, tertiary: { ... } | null } } }
// State yolu: C:\Users\Hb\.config\opencode\model-router.json

// Bilinen ajan grubu: sabit sira. Katalogdan gelmeyen adlar alfabetik "diger" kovasina duser.
const KNOWN_ORDER = [
  "orchestrator",
  "explorer",
  "librarian",
  "oracle",
  "designer",
  "fixer",
  "observer",
  "council",
  "councillor",
];

const STATE_PATH = "C:\\Users\\Hb\\.config\\opencode\\model-router.json";

// OpenCode 2.6.x istemci/plugin API'leri listeleri { location, data: [...] } zarfinda dondurur;
// duz dizi donduren eski mock/uyarlayicilar icin de calisir.
const veriDizisi = (ham) =>
  Array.isArray(ham) ? ham : ham != null && Array.isArray(ham.data) ? ham.data : [];

// JSONC (yorum + sondaki virgul) -> JSON. String icerigine dokunmaz; parse edilemezse null.
// oh-my-opencode-slim.jsonc gibi yorumlu config'leri okumak/yazmak icin kullanilir.
const jsoncTemizle = (ham) => {
  if (typeof ham !== "string") return "";
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < ham.length; i++) {
    const c = ham[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && ham[i + 1] === "/") {
      i += 2;
      while (i < ham.length && ham[i] !== "\n" && ham[i] !== "\r") i++;
      if (i < ham.length) out += ham[i];
      continue;
    }
    if (c === "/" && ham[i + 1] === "*") {
      i += 2;
      while (i < ham.length && !(ham[i] === "*" && ham[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  let out2 = "";
  inStr = false;
  esc = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (inStr) {
      out2 += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out2 += c; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    out2 += c;
  }
  return out2;
};
const jsoncCozumle = (ham) => {
  try {
    const j = JSON.parse(jsoncTemizle(ham));
    return j != null && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
};

// Model listesi normalize: array ya da {data:[...]}; elemanlardan providerID + (id|modelID).
const modelNormalize = (ham) => {
  const dizi = veriDizisi(ham);
  const out = [];
  for (const m of dizi) {
    try {
      const pid = m?.providerID ?? m?.provider ?? null;
      const mid = m?.id ?? m?.modelID ?? null;
      if (typeof pid === "string" && pid.length > 0 && typeof mid === "string" && mid.length > 0) {
        const rec = { providerID: pid, id: mid };
        if (typeof m?.name === "string" && m.name.length > 0) rec.name = m.name;
        // OpenCode seçici visible() kuralı için: release zamanı + enabled/status bayrakları.
        try {
          const rl = m?.time?.released ?? m?.released;
          if (typeof rl === "number" && Number.isFinite(rl)) rec.released = rl;
          else if (typeof rl === "string" && rl.length > 0) {
            const t = Date.parse(rl);
            if (Number.isFinite(t)) rec.released = t;
          }
        } catch {}
        try { if (typeof m?.enabled === "boolean") rec.enabled = m.enabled; } catch {}
        try { if (typeof m?.status === "string" && m.status.length > 0) rec.status = m.status; } catch {}
        out.push(rec);
      }
    } catch {}
  }
  return out;
};

// Web sunucusu tum setup cagrilari arasinda PAYLASILIR (refcount) ve globalThis uzerinde
// tutulur; boylece modul yeniden import edilse bile ayni kayit gorulur.
// Neden: OpenCode plugini yeniden yuklerken yeni setup, eski instance dispose edilmeden
// calisir. Tek-instance kodu EADDRINUSE alip sessizce vazgeciyor, ardindan eski instance
// portu kapatiyor ve arayuz oluyordu (log: 463 basarili bind / 2494 EADDRINUSE).
const PAYLASIM_ANAHTARI = Symbol.for("opencode.model-router.web-server");
const PAYLASIM = (() => {
  try {
    if (globalThis[PAYLASIM_ANAHTARI] == null) {
      globalThis[PAYLASIM_ANAHTARI] = { sunucu: null, baglanti: "", port: 0, sahip: 0, isleyiciler: [], logSatir: null };
    }
    return globalThis[PAYLASIM_ANAHTARI];
  } catch {
    return { sunucu: null, baglanti: "", port: 0, sahip: 0, isleyiciler: [], logSatir: null };
  }
})();

async function setup(ctx) {
  console.log("[model-router] v2 setup invoked");

  // Her registration'in disposer'i burada toplanir; setup'un dondurdugu dispose hepsini calistirir.
  // track(): promise degil Registration/dispose-fn kabul eder — `await` sonrasi donen `reg` objesinde
  // `dispose` varsa `() => reg.dispose()` kaydedilir, fonksiyon ise aynen kaydedilir.
  const disposers = [];
  const track = (reg) => {
    if (typeof reg === "function") disposers.push(reg);
    else if (reg != null && typeof reg.dispose === "function")
      disposers.push(() => {
        const r = reg.dispose();
        if (r != null && typeof r.catch === "function")
          r.catch((err) => console.log("[model-router] dispose error", err?.message ?? err));
      });
  };

  // State yolu: sabit varsayilan; test override: MODEL_ROUTER_STATE_PATH.
  const stateYolu = (() => {
    try {
      const p = process.env.MODEL_ROUTER_STATE_PATH;
      if (typeof p === "string" && p.length > 0) return p;
    } catch {}
    return STATE_PATH;
  })();

  // Karar 1 — zincir girisi { providerID, id, variant? }; dedup anahtari providerID/id/variant.
  const chainKey = (e) =>
    `${e?.providerID ?? ""}/${e?.id ?? ""}${e?.variant ? `#${e.variant}` : ""}`;
  const dedupChain = (list) => {
    const seen = new Set();
    const out = [];
    for (const e of list ?? []) {
      const k = chainKey(e);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
    return out;
  };

  // Karar 2 — ajan kesfi: OpenCode 2.6.x `ctx.agent.list()` ({location,data}) birincil yol.
  // Geriye uyum: list yoksa senkron transform capture (`draft.list()` dogrudan dizi doner).
  const listAgentRecords = async () => {
    try {
      if (typeof ctx.agent?.list === "function") {
        const ham = await ctx.agent.list();
        return veriDizisi(ham).filter((a) => a != null);
      }
    } catch (err) {
      console.log("[model-router] agent list failed", err?.message ?? err);
    }
    try {
      if (typeof ctx.agent?.transform === "function") {
        let listed = [];
        await ctx.agent.transform((draft) => {
          const l = typeof draft?.list === "function" ? draft.list() : [];
          listed = Array.isArray(l) ? [...l] : [];
        });
        return listed.filter((a) => a != null);
      }
    } catch (err) {
      console.log("[model-router] agent list failed", err?.message ?? err);
    }
    return [];
  };
  const listAgents = async () =>
    (await listAgentRecords())
      .map((a) => (typeof a === "string" ? a : a?.id))
      .filter((n) => typeof n === "string" && n.length > 0);

  // Karar 2 — siralama: bilinenler sabit sirada, bilinmeyenler alfabetik.
  const sortAgents = (names) => {
    const rank = new Map(KNOWN_ORDER.map((n, i) => [n, i]));
    return [...names].sort((a, b) => {
      const ra = rank.has(a.toLowerCase()) ? rank.get(a.toLowerCase()) : Infinity;
      const rb = rank.has(b.toLowerCase()) ? rank.get(b.toLowerCase()) : Infinity;
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b);
    });
  };

  // Karar 3 — hasOhMy tespiti: ctx.plugin.list() (aktif plugin) + config dosyasi varligi.
  // Env override (test edilebilirlik): MODEL_ROUTER_OHMY_PATH.
  // Prod sirasi: ~/.config/opencode/oh-my-opencode-slim.json, sonra .jsonc.
  // Tum dosya erisimleri dinamik import + guard'li; tespit asla setup'u devirmez.
  const evDizini = () => {
    try {
      return process.env.USERPROFILE || process.env.HOME || "";
    } catch {
      return "";
    }
  };
  const ohmyAdaylar = () => {
    const out = [];
    try {
      const p = process.env.MODEL_ROUTER_OHMY_PATH;
      if (typeof p === "string" && p.length > 0) out.push(p);
    } catch {}
    try {
      const b = evDizini();
      if (b) {
        out.push(`${b}/.config/opencode/oh-my-opencode-slim.json`);
        out.push(`${b}/.config/opencode/oh-my-opencode-slim.jsonc`);
      }
    } catch {}
    return out;
  };
  const ohmyCozumle = async () => {
    const adaylar = ohmyAdaylar();
    try {
      const fs = await import("node:fs/promises");
      for (const p of adaylar) {
        try {
          await fs.access(p);
          return { path: p, exists: true };
        } catch {}
      }
    } catch {}
    return { path: adaylar[0] || "", exists: false };
  };
  // oh-my plugin'inin GERCEKTEN yuklu olup olmadigi (ctx.plugin.list -> 2.6.x).
  // Dosya varligi tek basina yetmez: plugin devre disiysa fallback'i router kendisi yurutmeli.
  const ohmyPluginAktif = async () => {
    try {
      if (typeof ctx.plugin?.list === "function") {
        const ham = await ctx.plugin.list();
        const arr = veriDizisi(ham);
        return arr.some((p) => {
          const id = String(p?.id ?? "").toLowerCase();
          const hedef = String(p?.source?.target ?? "").toLowerCase();
          return id === "oh-my-opencode-slim" || hedef === "oh-my-opencode-slim";
        });
      }
    } catch {}
    return false;
  };
  const probeOhMy = async () => {
    const signals = [];
    try {
      if (ctx?.ohMy != null || ctx?.["oh-my"] != null) signals.push("ctx oh-my key");
    } catch {
      // probe asla setup'u devirmez
    }
    try {
      if (await ohmyPluginAktif()) signals.push("oh-my plugin");
    } catch {
      // probe asla setup'u devirmez
    }
    try {
      const o = await ohmyCozumle();
      if (o.exists) signals.push("oh-my file");
    } catch {
      // probe asla setup'u devirmez
    }
    return { hasOhMy: signals.length > 0, signals };
  };

  // Katalog = OpenCode'un aktif model listesi (ctx.model.list); filtre asagida execute aninda uygulanir.
  // OpenCode 2.6.x: ctx.catalog kaldirildi; ctx.provider.list + ctx.model.list kullanilir.
  // Filtre: SADECE enabled modeller listelenir (/models secicisiyle ayni kural).
  //   - provider kaydi `disabled === true` ise o provider ATLANIR (devre-disi sayacina).
  //   - model `info?.enabled !== true` ise ATLANIR (kapali sayacina; status'e bakilmaz).
  // Faz-3 — katalog + baglanti + gorunurluk (ayarlar > modeller ekranini aynen yansitir).
  // Katalog HAM toplanir (eleme yok); eleme execute aninda uygulanir cunku korumali
  // saglayicilar (mevcut atamalar + state zincirleri) ancak orada bilinir.
  // Tum kaynaklar guard'li + fail-open; sirlar (token/deger) ASLA okunmaz ve loglanmaz.
  const ENV_SAGLAYICI = { OPENROUTER_API_KEY: "openrouter", DEEPSEEK_API_KEY: "deepseek", ANTHROPIC_API_KEY: "anthropic", OPENAI_API_KEY: "openai", GEMINI_API_KEY: "gemini", GOOGLE_GENERATIVE_AI_API_KEY: "gemini", GROQ_API_KEY: "groq", MISTRAL_API_KEY: "mistral", XAI_API_KEY: "xai", CEREBRAS_API_KEY: "cerebras", COHERE_API_KEY: "cohere" };
  const evKlasoru = (() => { try { return process.env.USERPROFILE || process.env.HOME || ""; } catch { return ""; } })();
  const dosyaOku = async (yol) => { try { const fs = await import("node:fs/promises"); return await fs.readFile(yol, "utf8"); } catch { return null; } };
  const sqliteSorgu = async (dbYolu, sql) => {
    try {
      try {
        const { Database } = await import("bun:sqlite");
        const db = new Database(dbYolu, { readonly: true });
        try { return db.query(sql).all(); } finally { try { db.close(); } catch {} }
      } catch {}
      try {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(dbYolu);
        try { return db.prepare(sql).all(); } finally { try { db.close(); } catch {} }
      } catch {}
    } catch {}
    return null;
  };
  // Gorunurluk deposu okuma: state(name,key,value) semasi (Desktop drafts.sqlite:
  // name='opencode.global.dat', key='model'). Tablo adi sabitlenmez — name/key/value
  // kolonlu tablolar kesfedilir; bulunamazsa eski tek-sutun aramaya dusulur.
  const sqliteModelDeger = async (dbYolu) => {
    try {
      const tablolar = await sqliteSorgu(dbYolu, "SELECT name FROM sqlite_master WHERE type='table'");
      if (Array.isArray(tablolar)) {
        for (const satir of tablolar) {
          const tablo = (satir && (satir.name ?? satir.tbl_name)) || null;
          if (typeof tablo !== "string" || tablo.startsWith("sqlite_")) continue;
          const gT = tablo.replace(/"/g, "");
          let kolonlar = [];
          try {
            const bilgi = await sqliteSorgu(dbYolu, `PRAGMA table_info("${gT}")`);
            if (Array.isArray(bilgi)) kolonlar = bilgi.map((k) => k?.name).filter((k) => typeof k === "string");
          } catch { continue; }
          const alt = kolonlar.map((k) => k.toLowerCase());
          const adKolon = kolonlar[alt.indexOf("name")] ?? null;
          const anahtarKolon = kolonlar[alt.indexOf("key")] ?? null;
          const degerKolon = kolonlar[alt.indexOf("value")] ?? null;
          if (adKolon && anahtarKolon && degerKolon) {
            try {
              const kayitlar = await sqliteSorgu(dbYolu, `SELECT "${degerKolon.replace(/"/g, "")}" AS v FROM "${gT}" WHERE "${adKolon.replace(/"/g, "")}" = 'opencode.global.dat' AND "${anahtarKolon.replace(/"/g, "")}" = 'model' LIMIT 3`);
              if (Array.isArray(kayitlar)) for (const k of kayitlar) {
                if (typeof k?.v === "string" && k.v.length > 0) return k.v;
              }
            } catch {}
          }
        }
      }
      const eski = await sqliteDegerBul(dbYolu, "opencode.global.datmodel");
      if (typeof eski === "string") return eski;
    } catch {}
    return null;
  };
  const sqliteDegerBul = async (dbYolu, anahtar) => {
    const gAnahtar = String(anahtar).replace(/'/g, "''");
    try {
      const tablolar = await sqliteSorgu(dbYolu, "SELECT name FROM sqlite_master WHERE type='table'");
      if (!Array.isArray(tablolar)) return null;
      for (const satir of tablolar) {
        const tablo = (satir && (satir.name ?? satir.tbl_name)) || null;
        if (typeof tablo !== "string" || tablo.startsWith("sqlite_")) continue;
        const gTablo = tablo.replace(/"/g, "");
        let kolonlar = [];
        try {
          const bilgi = await sqliteSorgu(dbYolu, `PRAGMA table_info("${gTablo}")`);
          if (Array.isArray(bilgi)) kolonlar = bilgi.map((k) => k?.name).filter((k) => typeof k === "string");
        } catch { continue; }
        for (const kolon of kolonlar) {
          const gKolon = String(kolon).replace(/"/g, "");
          let kayitlar = null;
          try { kayitlar = await sqliteSorgu(dbYolu, `SELECT * FROM "${gTablo}" WHERE "${gKolon}" = '${gAnahtar}' LIMIT 5`); } catch { continue; }
          if (!Array.isArray(kayitlar) || kayitlar.length === 0) continue;
          for (const kayit of kayitlar) {
            let enUzun = null;
            for (const k of Object.keys(kayit)) {
              const v = kayit[k];
              if (typeof v === "string" && v !== anahtar && (enUzun == null || v.length > enUzun.length)) enUzun = v;
            }
            if (enUzun != null) return enUzun;
          }
        }
      }
    } catch {}
    return null;
  };
  // Bagli saglayici kumesi (null = tespit edilemedi, saglayici filtresi uygulanmaz).
  let bagliKume = null;
  try {
    const kume = new Set();
    try {
      const ham = evKlasoru ? await dosyaOku(`${evKlasoru}/.local/share/opencode/auth.json`) : null;
      if (ham != null) { const j = JSON.parse(ham); if (j && typeof j === "object") for (const k of Object.keys(j)) kume.add(String(k).toLowerCase()); }
    } catch {}
    try {
      // OpenCode 2.6.x: ctx.config yok; aktif/bağlı provider'lar ctx.provider.list() ile gelir.
      if (typeof ctx?.provider?.list === "function") {
        const pr = await ctx.provider.list();
        for (const p of veriDizisi(pr)) {
          const pid = p?.id ?? p?.providerID;
          if (typeof pid === "string" && pid.length > 0) kume.add(pid.toLowerCase());
        }
      }
    } catch {}
    try {
      for (const [envAd, pid] of Object.entries(ENV_SAGLAYICI)) {
        let v = null;
        try { v = process.env[envAd]; } catch {}
        if (typeof v === "string" && v.length > 0) kume.add(pid);
      }
    } catch {}
    try {
      const dbYolu = evKlasoru ? `${evKlasoru}/.local/share/opencode/opencode.db` : null;
      if (dbYolu) {
        const tablolar = await sqliteSorgu(dbYolu, "SELECT name FROM sqlite_master WHERE type='table'");
        const cred = Array.isArray(tablolar) ? tablolar.map((t) => t?.name).find((n) => typeof n === "string" && /credential/i.test(n)) : null;
        if (cred) {
          const gT = String(cred).replace(/"/g, "");
          let kolonlar = [];
          try { const b = await sqliteSorgu(dbYolu, `PRAGMA table_info("${gT}")`); if (Array.isArray(b)) kolonlar = b.map((k) => k?.name).filter((k) => typeof k === "string"); } catch {}
          const kimlik = kolonlar.filter((k) => /provider|type|kind|slug|service|integration/i.test(k) && !/token|secret|key|auth|data|value|payload|password/i.test(k));
          for (const kolon of kimlik.slice(0, 4)) {
            try {
              const satirlar = await sqliteSorgu(dbYolu, `SELECT DISTINCT "${String(kolon).replace(/"/g, "")}" AS v FROM "${gT}" LIMIT 50`);
              if (Array.isArray(satirlar)) for (const s of satirlar) { const v = s?.v; if (typeof v === "string" && v.length > 0 && v.length < 64) kume.add(v.toLowerCase()); }
            } catch {}
          }
        }
      }
    } catch {}
    if (kume.size > 0) bagliKume = kume;
  } catch {}
  // Gizli model kumesi — ayarlar > modeller ekrani ("pid/mid" anahtarlari, null = okunamadi).
  // gizliKumeOku: HER cagrida drafts.sqlite'i taze okur (setup aninda donmaz); ayarlar >
  // modeller ekranindaki gizle/goster degisiklikleri yeniden baslatmadan yansir.
  // gorunurlukKayitlariOku: drafts.sqlite'taki tam user[] kayitlarini (show/hide girdileri)
  // dondurur; OpenCode'un kendi visible() kurali (packages/app/src/context/models.tsx) bu
  // girdileri + model release tarihini birlikte kullanir.
  const gorunurlukKayitlariOku = async () => {
    try {
      const appData = (() => { try { return process.env.APPDATA || ""; } catch { return ""; } })();
      const adaylar = [];
      if (appData) adaylar.push(`${appData}/ai.opencode.desktop/drafts.sqlite`);
      if (evKlasoru) {
        adaylar.push(`${evKlasoru}/Library/Application Support/ai.opencode.desktop/drafts.sqlite`);
        adaylar.push(`${evKlasoru}/.config/ai.opencode.desktop/drafts.sqlite`);
      }
      for (const dbYolu of adaylar) {
        let ham = null;
        try { ham = await sqliteModelDeger(dbYolu); } catch {}
        if (typeof ham !== "string") continue;
        try {
          const j = JSON.parse(ham);
          if (Array.isArray(j?.user) && j.user.length > 0) return j.user;
        } catch { continue; }
      }
    } catch {}
    return null;
  };
  const gizliKumeOku = async () => {
    const kayitlar = await gorunurlukKayitlariOku();
    if (!Array.isArray(kayitlar)) return null;
    const kume = new Set();
    for (const k of kayitlar) {
      if (k?.visibility === "hide" && typeof k?.providerID === "string" && typeof k?.modelID === "string") {
        kume.add(`${k.providerID.toLowerCase()}/${k.modelID.replace(/^~/, "").toLowerCase()}`);
      }
    }
    return kume;
  };
  // Setup ani snapshot: yalnizca boot log + taze okuma bir nedenden basarisiz olursa
  // (`katalogGorunur` icindeki geri donus icin) kullanilir.
  let gizliKume = null;
  try { gizliKume = await gizliKumeOku(); } catch {}
  // Ham katalog (elemesiz; ad + bayraklarla birlikte tutulur).
  // OpenCode 2.6.x: ctx.catalog kaldirildi -> aktif modeller ctx.model.list() ({location,data}).
  // Her komut çağrısında tazelenir; aşağıdaki ilk okuma boot log içindir.
  const katalogTazele = async () => {
    try {
      if (typeof ctx?.model?.list === "function") {
        const ham = modelNormalize(await ctx.model.list());
        if (ham.length > 0) return dedupChain(ham);
      }
    } catch (err) {
      try { console.log("[model-router] model list failed", err?.message ?? err); } catch {}
    }
    return null;
  };
  let katalogHam = await katalogTazele();
  // Execute-aninda eleme: bagli + gizli-degil + kapali-degil + deprecated-degil.
  // Korumali saglayicilar (mevcut atamalar + state zincirleri) baglanti filtresinden muaftir.
  const secenekFiltrele = (ham, bagli, gizli, korumali) => {
    const cikti = [];
    const say = { bagli: 0, gizli: 0, kapali: 0, eski: 0, sagKapali: 0 };
    for (const m of ham ?? []) {
      const pid = String(m.providerID || "").toLowerCase();
      const anahtar = `${pid}/${String(m.id || "").toLowerCase()}`;
      if (m.pDisabled === true) { say.sagKapali++; continue; }
      if (m.enabled === false) { say.kapali++; continue; }
      if (m.status === "deprecated") { say.eski++; continue; }
      if (gizli != null && gizli.has(anahtar)) { say.gizli++; continue; }
      if (bagli != null && !bagli.has(pid) && !korumali.has(pid)) { say.bagli++; continue; }
      cikti.push({ providerID: m.providerID, id: m.id, name: m.name });
    }
    let geriDonus = false;
    let liste = cikti;
    if (liste.length === 0 && (ham ?? []).length > 0) {
      liste = ham.map((m) => ({ providerID: m.providerID, id: m.id, name: m.name }));
      geriDonus = true;
    }
    return { liste, say, geriDonus };
  };
  try {
    const nHam = katalogHam != null ? katalogHam.length : 0;
    console.log(`[model-router] catalog probe: ${nHam} ham model (bagli:${bagliKume != null ? bagliKume.size : "yok"}/gizli:${gizliKume != null ? gizliKume.size : "yok"})`);
  } catch {
    // log asla setup'u devirmez
  }

  // ModelRef formatlama: { providerID, id, variant? } → "provider/id/variant"; string aynen.
  const formatModel = (m) =>
    m == null
      ? "—"
      : typeof m === "string"
        ? m
        : [m.providerID, m.id, m.variant].filter(Boolean).join("/");

  // Karar 4 — mevcut atamalarin salt-okunur okumasi: tek `ctx.agent.list()` cagrisi.
  // (2.6.x transform callback'i senkron ve kayit/tekrar oynatma icindir; okuma icin list kullanilir.)
  const ajanKayitHaritasi = async () => {
    const map = new Map();
    for (const r of await listAgentRecords()) {
      const id = typeof r === "string" ? r : r?.id;
      if (typeof id === "string" && id.length > 0 && !map.has(id)) map.set(id, typeof r === "string" ? {} : r);
    }
    return map;
  };
  const modelRefFromAgent = (rec) => {
    const m = rec?.model ?? rec?.modelID ?? null;
    if (m != null && typeof m === "object" && typeof m.providerID === "string") {
      const id = typeof m.id === "string" ? m.id : typeof m.model === "string" ? m.model : null;
      if (id) {
        const r = { providerID: m.providerID, id };
        if (typeof m.variant === "string" && m.variant.length > 0) r.variant = m.variant;
        return r;
      }
    }
    if (typeof m === "string" && m.includes("/")) {
      const i = m.indexOf("/");
      if (i > 0 && i < m.length - 1) {
        let rest = m.slice(i + 1);
        let variant = null;
        const h = rest.indexOf("#");
        if (h > 0) { variant = rest.slice(h + 1); rest = rest.slice(0, h); }
        if (rest.length > 0) {
          const r = { providerID: m.slice(0, i), id: rest };
          if (variant) r.variant = variant;
          return r;
        }
      }
    }
    return null;
  };
  const readAssignments = async (names) => {
    const snap = {};
    try {
      const map = await ajanKayitHaritasi();
      for (const n of names) {
        try {
          snap[n] = formatModel(modelRefFromAgent(map.get(n)));
        } catch {
          snap[n] = "—";
        }
      }
    } catch {
      // salt-okunur: hata yutulur
    }
    for (const n of names) if (!(n in snap)) snap[n] = "—";
    return snap;
  };

  // Mevcut atamalarin YAPILI okumasi: { <ajan>: { providerID, id, variant? } | null }.
  const readAssignmentRefs = async (names) => {
    const snap = {};
    try {
      const map = await ajanKayitHaritasi();
      for (const n of names) snap[n] = modelRefFromAgent(map.get(n));
    } catch {
      // salt-okunur: hata yutulur
    }
    for (const n of names) if (!(n in snap)) snap[n] = null;
    return snap;
  };

  // State dosyasi okuma: { chains } (bozuk/eksik dosya -> bos zincir, hata firlatmaz).
  const stateOku = async () => {
    try {
      const ham = await dosyaOku(stateYolu);
      if (ham == null) return { chains: {} };
      const j = JSON.parse(ham);
      const ch = j != null && typeof j === "object" && j.chains != null && typeof j.chains === "object" ? j.chains : {};
      return { chains: ch };
    } catch {
      return { chains: {} };
    }
  };

  // Zincir girdisi -> Model.Ref { providerID, id, variant? } (gecersiz -> null).
  const zincirRef = (e) => {
    if (e == null || typeof e !== "object") return null;
    if (typeof e.providerID !== "string" || typeof e.id !== "string") return null;
    if (e.providerID.length === 0 || e.id.length === 0) return null;
    const r = { providerID: e.providerID, id: e.id };
    if (typeof e.variant === "string" && e.variant.length > 0) r.variant = e.variant;
    return r;
  };

  // State'teki zincirlerin birincil modellerini TUM ajanlara (alt ajanlar + gizli ajanlar dahil)
  // runtime transform ile uygula. Config dosyasinda blogu olmayan ajanlar da boylece atanir.
  // Transform callback'i senkron olmalidir (2.6.x sozlesmesi); zincirler bellek onbelleginden okunur.
  let uygulananZincirler = {};
  let runtimeUygulananlar = new Set();
  const zincirOnbellekYukle = async () => {
    const st = await stateOku();
    uygulananZincirler = st?.chains != null && typeof st.chains === "object" ? st.chains : {};
  };
  await zincirOnbellekYukle();
  try {
    if (typeof ctx.agent?.transform === "function") {
      track(
        await ctx.agent.transform((editor) => {
          try {
            runtimeUygulananlar = new Set();
            const mevcut = new Set(
              (typeof editor?.list === "function" ? editor.list() : [])
                .map((a) => (typeof a === "string" ? a : a?.id))
                .filter((x) => typeof x === "string" && x.length > 0)
            );
            for (const ajan of Object.keys(uygulananZincirler)) {
              if (!mevcut.has(ajan)) continue;
              const ref = zincirRef(uygulananZincirler[ajan]?.primary);
              if (!ref) continue;
              try {
                if (typeof editor.get === "function" && !editor.get(ajan)) continue;
                editor.update(ajan, (agent) => {
                  const yeni = { ...ref };
                  // State primary'sinde variant yoksa mevcut ayni modelin variant'ini koru.
                  const eski = agent?.model;
                  if (!yeni.variant && eski != null && typeof eski === "object") {
                    const eskiId = typeof eski.id === "string" ? eski.id : typeof eski.model === "string" ? eski.model : null;
                    if (eski.providerID === yeni.providerID && eskiId === yeni.id && typeof eski.variant === "string" && eski.variant.length > 0) {
                      yeni.variant = eski.variant;
                    }
                  }
                  agent.model = yeni;
                });
                runtimeUygulananlar.add(ajan);
              } catch {}
            }
          } catch {}
        })
      );
    }
  } catch (err) {
    console.log("[model-router] agent model transform failed", err?.message ?? err);
  }

  // Secondary/tertiary her zaman sadece state dosyasinda durur
  // (retry steering sonraki fazda bu dosyayi okuyacak).
  const buildInstruction = (names, assign, hasOhMy, signals, secenekler) => {
    const agentLines = names.map((n) => `  - ${n} (mevcut: ${assign[n] ?? "—"})`).join("\n");
    const modelBlock =
      secenekler != null
        ? `Model secenekleri (ayarlar > modeller ekranindaki aktif kumeyle ayni kural: bagli saglayici + gizli-degil; ad parantezde):\n${secenekler.map((m) => `  - ${m.providerID}/${m.id}${m.name ? ` — ${m.name}` : ""}`).join("\n")}`
        : "Kesfedilmis model katalogu yok. Model listesini ASLA uydurma/tahmin etme. `question` ile SADECE ajan sorusunu sor, model sorularinda secenek sunma; once `opencode models` komutunun GERCEK ciktisini alip o ciktiyi kullaniciya gosterip onay iste. Onaylanan ciktidaki SADECE aktif (auth'lu) saglayici ve modelleri secenek yap. Ayni model farkli saglayicida AYRI secenektir (provider/id ciftiyle listele).";
    const applyBlock = hasOhMy
      ? "Secilen zinciri HEMEN uygula: oh-my-opencode-slim config dosyasi (`oh-my-opencode-slim.json`) icinde `agents.<ajan>.model` alanina [primary, secondary, tertiary] dizisini yaz (mevcut girdi stili string/obje ise onu koru; variant varsa obje olarak). Boyle bir alan/blok yoksa host config'e dokunma, sadece state dosyasina yaz."
      : "Secilen primary'yi HEMEN uygula: host config dosyasi (`opencode.jsonc`) icinde `agents.<ajan>.model` (yoksa mevcut `agent.<ajan>.model`) alanina \"provider/id\" degeri yaz.";
    return [
      "OpenCode Model Router — ajan zinciri secimi. Asagidaki adimlari sirayla uygula:",
      "",
      "ADIM 1 — `question` tool ile TEK modalda 4 soru sor:",
      "  (1) ajan sec: secenekler = kesfedilen ajan listesi:",
      agentLines || "  (kesfedilen ajan yok)",
      "  current deger olarak her ajanin mevcut atamasini goster.",
      `  (2) primary model sec. ${modelBlock}`,
      "  (3) secondary model sec (ayni secenek kumesi).",
      "  (4) tertiary model sec; atlamaya izinli (bos birakilabilir).",
      "  Variant SORMA; her girdinin mevcut variant degeri korunur.",
      "",
      "ADIM 2 — Sonucu state dosyasina yaz:",
      `  Yol: ${stateYolu}`,
      "  Format: { version: 1, updatedAt, chains: { <ajan>: { primary: { providerID, id, variant? }, secondary: { ... }, tertiary: { ... } | null } } }",
      "  updatedAt = su anki zaman (ISO). Diger ajanlarin mevcut zincirlerini koru (dosya varsa once oku, sadece secilen ajani guncelle).",
      "",
      `ADIM 3 — ${applyBlock}`,
      "  Secondary/tertiary her zaman state dosyasinda durur; fallback'i oh-my (oh-my modunda) ya da router retry hook'u (host modunda) bu dosyadan uygular.",
      "",
      "ADIM 4 — Kullaniciya 3 satirlik ozet ver:",
      "  Satir 1: secilen ajan.",
      "  Satir 2: zincir (primary / secondary / tertiary).",
      "  Satir 3: uygulanan (primary'nin nereye yazildigi).",
      "",
      `Not: mod = ${hasOhMy ? "oh-my" : "host"}${signals.length ? ` (iz: ${signals.join(", ")})` : ""}.`,
    ].join("\n");
  };

  // Boot log: kesif + mod tespiti (yerel dizin loader dogrulamasina da sinyal verir).
  try {
    const bootAgents = sortAgents(await listAgents());
    const bootMode = await probeOhMy();
    console.log(
      `[model-router] agents=${bootAgents.length} mode=${bootMode.hasOhMy ? "oh-my" : "host"}` +
        (bootMode.signals.length ? ` (${bootMode.signals.join(", ")})` : "")
    );
  } catch {
    // boot log asla setup'u devirmez
  }

  // Karar 4 — `/model-router` komutu (guard'li; execute question-akisi TALIMAT metnini gonderir).
  try {
    if (typeof ctx.command?.transform === "function") {
      track(
        await ctx.command.transform((draft) =>
          draft.add({
            name: "model-router",
            description: "Ajan icin primary/secondary/tertiary zincir secimi (question akisi)",
            execute: async (invocation) => {
              const names = sortAgents(await listAgents());
              const { hasOhMy, signals } = await probeOhMy();
              const assign = await readAssignments(names);
              // Korumali saglayicilar: mevcut atamalar + state zincirleri (baglanti filtresinden muaf).
              const korumali = new Set();
              for (const n of names) {
                const cur = assign[n];
                if (typeof cur === "string" && cur.includes("/")) korumali.add(cur.split("/")[0].toLowerCase());
              }
              try {
                const ch = (await stateOku()).chains;
                if (ch && typeof ch === "object") for (const k of Object.keys(ch)) {
                  for (const slot of ["primary", "secondary", "tertiary"]) {
                    const p = ch[k]?.[slot]?.providerID;
                    if (typeof p === "string") korumali.add(p.toLowerCase());
                  }
                }
              } catch {}
              // Gizli kume + katalog komut aciliminda da taze okunur; snapshot yalnizca geri donus.
              let gizliSecenek = gizliKume;
              try { gizliSecenek = await gizliKumeOku(); } catch {}
              let tazeKatalog = katalogHam;
              try { tazeKatalog = (await katalogTazele()) ?? katalogHam; } catch {}
              const filtre = secenekFiltrele(tazeKatalog, bagliKume, gizliSecenek, korumali);
              try { console.log(`[model-router] secenek: ${filtre.liste.length} model (e-bagli:${filtre.say.bagli}/e-gizli:${filtre.say.gizli}/e-kapali:${filtre.say.kapali}/e-eski:${filtre.say.eski}/e-sag:${filtre.say.sagKapali}${filtre.geriDonus ? ", geri-donus" : ""})`); } catch {}
              const text = buildInstruction(names, assign, hasOhMy, signals, filtre.liste);
              const sid = invocation?.sessionID;
              // oh-my yolu: invocation.sessionID + ctx.session.prompt (guard'li).
              try {
                if (sid != null && typeof ctx.session?.prompt === "function") {
                  const promptGirdi = { sessionID: sid, text };
                  const teslim = invocation?.delivery;
                  if (teslim === "steer" || teslim === "queue") promptGirdi.delivery = teslim;
                  await ctx.session.prompt(promptGirdi);
                  return;
                }
              } catch (err) {
                console.log("[model-router] instruction write failed", err?.message ?? err);
                return;
              }
              // Host fallback'leri: talimati ayni metinle yaz.
              const targets = [invocation, ctx];
              for (const t of targets) {
                try {
                  if (t && typeof t.session?.append === "function") {
                    await t.session.append(text);
                    return;
                  }
                  if (t && typeof t.append === "function") {
                    await t.append(text);
                    return;
                  }
                  if (t && typeof t.say === "function") {
                    await t.say(text);
                    return;
                  }
                  if (t && typeof t.message === "function") {
                    await t.message(text);
                    return;
                  }
                } catch (err) {
                  console.log("[model-router] instruction write failed", err?.message ?? err);
                  return;
                }
              }
              console.log(text);
            },
          })
        )
      );
    }
  } catch (err) {
    console.log("[model-router] command register failed", err?.message ?? err);
  }

  // Karar 5 — retry hook: ajan zincirini uygulayan router fallback'i.
  // oh-my plugin'i aktifse ve o ajan icin oh-my config'inde zincir varsa oh-my'nin kendi
  // failover'u (retry hook) yonetir; cift mudahale/atlama olmamasi icin router susar.
  // Diger tum ajanlar (host modu, build/plan/compaction/summary/title, ozel alt ajanlar)
  // icin state zinciri uzerinden switchModel + decision.retry uygulanir.
  const ohmyZincirVar = async (ajan) => {
    try {
      const o = await ohmyCozumle();
      if (!o.exists || !o.path) return false;
      const ham = await dosyaOku(o.path);
      if (ham == null) return false;
      const cfg = jsoncCozumle(ham);
      if (cfg == null) return false;
      if (Array.isArray(cfg?.disabled_agents) && cfg.disabled_agents.includes(ajan)) return false;
      // oh-my failover'u kapaliysa (config veya hook) router devralir.
      if (cfg?.fallback?.enabled === false) return false;
      if (Array.isArray(cfg?.disabled_hooks) && cfg.disabled_hooks.includes("foreground-fallback")) return false;
      const uzunluk = (v) => (Array.isArray(v) ? v.length : typeof v === "string" && v.length > 0 ? 1 : 0);
      const ust = cfg?.agents?.[ajan]?.model;
      if (ust != null && uzunluk(ust) > 0) return true;
      const aktif = typeof cfg?.preset === "string" ? cfg.preset : null;
      const presetModel = aktif ? cfg?.presets?.[aktif]?.[ajan]?.model : undefined;
      return uzunluk(presetModel) > 0;
    } catch {
      return false;
    }
  };
  // Kendi fallback'imiz icin hata sinifi: saglayici/ag/kota/model erisim hatalarinda
  // siradaki modele gecilir. Kullanici iptali ve icerik filtresi kapsam disi.
  const hataYedeklenebilir = (err) => {
    try {
      if (err == null) return false;
      if (typeof err === "string") {
        return /rate.?limit|quota|overload|timeout|fetch failed|socket hang up|ECONN|ENOTFOUND|not available|no longer available|end of life|internal server error|bad gateway|service unavailable|gateway timeout/i.test(err);
      }
      const type = typeof err?.type === "string" ? err.type : "";
      const status = typeof err?.status === "number" ? err.status : undefined;
      if (/abort|cancel/i.test(type)) return false;
      if (type === "provider.content-filter") return false;
      if (type.startsWith("provider.")) return true;
      if (status !== undefined && status >= 400 && status < 600) return true;
      const msg = `${err?.message ?? ""} ${err?.response?.body ?? ""}`;
      return /rate.?limit|too many requests|quota|overload|resource.?exhausted|timeout|fetch failed|socket hang up|ECONN|ENOTFOUND|not available|no longer available|end of life|internal server error|bad gateway|service unavailable|gateway timeout|invalid.?request/i.test(msg);
    } catch {
      return false;
    }
  };
  const yedekOturumlar = new Map();
  const YEDEK_TTL_MS = 15 * 60 * 1000;
  const yedekHook = async (event) => {
    try {
      const sid = typeof event?.sessionID === "string" ? event.sessionID : "";
      const ajan = typeof event?.agent === "string" ? event.agent : "";
      const model = event?.model;
      const from = model && typeof model.providerID === "string" && typeof model.id === "string"
        ? `${model.providerID}/${model.id}`
        : "";
      console.log(`[model-router] retry event (agent:${ajan || "?"} model:${from || "?"} attempt:${event?.attempt ?? "?"})`);
      if (!sid || !ajan) return;
      if (typeof ctx.session?.switchModel !== "function") return;
      if (!hataYedeklenebilir(event?.error)) return;
      // oh-my yonetiyorsa karisma.
      try {
        if ((await ohmyPluginAktif()) && (await ohmyZincirVar(ajan))) return;
      } catch {}
      const { chains } = await stateOku();
      const z = chains?.[ajan];
      const refs = [z?.primary, z?.secondary, z?.tertiary].map(zincirRef).filter(Boolean);
      const refMap = new Map();
      const zincir = [];
      for (const r of refs) {
        const k = `${r.providerID}/${r.id}`;
        if (!refMap.has(k)) {
          refMap.set(k, r);
          zincir.push(k);
        }
      }
      if (zincir.length === 0) return;
      const simdi = Date.now();
      for (const [k, v] of yedekOturumlar) {
        if (simdi - (v?.son ?? 0) > YEDEK_TTL_MS) yedekOturumlar.delete(k);
      }
      if (yedekOturumlar.size > 200) {
        const ilk = yedekOturumlar.keys().next().value;
        if (ilk != null) yedekOturumlar.delete(ilk);
      }
      let oturum = yedekOturumlar.get(sid);
      if (oturum == null) oturum = { tried: new Set(), son: 0 };
      oturum.son = simdi;
      // Sirali zincir: mevcut model zincirdeyse oradan sonrasi; degilse basa zincir eklenir.
      const sirali = zincir.includes(from) ? zincir : [from, ...zincir];
      const idx = sirali.indexOf(from);
      if (from === zincir[0] && oturum.tried.size > 1) oturum.tried = new Set();
      if (from) oturum.tried.add(from);
      if (idx > 0) for (let i = 0; i < idx; i++) oturum.tried.add(sirali[i]);
      const sonraki = sirali.find((k) => !oturum.tried.has(k));
      if (!sonraki) {
        yedekOturumlar.set(sid, oturum);
        console.log(`[model-router] fallback zinciri tukendi (agent:${ajan} session:${sid})`);
        return;
      }
      const hedef = refMap.get(sonraki);
      if (!hedef) return;
      try {
        await ctx.session.switchModel({ sessionID: sid, model: hedef });
        oturum.tried.add(sonraki);
        yedekOturumlar.set(sid, oturum);
        event.decision = { retry: true, delay: 0 };
        console.log(`[model-router] fallback switch: ${ajan} ${from || "?"} -> ${sonraki} (session:${sid})`);
      } catch (err) {
        console.log("[model-router] fallback switch failed", err?.message ?? err);
      }
    } catch (err) {
      console.log("[model-router] retry hook error", err?.message ?? err);
    }
  };
  try {
    if (typeof ctx.session?.hook === "function") {
      track(await ctx.session.hook("retry", yedekHook));
      if (typeof ctx.session?.switchModel !== "function")
        console.log("[model-router] switchModel yok — fallback steering devre disi, hook yalnizca loglar");
      else
        console.log("[model-router] retry fallback steering aktif");
    }
  } catch (err) {
    console.log("[model-router] retry hook failed", err?.message ?? err);
  }

  // Yerel web sunucu probe (port 37337) — feasibility: runtime port acabiliyor mu,
  // hangi veri kaynagi calisiyor. Mevcut akislara dokunmaz; hata verirse sessizce
  // gecilir, dispose sunucuyu kapatir. Tum import'lar dinamik ve guard'li.
  try {
    const WEB_PORT = (() => {
      try {
        const p = parseInt(process.env.MODEL_ROUTER_PORT || "", 10);
        if (Number.isFinite(p) && p > 0 && p < 65536) return p;
      } catch {}
      return 37337;
    })();
    const SERVER_VERSION = "0.4.0";
    // stateYolu setup basinda tanimli (transform/komut/retry hook da ayni yolu kullanir).
    // Log dosyasi: state dosyasinin kardesi (prod: model-router-server.log).
    // Override yolu farkli biterse ASLA state dosyasinin kendisi olmaz (+ ".server.log").
    const LOG_PATH = (() => {
      try {
        if (/model-router\.json$/.test(stateYolu))
          return stateYolu.replace(/model-router\.json$/, "model-router-server.log");
        return `${stateYolu}.server.log`;
      } catch {
        return "";
      }
    })();
    const logSatir = async (satir) => {
      try {
        const fs = await import("node:fs/promises");
        await fs.appendFile(LOG_PATH, `${satir}\n`, "utf8");
      } catch { /* log asla setup'u devirmez */ }
    };
    const hataTemizle = (err, redakte) => {
      try {
        let m = String(err?.message ?? err).slice(0, 200);
        if (typeof redakte === "string" && redakte.length > 0 && m.includes(redakte))
          m = m.split(redakte).join("[redacted]");
        return m;
      } catch { return "unknown"; }
    };
    let hasBun = false;
    let hasBunServe = false;
    let nodeHttpOk = false;
    try { hasBun = typeof globalThis.Bun !== "undefined"; } catch {}
    try { hasBunServe = typeof globalThis.Bun?.serve === "function"; } catch {}
    try {
      const h = await import("node:http");
      nodeHttpOk = h != null && typeof h.createServer === "function";
    } catch {}
    let nodeSurum = "unknown";
    try { if (typeof process?.version === "string" && process.version) nodeSurum = process.version; } catch {}
    // Model kaynagi sirasi: (a) ctx.model?.list, (b) yerel HTTP (service.json port+password).
    // Parola asla loglanmaz/yanita konmaz; hatalar sanitize edilir.
    const modelleriGetir = async () => {
      let ctxHata = null;
      try {
        if (typeof ctx.model?.list === "function") {
          const ham = await ctx.model.list();
          return { source: "ctx", models: modelNormalize(ham), error: null };
        }
      } catch (err) { ctxHata = hataTemizle(err); }
      let parola = "";
      try {
        const svcYolu = STATE_PATH.replace(/model-router\.json$/, "service.json");
        const hamSvc = await dosyaOku(svcYolu);
        if (typeof hamSvc !== "string" || hamSvc.length === 0) throw new Error("service okunamadi");
        let svc = null;
        try { svc = JSON.parse(hamSvc); } catch { throw new Error("service parse hatasi"); }
        const port = svc?.port;
        const pw = svc?.password;
        if (typeof port !== "number" && typeof port !== "string") throw new Error("service port yok");
        if (typeof pw !== "string" || pw.length === 0) throw new Error("service password yok");
        parola = pw;
        if (typeof fetch !== "function") throw new Error("fetch yok");
        let b64 = "";
        try {
          if (typeof Buffer !== "undefined" && typeof Buffer.from === "function")
            b64 = Buffer.from(`opencode:${pw}`, "utf8").toString("base64");
          else if (typeof btoa === "function") b64 = btoa(`opencode:${pw}`);
          else throw new Error("base64 yok");
        } catch { throw new Error("auth hazirlanamadi"); }
        const resp = await fetch(`http://127.0.0.1:${port}/api/model`, {
          headers: { Authorization: `Basic ${b64}` },
        });
        if (!resp.ok) throw new Error(`http ${resp.status}`);
        const j = await resp.json();
        return { source: "http", models: modelNormalize(j), error: null };
      } catch (err) {
        const m = hataTemizle(err, parola);
        if (ctxHata != null) return { source: "none", models: [], error: `${ctxHata} | ${m}`.slice(0, 200) };
        return { source: "none", models: [], error: m };
      }
    };
    // Gorunurluk: drafts.sqlite -> sqliteModelDeger -> JSON user[] icinde visibility==="hide" sayisi.
    const gorunurlukOku = async () => {
      try {
        const appData = (() => { try { return process.env.APPDATA || ""; } catch { return ""; } })();
        const adaylar = [];
        if (appData) adaylar.push(`${appData}/ai.opencode.desktop/drafts.sqlite`);
        if (evKlasoru) {
          adaylar.push(`${evKlasoru}/Library/Application Support/ai.opencode.desktop/drafts.sqlite`);
          adaylar.push(`${evKlasoru}/.config/ai.opencode.desktop/drafts.sqlite`);
        }
        for (const dbYolu of adaylar) {
          let ham = null;
          try { ham = await sqliteModelDeger(dbYolu); } catch {}
          if (typeof ham !== "string" || ham.length === 0) continue;
          try {
            const j = JSON.parse(ham);
            const dizi = Array.isArray(j?.user) ? j.user : [];
            let gizliSay = 0;
            for (const k of dizi) { try { if (k?.visibility === "hide") gizliSay++; } catch {} }
            return { source: "drafts.sqlite", hidden: gizliSay, present: true };
          } catch (err) {
            return { source: "drafts.sqlite", hidden: 0, present: true, error: hataTemizle(err) };
          }
        }
        return { source: "drafts.sqlite", hidden: 0, present: false };
      } catch (err) {
        return { source: "drafts.sqlite", hidden: 0, present: false, error: hataTemizle(err) };
      }
    };
    // Web UI yardimcilari (hepsi guard'li; sunucu asla setup'u devirmez).
    // stateYolu blok basinda tanimli (TDZ onlemi); burada tekrar tanimlanmaz.
    // Host config yolu: test override MODEL_ROUTER_HOST_CONFIG, prod ~/.config/opencode/opencode.jsonc.
    const hostYoluCozumle = () => {
      try {
        const p = process.env.MODEL_ROUTER_HOST_CONFIG;
        if (typeof p === "string" && p.length > 0) return p;
      } catch {}
      try {
        const b = evDizini();
        if (b) return `${b}/.config/opencode/opencode.jsonc`;
      } catch {}
      return "";
    };
    const jsonYanit = (o, status) => ({
      status: status || 200,
      contentType: "application/json",
      body: JSON.stringify(o),
    });
    const hataYanit = (status, msg) => jsonYanit({ ok: false, error: msg }, status);
    // stateOku setup kapsaminda tanimli (transform/komut/retry hook ile paylasilir).
    // Zincir girdisi -> "provider/id" (gecersiz -> null).
    const refStr = (e) =>
      e != null && typeof e === "object" && typeof e.providerID === "string" && typeof e.id === "string" &&
      e.providerID.length > 0 && e.id.length > 0
        ? `${e.providerID}/${e.id}`
        : null;
    // Host config'e yazilacak model degeri: state variant'i varsa "provider/id#variant";
    // yoksa mevcut deger ayni modelin variant'ini tasiyorsa onu koru.
    const primYazDegeri = (e, mevcut) => {
      const taban = refStr(e);
      if (!taban) return null;
      if (typeof e?.variant === "string" && e.variant.length > 0) return `${taban}#${e.variant}`;
      try {
        if (typeof mevcut === "string" && mevcut.startsWith(`${taban}#`) && mevcut.length > taban.length + 1) return mevcut;
        if (mevcut != null && typeof mevcut === "object") {
          const mid = typeof mevcut.id === "string" ? mevcut.id : typeof mevcut.model === "string" ? mevcut.model : null;
          if (mevcut.providerID === e.providerID && mid === e.id && typeof mevcut.variant === "string" && mevcut.variant.length > 0)
            return `${taban}#${mevcut.variant}`;
        }
      } catch {}
      return taban;
    };
    const refModelUygun = (val, e) => {
      const taban = refStr(e);
      if (!taban || typeof val !== "string") return false;
      if (typeof e?.variant === "string" && e.variant.length > 0) return val === `${taban}#${e.variant}`;
      return val === taban || val.startsWith(`${taban}#`);
    };
    // "provider/id" -> { providerID, id }; ILK "/" uzerinden bol (id'de slash olabilir).
    const strRef = (s) => {
      try {
        if (typeof s !== "string") return null;
        const i = s.indexOf("/");
        if (i <= 0 || i >= s.length - 1) return null;
        return { providerID: s.slice(0, i), id: s.slice(i + 1) };
      } catch {
        return null;
      }
    };
    // Gorunurluk: OpenCode seçici visible() kuralının (packages/app/src/context/models.tsx)
    // birebir aynası: (1) "hide" girdisi → gizli; (2) "show" → görünür; (3) girdisiz + son
    // 6 ay içinde yayınlanmış ("latest") → görünür; (4) girdisiz + release tarihi geçersiz/yok
    // → görünür; (5) girdisiz + 6 aydan eski → gizli. Mağara + katalog HER istekte taze okunur.
    const gorunurlukViz = (kayitlar) => {
      const verbatim = new Map();
      const norm = new Map();
      for (const k of kayitlar ?? []) {
        try {
          if (typeof k?.providerID !== "string" || typeof k?.modelID !== "string") continue;
          if (k.visibility !== "show" && k.visibility !== "hide") continue;
          verbatim.set(`${k.providerID}:${k.modelID}`, k.visibility);
          norm.set(
            `${k.providerID.toLowerCase()}:${k.modelID.replace(/^~/, "").toLowerCase()}`,
            k.visibility,
          );
        } catch {}
      }
      return { verbatim, norm };
    };
    // release zamanı: ms sayı veya dize; 10 haneli saniye değeri x1000; çözülemezse NaN.
    const zamanCoz = (rl) => {
      try {
        if (typeof rl === "number" && Number.isFinite(rl))
          return rl > 1e12 ? rl : rl > 1e9 ? rl * 1000 : NaN;
        if (typeof rl === "string" && rl.length > 0) {
          const t = Date.parse(rl);
          if (Number.isFinite(t)) return t;
        }
      } catch {}
      return NaN;
    };
    // "latest" kuralı: |şimdi − released| < 6 ay (dayjs `diffNow().as("months") < 6` benzeri).
    const yariYilMs = 6 * 30.44 * 24 * 3600 * 1000;
    const enYeniMi = (ts) => Number.isFinite(ts) && Math.abs(Date.now() - ts) < yariYilMs;
    // Katalog (ctx.model?.list) + gorunurluk filtresi: OpenCode picker'ının aynısı.
    const katalogGorunur = async () => {
      let sonuc = null;
      try {
        sonuc = await modelleriGetir();
      } catch (err) {
        sonuc = { source: "none", models: [], error: hataTemizle(err) };
      }
      const tum = Array.isArray(sonuc?.models) ? sonuc.models : [];
      let kayitlar = [];
      try {
        const r = await gorunurlukKayitlariOku();
        if (Array.isArray(r)) kayitlar = r;
      } catch {}
      const viz = gorunurlukViz(kayitlar);
      const gorunur = [];
      for (const m of tum) {
        try {
          const pid = String(m?.providerID ?? "");
          const mid = String(m?.id ?? "");
          let durum = viz.verbatim.get(`${pid}:${mid}`);
          if (durum == null) {
            durum = viz.norm.get(`${pid.toLowerCase()}:${mid.replace(/^~/, "").toLowerCase()}`);
          }
          const ts = zamanCoz(m?.released);
          const gorunurMu =
            durum === "hide"
              ? false
              : durum === "show"
                ? true
                : enYeniMi(ts) || !Number.isFinite(ts);
          if (gorunurMu) gorunur.push(m);
        } catch {
          try {
            gorunur.push(m);
          } catch {}
        }
      }
      const sira = (a, b) =>
        String(a?.providerID ?? "").localeCompare(String(b?.providerID ?? "")) ||
        String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
      let tumSirali = [];
      try {
        tumSirali = [...tum].sort(sira);
      } catch {
        tumSirali = tum;
      }
      let gorSirali = [];
      try {
        gorSirali = [...gorunur].sort(sira);
      } catch {
        gorSirali = gorunur;
      }
      return {
        source: sonuc?.source ?? "none",
        tum: tumSirali,
        gorunur: gorSirali,
        gizliSay: Math.max(0, tum.length - gorunur.length),
        error: sonuc?.error ?? null,
      };
    };
    // Statik web dizini: MODEL_ROUTER_WEB_DIR -> ~/.config/opencode/model-router-web/
    // -> modul dizininden ../../web (spec) -> ../web (repo duzeni yedegi). index.html varligi aranir.
    const webDiziniBul = async () => {
      const adaylar = [];
      try {
        const p = process.env.MODEL_ROUTER_WEB_DIR;
        if (typeof p === "string" && p.length > 0) adaylar.push(p);
      } catch {}
      try {
        const b = evDizini();
        if (b) adaylar.push(`${b}/.config/opencode/model-router-web`);
      } catch {}
      try {
        const mod = await import("node:url");
        const path = await import("node:path");
        const bura = path.dirname(mod.fileURLToPath(import.meta.url));
        adaylar.push(path.join(bura, "..", "..", "web"));
        adaylar.push(path.join(bura, "..", "web"));
      } catch {}
      try {
        const path = await import("node:path");
        const fs = await import("node:fs/promises");
        for (const d of adaylar) {
          try {
            await fs.access(path.join(d, "index.html"));
            return d;
          } catch {}
        }
      } catch {}
      return adaylar[0] || "";
    };
    const icerikTipi = (ad) => {
      try {
        if (ad.endsWith(".html")) return "text/html; charset=utf-8";
        if (ad.endsWith(".js")) return "text/javascript; charset=utf-8";
        if (ad.endsWith(".css")) return "text/css; charset=utf-8";
      } catch {}
      return "application/octet-stream";
    };
    const statikSun = async (yol) => {
      try {
        if (yol === "/favicon.ico") return { status: 204, contentType: "text/plain", body: "" };
        const izinli = { "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/style.css": "style.css" };
        const ad = izinli[yol];
        if (!ad) return { status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) };
        const dizin = await webDiziniBul();
        let icerik = null;
        if (dizin) {
          try {
            const path = await import("node:path");
            const fs = await import("node:fs/promises");
            icerik = await fs.readFile(path.join(dizin, ad), "utf8");
          } catch {}
        }
        if (icerik == null) {
          return {
            status: 404,
            contentType: "text/html; charset=utf-8",
            body: `<h1>Model Router UI bulunamadi</h1><p>Web dosyalari henuz kurulu degil. Beklenen konum: <code>${dizin || "(bilinmiyor)"}</code></p>`,
          };
        }
        return { status: 200, contentType: icerikTipi(ad), body: icerik };
      } catch (err) {
        return { status: 500, contentType: "application/json", body: JSON.stringify({ error: hataTemizle(err) }) };
      }
    };
    // oh-my model eleman formati: mevcut kullanim birebir (dizi elemani string mi {id} objesi mi?).
    // Sira: top-level agents girdisi -> aktif preset girdisi -> diger presetler -> varsayilan "object".
    const ohmyStilBul = (cfg, ajan) => {
      try {
        const m1 = cfg?.agents?.[ajan]?.model;
        if (Array.isArray(m1) && m1.length > 0) return typeof m1[0] === "string" ? "string" : "object";
      } catch {}
      try {
        const presetler = cfg?.presets;
        const aktif = typeof cfg?.preset === "string" ? cfg.preset : null;
        if (aktif && presetler && typeof presetler === "object") {
          const m = presetler[aktif]?.[ajan]?.model;
          if (Array.isArray(m) && m.length > 0) return typeof m[0] === "string" ? "string" : "object";
        }
        if (presetler && typeof presetler === "object") {
          for (const k of Object.keys(presetler)) {
            try {
              const m = presetler[k]?.[ajan]?.model;
              if (Array.isArray(m) && m.length > 0) return typeof m[0] === "string" ? "string" : "object";
            } catch {}
          }
        }
      } catch {}
      return "object";
    };
    // Ortak istek karsilama: {status, contentType, body} doner; adapter'lar (Bun/node:http) cevirir.
    const istekKarsila = async (method, pathname, query, govdeMetni) => {
      try {
        if (method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/app.js" || pathname === "/style.css" || pathname === "/favicon.ico")) {
          return await statikSun(pathname);
        }
        if (method === "GET" && pathname === "/api/probe") {
          let agentIdler = [];
          try { agentIdler = await listAgents(); } catch {}
          if (!Array.isArray(agentIdler)) agentIdler = [];
          let modSonuc = null;
          try { modSonuc = await modelleriGetir(); } catch (err) { modSonuc = { source: "none", models: [], error: hataTemizle(err) }; }
          const modListe = Array.isArray(modSonuc?.models) ? modSonuc.models : [];
          let gor = null;
          try { gor = await gorunurlukOku(); } catch (err) { gor = { source: "drafts.sqlite", hidden: 0, present: false, error: hataTemizle(err) }; }
          let zincirVar = false;
          try { zincirVar = (await dosyaOku(STATE_PATH)) != null; } catch {}
          const govde = {
            runtime: { hasBun, hasBunServe, nodeHttp: nodeHttpOk, version: nodeSurum },
            agents: { count: agentIdler.length, sample: agentIdler.slice(0, 5) },
            models: {
              source: modSonuc.source,
              count: modListe.length,
              sample: modListe.slice(0, 5).map((m) => `${m.providerID}/${m.id}`),
              ...(modSonuc.error ? { error: modSonuc.error } : {}),
            },
            visibility: gor,
            chains: { file: STATE_PATH, exists: zincirVar },
          };
          return { status: 200, contentType: "application/json", body: JSON.stringify(govde) };
        }
        if (method === "GET" && pathname === "/api/models") {
          const kat = await katalogGorunur();
          let hepsi = false;
          try {
            const v = query?.all;
            hepsi = v === "1" || v === "true";
          } catch {}
          const liste = hepsi ? kat.tum : kat.gorunur;
          const govde = {
            source: kat.source,
            models: liste,
            counts: { catalog: kat.tum.length, visible: kat.gorunur.length, hidden: kat.gizliSay },
            ...(kat.error ? { error: kat.error } : {}),
          };
          return jsonYanit(govde);
        }
        if (method === "GET" && pathname === "/api/state") {
          let agentIdler = [];
          try {
            agentIdler = sortAgents(await listAgents());
          } catch {}
          if (!Array.isArray(agentIdler)) agentIdler = [];
          let atama = {};
          try {
            atama = await readAssignments(agentIdler);
          } catch {}
          let refs = {};
          try {
            refs = await readAssignmentRefs(agentIdler);
          } catch {}
          let st = { chains: {} };
          try {
            st = await stateOku();
          } catch {}
          const kat = await katalogGorunur();
          const o = await ohmyCozumle();
          const hostYolu = hostYoluCozumle();
          const agents = agentIdler.map((id) => {
            let cur = null;
            try {
              const v = atama[id];
              if (typeof v === "string" && v !== "—" && v.includes("/")) cur = v;
            } catch {}
            let ch = null;
            try {
              const h = st.chains?.[id];
              if (h != null && typeof h === "object") ch = h;
            } catch {}
            let primary = null;
            try {
              let varyantsiz = null;
              try {
                const r = refs[id];
                if (r != null && typeof r === "object" && typeof r.providerID === "string" && typeof r.id === "string")
                  varyantsiz = `${r.providerID}/${r.id}`;
              } catch {}
              primary = refStr(ch?.primary) ?? varyantsiz ?? cur;
            } catch {}
            return {
              id,
              current: cur,
              chain: {
                primary,
                secondary: refStr(ch?.secondary),
                tertiary: refStr(ch?.tertiary),
              },
            };
          });
          const models = kat.gorunur.map((m) => {
            const r = { providerID: m?.providerID, id: m?.id };
            try {
              if (typeof m?.name === "string" && m.name.length > 0) r.name = m.name;
            } catch {}
            return r;
          });
          return jsonYanit({
            ok: true,
            server: { version: SERVER_VERSION, port: WEB_PORT },
            meta: {
              catalogCount: kat.tum.length,
              visibleCount: kat.gorunur.length,
              hiddenCount: kat.gizliSay,
              hasOhMy: o.exists,
              statePath: stateYolu,
              ohMyConfigPath: o.path,
              hostConfigPath: hostYolu,
            },
            agents,
            models,
          });
        }
        if (method === "POST" && pathname === "/api/save") {
          let gov = null;
          try {
            gov = JSON.parse(govdeMetni || "");
          } catch {
            return hataYanit(400, "gecersiz JSON govde");
          }
          const gelen =
            gov != null && typeof gov === "object" && gov.chains != null && typeof gov.chains === "object"
              ? gov.chains
              : null;
          if (gelen == null) return hataYanit(400, "govde.chains yok");
          let refs = {};
          try {
            refs = await readAssignmentRefs(Object.keys(gelen));
          } catch {}
          let mevcut = null;
          try {
            const ham = await dosyaOku(stateYolu);
            mevcut = ham != null ? JSON.parse(ham) : null;
          } catch {
            return hataYanit(500, "state okunamadi");
          }
          if (mevcut == null || typeof mevcut !== "object") mevcut = {};
          if (mevcut.chains == null || typeof mevcut.chains !== "object") mevcut.chains = {};
          for (const ajan of Object.keys(gelen)) {
            try {
              if (typeof ajan !== "string" || ajan.length === 0 || ajan.length > 128)
                return hataYanit(400, `gecersiz ajan adi: ${ajan}`);
              const giris = gelen[ajan];
              if (giris == null || typeof giris !== "object") return hataYanit(400, `zincir gecersiz: ${ajan}`);
              const onceki =
                mevcut.chains[ajan] != null && typeof mevcut.chains[ajan] === "object" ? mevcut.chains[ajan] : {};
              const yeni = {};
              for (const slot of ["primary", "secondary", "tertiary"]) {
                const v = giris[slot] ?? null;
                if (v == null || v === "") {
                  yeni[slot] = null;
                  continue;
                }
                if (typeof v !== "string" && !(v != null && typeof v === "object" && typeof v.providerID === "string" && typeof v.id === "string")) return hataYanit(400, `gecersiz ref: ${ajan}.${slot}`);
                const ref = typeof v === "string" ? strRef(v) : { providerID: v.providerID, id: v.id };
                if (ref == null) return hataYanit(400, `gecersiz ref: ${ajan}.${slot}`);
                // Variant koruma sirasi: (a) onceki state ayni model+variant'liysa; (b) yoksa
                // mevcut atama ayni model+variant'liysa; (c) yoksa variantsiz yazilir.
                const eski = onceki[slot];
                let canli = null;
                try {
                  const r = refs[ajan];
                  if (r != null && typeof r === "object") canli = r;
                } catch {}
                if (
                  eski != null && typeof eski === "object" &&
                  eski.providerID === ref.providerID && eski.id === ref.id &&
                  typeof eski.variant === "string" && eski.variant.length > 0
                ) {
                  yeni[slot] = { providerID: ref.providerID, id: ref.id, variant: eski.variant };
                } else if (
                  canli != null && canli.providerID === ref.providerID && canli.id === ref.id &&
                  typeof canli.variant === "string" && canli.variant.length > 0
                ) {
                  yeni[slot] = { providerID: ref.providerID, id: ref.id, variant: canli.variant };
                } else {
                  yeni[slot] = ref;
                }
              }
              mevcut.chains[ajan] = yeni;
            } catch {
              return hataYanit(400, `zincir islenemedi: ${ajan}`);
            }
          }
          mevcut.version = 1;
          mevcut.updatedAt = new Date().toISOString();
          try {
            const fs = await import("node:fs/promises");
            const path = await import("node:path");
            try {
              await fs.mkdir(path.dirname(stateYolu), { recursive: true });
            } catch {}
            await fs.writeFile(stateYolu, JSON.stringify(mevcut, null, 2), "utf8");
          } catch {
            return hataYanit(500, "state yazilamadi");
          }
          return jsonYanit({ ok: true, statePath: stateYolu, updatedAt: mevcut.updatedAt });
        }
        if (method === "POST" && pathname === "/api/apply") {
          const notes = [];
          const backups = [];
          const uygulanan = [];
          const hostGuncel = [];
          let reload = "unsupported";
          let st = null;
          try {
            const ham = await dosyaOku(stateYolu);
            st = ham != null ? JSON.parse(ham) : null;
          } catch {
            return hataYanit(400, "state dosyasi okunamadi/parse edilemedi");
          }
          const chains =
            st != null && typeof st === "object" && st.chains != null && typeof st.chains === "object"
              ? st.chains
              : null;
          if (chains == null) return hataYanit(400, "state chains yok");
          const o = await ohmyCozumle();
          const hostYolu = hostYoluCozumle();
          if (o.exists && o.path) {
            try {
              const fs = await import("node:fs/promises");
              let ham = null;
              try {
                ham = await fs.readFile(o.path, "utf8");
              } catch {
                ham = null;
              }
              if (ham == null) {
                notes.push("oh-my dosyasi okunamadi; degistirilmedi");
              } else {
                let cfg = jsoncCozumle(ham);
                if (cfg == null || typeof cfg !== "object") {
                  notes.push("oh-my JSON parse edilemedi; dosya degistirilmedi");
                } else {
                  const OHMY_BILINEN = new Set(["orchestrator","explorer","librarian","oracle","designer","fixer","observer","council","councillor"]);
                  if (cfg.agents == null || typeof cfg.agents !== "object") cfg.agents = {};
                  let yazilacak = 0;
                  for (const ajan of Object.keys(chains)) {
                    try {
                      const zincir = chains[ajan];
                      if (zincir == null || typeof zincir !== "object") continue;
                      const girdiler = [zincir.primary, zincir.secondary, zincir.tertiary].filter(
                        (e) => e != null && typeof e === "object" && typeof e.providerID === "string" && typeof e.id === "string"
                      );
                      if (girdiler.length === 0) continue;
                      if (!(OHMY_BILINEN.has(ajan) || Object.prototype.hasOwnProperty.call(cfg.agents, ajan))) {
                        notes.push(`oh-my atlandi: ${ajan} (bilinen oh-my ajani degil)`);
                        continue;
                      }
                      const stil = ohmyStilBul(cfg, ajan);
                      const varyantVar = girdiler.some((e) => typeof e.variant === "string" && e.variant.length > 0);
                      const dizi = girdiler.map((e) => {
                        const ref = `${e.providerID}/${e.id}`;
                        if (stil === "string" && !varyantVar) return ref;
                        if (typeof e.variant === "string" && e.variant.length > 0) return { id: ref, variant: e.variant };
                        return { id: ref };
                      });
                      const onceki =
                        cfg.agents[ajan] != null && typeof cfg.agents[ajan] === "object" ? cfg.agents[ajan] : {};
                      cfg.agents[ajan] = { ...onceki, model: dizi };
                      uygulanan.push(ajan);
                      yazilacak++;
                    } catch {}
                  }
                  if (yazilacak > 0) {
                    try {
                      await fs.copyFile(o.path, `${o.path}.model-router.bak`);
                      backups.push(`${o.path}.model-router.bak`);
                    } catch {
                      return hataYanit(500, "oh-my yedegi alinamadi; dosya degistirilmedi");
                    }
                    try {
                      await fs.writeFile(o.path, JSON.stringify(cfg, null, 2), "utf8");
                    } catch {
                      notes.push("oh-my yazilamadi");
                    }
                  } else {
                    notes.push("oh-my: yazilacak zincir yok");
                  }
                }
              }
            } catch (err) {
              notes.push(`oh-my hatasi: ${hataTemizle(err)}`);
            }
          } else {
            notes.push("oh-my dosyasi yok; host yolu kullanilacak");
          }
          if (hostYolu) {
            try {
              const fs = await import("node:fs/promises");
              let hham = null;
              try {
                hham = await fs.readFile(hostYolu, "utf8");
              } catch {
                hham = null;
              }
              if (hham == null) {
                notes.push("host config bulunamadi; host guncellenmedi");
              } else {
                let hcfg = null;
                try {
                  hcfg = JSON.parse(hham);
                } catch {
                  hcfg = null;
                }
                if (hcfg != null && typeof hcfg === "object") {
                  // OpenCode V2 `agents`, eski configlerde `agent`; ikisi de mevcutsa ikisi guncellenir.
                  const bolumler = [hcfg.agents, hcfg.agent].filter(
                    (b) => b != null && typeof b === "object" && !Array.isArray(b)
                  );
                  if (bolumler.length > 0) {
                    let degisti = false;
                    for (const bolum of bolumler) {
                      for (const ajan of Object.keys(chains)) {
                        try {
                          if (!(ajan in bolum)) continue; // yeni ajan anahtari EKLENMEZ
                          const blk = bolum[ajan];
                          if (blk == null || typeof blk !== "object") continue;
                          const prim = primYazDegeri(chains[ajan]?.primary, blk.model);
                          if (!prim) continue;
                          if (!hostGuncel.includes(ajan)) hostGuncel.push(ajan);
                          if (blk.model !== prim) {
                            blk.model = prim;
                            degisti = true;
                          }
                        } catch {}
                      }
                    }
                    if (degisti) {
                      try {
                        await fs.copyFile(hostYolu, `${hostYolu}.model-router.bak`);
                        backups.push(`${hostYolu}.model-router.bak`);
                      } catch {
                        notes.push("host yedegi alinamadi; host degistirilmedi");
                        degisti = false;
                      }
                      if (degisti) {
                        try {
                          await fs.writeFile(hostYolu, JSON.stringify(hcfg, null, 2), "utf8");
                        } catch {
                          notes.push("host yazilamadi");
                        }
                      }
                    }
                  } else {
                    notes.push("host config'te agents/agent bolumu yok; host guncellenmedi");
                  }
                } else {
                  // JSONC (yorumlu) dususu: blok-kapsamli regex ile sadece model degeri degisir.
                  // Yeni ajan anahtari EKLENMEZ; dogrulama hedefli geri-okumayla yapilir.
                  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                  let yeni = hham;
                  const dokunulan = [];
                  for (const ajan of Object.keys(chains)) {
                    try {
                      const prim = refStr(chains[ajan]?.primary);
                      if (!prim) continue;
                      const blokRe = new RegExp(`"${esc(ajan)}"\\s*:\\s*\\{[^}]*?"model"\\s*:\\s*"[^"]*"`, "g");
                      let eslesti = false;
                      yeni = yeni.replace(blokRe, (b) => {
                        eslesti = true;
                        try {
                          return b.replace(/("model"\s*:\s*")([^"]*)(")/, (_, p1, eski, p3) => {
                            const yeniDeger = primYazDegeri(chains[ajan]?.primary, eski) ?? prim;
                            return `${p1}${yeniDeger}${p3}`;
                          });
                        } catch {
                          return b;
                        }
                      });
                      if (eslesti) dokunulan.push(ajan);
                    } catch {}
                  }
                  // Dogrulama: dokunulan HER blokta model degeri beklenen primary (veya korunan variant) mi?
                  let gecerli = true;
                  for (const ajan of dokunulan) {
                    try {
                      const blokRe = new RegExp(`"${esc(ajan)}"\\s*:\\s*\\{[^}]*?"model"\\s*:\\s*"([^"]*)"`, "g");
                      let m = null;
                      let bulundu = false;
                      while ((m = blokRe.exec(yeni)) !== null) {
                        bulundu = true;
                        if (!refModelUygun(m[1], chains[ajan]?.primary)) {
                          gecerli = false;
                          break;
                        }
                      }
                      if (!bulundu) {
                        gecerli = false;
                        break;
                      }
                    } catch {
                      gecerli = false;
                      break;
                    }
                  }
                  if (dokunulan.length > 0 && gecerli) {
                    try {
                      await fs.copyFile(hostYolu, `${hostYolu}.model-router.bak`);
                      backups.push(`${hostYolu}.model-router.bak`);
                    } catch {
                      notes.push("host yedegi alinamadi; host degistirilmedi");
                      gecerli = false;
                    }
                    if (gecerli) {
                      try {
                        await fs.writeFile(hostYolu, yeni, "utf8");
                        for (const a of dokunulan) hostGuncel.push(a);
                      } catch {
                        notes.push("host yazilamadi");
                      }
                    }
                  } else if (dokunulan.length > 0) {
                    notes.push("host regex dogrulamasi basarisiz; dosya degistirilmedi");
                  }
                }
              }
            } catch (err) {
              notes.push(`host hatasi: ${hataTemizle(err)}`);
            }
          }
          try {
            await zincirOnbellekYukle();
          } catch {}
          try {
            if (typeof ctx.agent?.reload === "function") {
              await ctx.agent.reload();
              reload = "ok";
            } else {
              reload = "unsupported";
            }
          } catch {
            reload = "failed";
          }
          // Runtime transform ile TUM ajanlara (config blogu olmayanlar dahil) uygulananlar.
          const runtimeApplied = reload === "ok" ? [...runtimeUygulananlar] : [];
          let target = "host";
          try {
            if (o.exists) target = hostGuncel.length > 0 ? "both" : "oh-my";
          } catch {}
          return jsonYanit({ ok: true, target, agents: uygulanan, hostUpdated: hostGuncel, runtimeApplied, reload, backups, notes });
        }
        return { status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) };
      } catch (err) {
        return { status: 500, contentType: "application/json", body: JSON.stringify({ error: hataTemizle(err) }) };
      }
    };
    // Her setup kendi istek isleyicisini kaydeder; istekler EN YENI kayda gider. Eski
    // instance dispose olunca yalnizca kendi kaydi duser, yenisinin kaydi kalir.
    // Liste sinirli tutulur: OpenCode bazi durumlarda eski instance'i dispose etmeden
    // yeniden yukler; sinirsiz buyume bayat ctx kapanislarini bellekte tutardi. Istekler
    // zaten yalnizca en yeni kaydi kullandigi icin eski kayitlar ise yaramaz.
    const benimKayit = { karsila: istekKarsila, logSatir };
    try {
      PAYLASIM.isleyiciler.push(benimKayit);
      while (PAYLASIM.isleyiciler.length > 3) PAYLASIM.isleyiciler.shift();
      PAYLASIM.logSatir = logSatir;
    } catch {}
    // Dispose'da yalnizca kendi kaydini dusur; yeni instance'in kaydi yerinde kalir.
    track(() => {
      try {
        const l = PAYLASIM.isleyiciler;
        if (Array.isArray(l)) {
          const i = l.indexOf(benimKayit);
          if (i >= 0) l.splice(i, 1);
        }
      } catch {}
    });
    // Istek EN YENI kayittan baslar; o kayit hata firlatirsa (reload aninda bayat ctx)
    // bir onceki kayda duser. Sadece firlatilan hatalarda geri donulur — mesru 4xx/5xx
    // yanitlari aynen korunur.
    const istekIsle = async (method, pathname, query, govde) => {
      let liste = [];
      try {
        liste = Array.isArray(PAYLASIM.isleyiciler) ? PAYLASIM.isleyiciler.slice().reverse() : [];
      } catch {}
      if (liste.length === 0) liste = [benimKayit];
      let sonHata = null;
      for (const k of liste) {
        try {
          if (k != null && typeof k.karsila === "function") {
            const yanit = await k.karsila(method, pathname, query, govde);
            try {
              if (typeof k.logSatir === "function")
                await k.logSatir(`${new Date().toISOString()} ${method} ${pathname} ${yanit.status}`);
            } catch {}
            return yanit;
          }
        } catch (err) {
          sonHata = err;
        }
      }
      return {
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: hataTemizle(sonHata ?? new Error("isleyici yok")) }),
      };
    };
    const sunucuyuDurdur = () => {
      const s = PAYLASIM.sunucu;
      PAYLASIM.sunucu = null;
      PAYLASIM.baglanti = "";
      PAYLASIM.port = 0;
      try { if (s != null && typeof s.close === "function") s.close(); } catch {}
      try { if (s != null && typeof s.stop === "function") s.stop(); } catch {}
    };
    // Bind denemeleri: once Bun.serve, sonra node:http. Basarida {sunucu, baglanti},
    // basarisizlikta kod dondurur (EADDRINUSE ayrimi icin).
    const bunBind = () => {
      try {
        if (typeof globalThis.Bun?.serve !== "function") return { sunucu: null, baglanti: "", kod: "yok" };
        const s = globalThis.Bun.serve({
          hostname: "127.0.0.1",
          port: WEB_PORT,
          fetch: async (req) => {
            let pathname = "/";
            let method = "GET";
            let query = {};
            let govde = "";
            try {
              const u = new URL(req.url);
              pathname = u.pathname || "/";
              method = req.method || "GET";
              query = Object.fromEntries(u.searchParams.entries());
              if (method === "POST") {
                try { govde = await req.text(); } catch {}
              }
            } catch {}
            const yanit = await istekIsle(method, pathname, query, govde);
            return new Response(yanit.body, {
              status: yanit.status,
              headers: { "Content-Type": yanit.contentType || "application/json" },
            });
          },
        });
        return { sunucu: s, baglanti: "Bun.serve", kod: "" };
      } catch (err) {
        return { sunucu: null, baglanti: "", kod: err?.code ?? "hata", hata: err };
      }
    };
    const nodeBind = async () => {
      try {
        const http = await import("node:http");
        const srv = http.createServer((req, res) => {
          (async () => {
            let pathname = "/";
            let query = {};
            try {
              const u = new URL(req.url || "/", "http://127.0.0.1");
              pathname = u.pathname || "/";
              query = Object.fromEntries(u.searchParams.entries());
            } catch {}
            const method = req.method || "GET";
            let govde = "";
            if (method === "POST") {
              try {
                govde = await new Promise((resolve) => {
                  let b = "";
                  let asim = false;
                  try {
                    req.on("data", (c) => {
                      try {
                        if (!asim) {
                          b += String(c);
                          if (b.length > 1048576) asim = true;
                        }
                      } catch {}
                    });
                    req.on("end", () => resolve(asim ? "" : b));
                    req.on("error", () => resolve(""));
                  } catch {
                    resolve("");
                  }
                });
              } catch {}
            }
            const yanit = await istekIsle(method, pathname, query, govde);
            res.writeHead(yanit.status, { "Content-Type": yanit.contentType || "application/json" });
            res.end(yanit.body);
          })().catch((err) => {
            try {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: hataTemizle(err) }));
            } catch {}
          });
        });
        await new Promise((resolve, reject) => {
          const onHata = (err) => {
            try { srv.removeListener("listening", onDinle); } catch {}
            reject(err);
          };
          const onDinle = () => {
            try { srv.removeListener("error", onHata); } catch {}
            resolve();
          };
          srv.once("error", onHata);
          srv.once("listening", onDinle);
          srv.listen(WEB_PORT, "127.0.0.1");
        });
        return { sunucu: srv, baglanti: "node:http", kod: "" };
      } catch (err) {
        return { sunucu: null, baglanti: "", kod: err?.code ?? "hata", hata: err };
      }
    };
    let sunucu = null;
    let baglanti = "";
    let paylasildi = false;
    // 1) Ayni surecte daha once bind edilmis dinleyici varsa onu PAYLAS (yeni bind denemesi yok).
    try {
      if (PAYLASIM.sunucu != null) {
        sunucu = PAYLASIM.sunucu;
        baglanti = PAYLASIM.baglanti;
        paylasildi = true;
      }
    } catch {}
    // 2) Yoksa bind et.
    let bindKodu = "";
    if (sunucu == null) {
      const b = bunBind();
      sunucu = b.sunucu;
      baglanti = b.baglanti;
      bindKodu = b.kod;
      if (b.sunucu == null && b.kod !== "yok") {
        try { await logSatir(`${new Date().toISOString()} bind hata (Bun.serve): ${b.kod} ${hataTemizle(b.hata)}`); } catch {}
      }
      if (sunucu == null) {
        const n = await nodeBind();
        sunucu = n.sunucu;
        baglanti = n.baglanti;
        bindKodu = n.kod || bindKodu;
        if (n.sunucu == null) {
          try { await logSatir(`${new Date().toISOString()} bind hata (node:http): ${n.kod} ${hataTemizle(n.hata)}`); } catch {}
        }
      }
    }
    if (sunucu != null) {
      if (paylasildi) {
        try { await logSatir(`${new Date().toISOString()} web paylasildi ${baglanti} 127.0.0.1:${PAYLASIM.port || WEB_PORT}`); } catch {}
      } else {
        try {
          PAYLASIM.sunucu = sunucu;
          PAYLASIM.baglanti = baglanti;
          PAYLASIM.port = WEB_PORT;
        } catch {}
        try { await logSatir(`${new Date().toISOString()} web dinliyor ${baglanti} 127.0.0.1:${WEB_PORT}`); } catch {}
        try { console.log(`[model-router] web http 127.0.0.1:${WEB_PORT} (${baglanti})`); } catch {}
      }
      // Refcount: her setup bir sahiplik tutar; son sahip birakinca dinleyici kapanir.
      // Boylece OpenCode eski instance'i dispose ettiginde yeni instance'in portu OLMEZ.
      try {
        PAYLASIM.sahip = (Number(PAYLASIM.sahip) || 0) + 1;
      } catch {}
      let birakildi = false;
      track(() => {
        if (birakildi) return;
        birakildi = true;
        try {
          PAYLASIM.sahip = Math.max(0, (Number(PAYLASIM.sahip) || 0) - 1);
          if (PAYLASIM.sahip > 0) return;
        } catch {}
        sunucuyuDurdur();
      });
    } else if (bindKodu === "EADDRINUSE") {
      // Port baska bir surecte (ayri opencode penceresi veya artik dev-server). Sessiz kalma:
      // ayni adresi baska bir model-router sunucusu mu tutuyor, ayirt edici tek satir birak.
      try {
        await logSatir(
          `${new Date().toISOString()} port ${WEB_PORT} baska bir surecte (EADDRINUSE);` +
            " bu surecte arayuz yok. Cift opencode penceresini kapatin veya MODEL_ROUTER_PORT ayarlayin."
        );
      } catch {}
    }
  } catch { /* probe asla setup'u devirmez */ }

  // Dispose: tum registration'lar tek noktadan cozulur (senkron).
  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d();
      } catch (err) {
        console.log("[model-router] dispose error", err?.message ?? err);
      }
    }
  };
}

export default { id: "opencode-model-router", setup };
