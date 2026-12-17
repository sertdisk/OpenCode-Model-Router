// Model Router dev sunucusu: mock ctx ile plugini standalone calistirir,
// /api/state + /api/models + /api/save + /api/apply self-testini kosar, sureci acik tutar.
// Kullanim: bun tools\dev-server.mjs   (port override: MODEL_ROUTER_PORT=39999)
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = process.env.MODEL_ROUTER_PORT || "39999";
process.env.MODEL_ROUTER_PORT = PORT;

// Gecici izole dosyalar (gercek config'e DOKUNULMAZ).
const gecici = mkdtempSync(join(tmpdir(), "model-router-dev-"));
const stateYolu = join(gecici, "state.json");
const ohmyYolu = join(gecici, "oh-my-opencode-slim.json");
const hostYolu = join(gecici, "opencode.jsonc");
const webDizini = join(gecici, "web");
process.env.MODEL_ROUTER_STATE_PATH = stateYolu;
process.env.MODEL_ROUTER_OHMY_PATH = ohmyYolu;
process.env.MODEL_ROUTER_HOST_CONFIG = hostYolu;
process.env.MODEL_ROUTER_WEB_DIR = webDizini;

mkdirSync(webDizini, { recursive: true });
writeFileSync(join(webDizini, "index.html"), "<!doctype html><html><body><h1>DEV MARKER</h1></body></html>", "utf8");
writeFileSync(join(webDizini, "app.js"), "/* dev */", "utf8");
writeFileSync(join(webDizini, "style.css"), "/* dev */", "utf8");

// oh-my taslagi: librarian'da string-dizi formati (stil aynalama testi),
// orchestrator preset'te duz string (varsayilan obje formati testi).
writeFileSync(
  ohmyYolu,
  JSON.stringify(
    {
      preset: "dev",
      presets: { dev: { orchestrator: { model: "mock-a/old-model", skills: [] } } },
      agents: { librarian: { model: ["mock-a/m1", "mock-a/m2"] } },
    },
    null,
    2
  ),
  "utf8"
);
// Host taslagi: duz JSON (yapisal yol testi). plan blogu state'te yok -> eklenmemeli.
writeFileSync(
  hostYolu,
  JSON.stringify(
    { agent: { orchestrator: { model: "mock-a/old-model" }, plan: { model: "mock-a/plan-model" } } },
    null,
    2
  ),
  "utf8"
);

// 13 ajan + mevcut atamalar (bazilari bos -> current null; compaction gizli ajani temsil eder).
const AJANLAR = [
  "orchestrator", "explorer", "librarian", "oracle", "designer", "fixer",
  "observer", "council", "councillor", "planner", "reviewer", "researcher", "compaction",
];
const MEVCUT = {
  orchestrator: "mock-a/old-model",
  explorer: { providerID: "mock-b", id: "scout", variant: "high" },
  librarian: "mock-a/m1",
  oracle: "mock-b/think",
  designer: "mock-a/draw",
  fixer: "mock-b/fix",
  observer: "mock-a/watch",
  council: "mock-b/vote",
  councillor: "mock-b/vote2",
  planner: "mock-a/plan",
};
const MODELLER = [
  { providerID: "mock-a", id: "m-alpha", name: "Mock Alpha" },
  { providerID: "mock-a", id: "m1", name: "Mock One" },
  { providerID: "mock-a", id: "team/model-x", name: "Mock Slash" },
  { providerID: "mock-b", id: "scout", name: "Mock Scout" },
  { providerID: "mock-b", id: "think", name: "Mock Think" },
  { providerID: "mock-b", id: "fix", name: "Mock Fix" },
];

const modelRef = (s) => {
  if (s == null) return undefined;
  if (typeof s === "object") return s;
  const i = s.indexOf("/");
  if (i < 1) return undefined;
  return { providerID: s.slice(0, i), id: s.slice(i + 1) };
};
const ajanKayit = new Map(
  AJANLAR.map((id) => [id, { id, name: id, mode: "all", hidden: false, permissions: [], ...(MEVCUT[id] ? { model: modelRef(MEVCUT[id]) } : {}) }])
);
const ajanTransformlari = [];
const ajanEditor = {
  list: () => [...ajanKayit.values()].map((a) => structuredClone(a)),
  get: (id) => (ajanKayit.has(id) ? structuredClone(ajanKayit.get(id)) : undefined),
  update: (id, fn) => {
    if (!ajanKayit.has(id)) return;
    const d = structuredClone(ajanKayit.get(id));
    fn(d);
    ajanKayit.set(id, d);
  },
  remove: (id) => ajanKayit.delete(id),
  default: () => {},
};

let reloadCagrildi = false;
const hooks = new Map();
const switchCagrilari = [];
let komutTanimi = null;
let promptMetni = "";
const ctx = {
  agent: {
    list: async () => ({ location: {}, data: [...ajanKayit.values()].map((a) => structuredClone(a)) }),
    get: async ({ agentID }) => ({ location: {}, data: structuredClone(ajanKayit.get(agentID)) }),
    transform: async (fn) => {
      fn(ajanEditor);
      ajanTransformlari.push(fn);
      return { dispose: async () => {} };
    },
    reload: async () => {
      reloadCagrildi = true;
      for (const fn of ajanTransformlari) fn(ajanEditor);
    },
  },
  command: {
    transform: async (fn) => {
      fn({ add: (def) => { komutTanimi = def; } });
      return { dispose: async () => {} };
    },
  },
  session: {
    hook: async (name, cb) => {
      if (!hooks.has(name)) hooks.set(name, []);
      hooks.get(name).push(cb);
      return { dispose: async () => {} };
    },
    switchModel: async (input) => { switchCagrilari.push(input); },
    prompt: async (input) => { promptMetni = input?.text || ""; },
  },
  model: {
    list: async () => ({
      location: {},
      data: MODELLER.map((m) => ({ ...m, modelID: m.id, enabled: true, status: "active", time: { released: Date.now() } })),
    }),
  },
  provider: { list: async () => ({ location: {}, data: [{ id: "mock-a" }, { id: "mock-b" }] }) },
  plugin: { list: async () => ({ location: {}, data: [{ id: "oh-my-opencode-slim", source: { type: "package", target: "oh-my-opencode-slim" }, state: { status: "active" } }] }) },
};

const taban = `http://127.0.0.1:${PORT}`;
const kisa = (o, n) => {
  try {
    const s = JSON.stringify(o);
    return s.length > n ? `${s.slice(0, n)}...` : s;
  } catch {
    return "?";
  }
};

let dispose = null;
try {
  const plugin = (await import("../src/model-router.js")).default;
  dispose = await plugin.setup(ctx);
} catch (err) {
  console.log(`[dev-server] setup hatasi: ${err?.message ?? err}`);
  process.exit(1);
}

// Sunucu hazir olana kadar bekle.
let hazir = false;
for (let i = 0; i < 50; i++) {
  try {
    const r = await fetch(`${taban}/api/probe`);
    if (r.ok) {
      hazir = true;
      break;
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 100));
}
if (!hazir) {
  console.log("[dev-server] sunucu acilmadi");
  process.exit(1);
}
console.log(`[dev-server] hazir ${taban} (gecici: ${gecici})`);

try {
  // 1) statik
  const kok = await fetch(`${taban}/`);
  const kokMetin = await kok.text();
  console.log(`[test] GET / -> ${kok.status} marker=${kokMetin.includes("DEV MARKER") ? "var" : "YOK"}`);
  const fav = await fetch(`${taban}/favicon.ico`);
  console.log(`[test] GET /favicon.ico -> ${fav.status} (beklenen 204)`);

  // 2) state
  const st = await (await fetch(`${taban}/api/state`)).json();
  console.log(
    `[test] GET /api/state -> ok=${st.ok} version=${st.server?.version} port=${st.server?.port} ` +
      `agents=${st.agents?.length} models=${st.models?.length} ` +
      `catalog=${st.meta?.catalogCount} visible=${st.meta?.visibleCount} hidden=${st.meta?.hiddenCount} ` +
      `hasOhMy=${st.meta?.hasOhMy}`
  );
  console.log(`[test] state ornek ajan: ${kisa(st.agents?.[0], 220)}`);

  // 3) models (+all=1 ayni donmeli; mock kumede gizli yok)
  const m1 = await (await fetch(`${taban}/api/models`)).json();
  const m2 = await (await fetch(`${taban}/api/models?all=1`)).json();
  console.log(
    `[test] GET /api/models -> source=${m1.source} n=${m1.models?.length} counts=${kisa(m1.counts, 80)}`
  );
  console.log(`[test] GET /api/models?all=1 -> n=${m2.models?.length}`);

  // 4) save (id'de slash: ilk "/" bolunur)
  const saveGovde = {
    chains: {
      orchestrator: { primary: "mock-a/team/model-x", secondary: "mock-b/think", tertiary: null },
      librarian: { primary: "mock-a/m1", secondary: null, tertiary: null },
      explorer: { primary: "mock-b/scout", secondary: null, tertiary: null },
      compaction: { primary: "mock-a/m-alpha", secondary: "mock-b/think", tertiary: null },
    },
  };
  const sv = await (
    await fetch(`${taban}/api/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(saveGovde),
    })
  ).json();
  console.log(`[test] POST /api/save -> ${kisa(sv, 200)}`);
  const st2 = await (await fetch(`${taban}/api/state`)).json();
  const ork = (st2.agents || []).find((a) => a.id === "orchestrator");
  console.log(`[test] state zincir dogrulama (orchestrator): ${kisa(ork?.chain, 160)}`);
  const exp = (st2.agents || []).find((a) => a.id === "explorer");
  console.log(`[test] explorer current (varyantli display): ${exp?.current}`);
  const stateHam = JSON.parse(readFileSync(stateYolu, "utf8"));
  const expVar = stateHam.chains?.explorer?.primary?.variant;
  console.log(`[test] explorer variant korumasi (state): ${expVar === "high" ? "TAMAM" : "HATA-" + kisa(expVar, 40)}`);

  // 5) apply (yapisal host yolu)
  const ap = await (await fetch(`${taban}/api/apply`, { method: "POST" })).json();
  console.log(`[test] POST /api/apply -> ${kisa(ap, 400)} reloadCagrildi=${reloadCagrildi}`);
  const ohmySon = JSON.parse(readFileSync(ohmyYolu, "utf8"));
  const hostSon = JSON.parse(readFileSync(hostYolu, "utf8"));
  console.log(`[test] ohmy agents.orchestrator.model: ${kisa(ohmySon.agents?.orchestrator?.model, 200)}`);
  console.log(`[test] ohmy agents.librarian.model (string stil korunmali): ${kisa(ohmySon.agents?.librarian?.model, 200)}`);
  console.log(`[test] ohmy agents.explorer.model (obje+varyantli): ${kisa(ohmySon.agents?.explorer?.model, 200)}`);
  const expModel = ohmySon.agents?.explorer?.model;
  const expOk = Array.isArray(expModel) && expModel.length === 1 && expModel[0]?.id === "mock-b/scout" && expModel[0]?.variant === "high";
  console.log(`[test] explorer oh-my varyant korumasi: ${expOk ? "TAMAM" : "HATA"}`);
  const orkModel = ohmySon.agents?.orchestrator?.model;
  const orkOk = Array.isArray(orkModel) && orkModel.length === 2 && typeof orkModel[0] === "object" && orkModel[0]?.variant === undefined;
  console.log(`[test] orchestrator oh-my obje formu (varyantsiz): ${orkOk ? "TAMAM" : "HATA-" + kisa(orkModel, 120)}`);
  console.log(`[test] ohmy preset korundu mu: ${typeof ohmySon.presets?.dev?.orchestrator?.model === "string" ? "evet" : "HAYIR"}`);
  console.log(`[test] host orchestrator.model: ${hostSon.agent?.orchestrator?.model} plan.model: ${hostSon.agent?.plan?.model} librarian eklendi mi: ${"librarian" in (hostSon.agent || {}) ? "HAYIR-EKLENMIS" : "hayir"}`);
  console.log('[test] ohmy agents.compaction yok (beklenen): ' + ("compaction" in (ohmySon.agents||{}) ? "HAYIR-VAR" : "TAMAM"));
  console.log('[test] host compaction eklenmedi (beklenen): ' + ("compaction" in (hostSon.agent||{}) ? "HAYIR-VAR" : "TAMAM"));
  console.log('[test] apply agents listesi compaction iceriyor mu: ' + ((ap.agents||[]).includes('compaction') ? 'HAYIR-VAR' : 'TAMAM'));
  console.log(`[test] runtimeApplied (compaction dahil): ${ap.runtimeApplied?.includes("compaction") ? "TAMAM" : "HATA-" + kisa(ap.runtimeApplied, 120)}`);
  const compState = (await (await fetch(`${taban}/api/state`)).json()).agents?.find((a) => a.id === "compaction");
  console.log(`[test] compaction runtime modeli: ${compState?.current} (beklenen mock-a/m-alpha)`);

  // 5b) /model-router komutu 2.6.x model.list'ten secenek uretir
  if (typeof komutTanimi?.execute === "function") {
    await komutTanimi.execute({ sessionID: "dev-cmd", prompt: { text: "/model-router" }, delivery: "steer" });
    console.log(`[test] /model-router secenek listesi: ${promptMetni.includes("mock-a/m-alpha") ? "TAMAM" : "HATA-yok"}`);
  } else {
    console.log("[test] /model-router komutu kayitli degil: HATA");
  }

  // 5c) retry fallback: oh-my'nin yonetmedigi compaction icin router switch eder
  const retryEv = {
    sessionID: "dev-retry",
    agent: "compaction",
    model: { providerID: "mock-a", id: "m-alpha" },
    error: { type: "provider.rate-limit", status: 429, message: "429" },
    attempt: 1,
    decision: { retry: false },
  };
  for (const cb of hooks.get("retry") || []) await cb(retryEv);
  const sc = switchCagrilari.at(-1);
  console.log(`[test] retry fallback: ${retryEv.decision?.retry === true && sc?.model?.providerID === "mock-b" && sc?.model?.id === "think" ? "TAMAM" : "HATA-" + kisa({ decision: retryEv.decision, switch: sc }, 140)}`);

  // 6) apply regex dususu: host'a yorum ekle (JSON.parse basarisiz) ve tekrar uygula
  writeFileSync(hostYolu, `{\n  // yorum: regex dususu testi\n  "agent": {\n    "orchestrator": {\n      "model": "mock-a/old-model"\n    }\n  }\n}\n`, "utf8");
  const ap2 = await (await fetch(`${taban}/api/apply`, { method: "POST" })).json();
  const hostHam = readFileSync(hostYolu, "utf8");
  const rx = /"orchestrator"\s*:\s*\{[^}]*?"model"\s*:\s*"([^"]*)"/.exec(hostHam);
  console.log(`[test] regex dususu apply -> target=${ap2.target} hostUpdated=${kisa(ap2.hostUpdated, 60)} model=${rx?.[1]} notes=${kisa(ap2.notes, 160)}`);

  // 7) hatali save (400 beklenir)
  const kotu = await fetch(`${taban}/api/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chains: { x: { primary: "slashsiz" } } }),
  });
  console.log(`[test] POST /api/save (hatali) -> status=${kotu.status} (beklenen 400)`);
} catch (err) {
  console.log(`[dev-server] self-test hatasi: ${err?.message ?? err}`);
}

console.log(`[dev-server] self-test bitti; sunucu acik (${taban}). Kapatmak icin Ctrl+C.`);
setInterval(() => {}, 1 << 30);
const kapat = () => {
  try {
    if (typeof dispose === "function") dispose();
  } catch {}
  process.exit(0);
};
process.on("SIGINT", kapat);
process.on("SIGTERM", kapat);
