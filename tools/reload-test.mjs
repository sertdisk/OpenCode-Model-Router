// Regresyon testi: plugin yeniden yukleme sirasinda web sunucusu olmemeli.
//
// Gercek OpenCode davranisi: plugin dosyasi degistiginde YENI setup cagrilir, ESKI instance
// ancak ondan SONRA dispose edilir. Eski kodda yeni setup EADDRINUSE alip sessizce
// vazgeciyor, ardindan eski dispose portu kapatiyordu -> http://127.0.0.1:37337 tamamen
// oluyordu (canli log: 463 basarili bind / 2494 EADDRINUSE).
//
// Kullanim: node tools/reload-test.mjs   (port override: MODEL_ROUTER_TEST_PORT=39998)
// Gercek config'e DOKUNULMAZ: tum yollar gecici dizine yonlendirilir.
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.MODEL_ROUTER_TEST_PORT || "39998");
process.env.MODEL_ROUTER_PORT = String(PORT);

const bura = dirname(fileURLToPath(import.meta.url));
const gecici = mkdtempSync(join(tmpdir(), "model-router-reload-"));
const web = join(gecici, "web");
mkdirSync(web, { recursive: true });
writeFileSync(join(web, "index.html"), "<!doctype html><html><body><h1>RELOAD TEST</h1></body></html>", "utf8");
writeFileSync(join(web, "app.js"), "/* reload test */", "utf8");
writeFileSync(join(web, "style.css"), "/* reload test */", "utf8");
process.env.MODEL_ROUTER_STATE_PATH = join(gecici, "state.json");
process.env.MODEL_ROUTER_OHMY_PATH = join(gecici, "oh-my-opencode-slim.json");
process.env.MODEL_ROUTER_HOST_CONFIG = join(gecici, "opencode.json");
process.env.MODEL_ROUTER_WEB_DIR = web;

const ajanlar = [
  { id: "orchestrator", name: "orchestrator", mode: "all", hidden: false, permissions: [] },
  { id: "explorer", name: "explorer", mode: "all", hidden: false, permissions: [] },
];
const editor = {
  list: () => ajanlar,
  get: (id) => ajanlar.find((a) => a.id === id),
  update: (id, fn) => {
    const a = ajanlar.find((x) => x.id === id);
    if (a) fn(a);
  },
  remove: () => {},
  default: () => {},
};
const ctx = {
  agent: {
    list: async () => ({ location: {}, data: ajanlar }),
    get: async ({ agentID }) => ({ location: {}, data: ajanlar.find((a) => a.id === agentID) }),
    transform: async (fn) => {
      fn(editor);
      return { dispose: async () => {} };
    },
    reload: async () => {},
  },
  command: { transform: async (fn) => { fn({ add: () => {} }); return { dispose: async () => {} }; } },
  session: {
    hook: async () => ({ dispose: async () => {} }),
    switchModel: async () => {},
    prompt: async () => {},
  },
  model: { list: async () => ({ location: {}, data: [{ providerID: "mock", id: "m1", name: "Mock", enabled: true, status: "active" }] }) },
};

const taban = `http://127.0.0.1:${PORT}`;
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
let hata = 0;

const durum = async () => {
  try {
    const r = await fetch(`${taban}/api/state`);
    if (r.status !== 200) return { acik: false, detay: `HTTP ${r.status}` };
    const j = await r.json();
    return { acik: true, detay: `HTTP 200 ok=${j.ok} agents=${j.agents?.length}` };
  } catch (e) {
    return { acik: false, detay: `ULASILAMADI (${e?.cause?.code ?? e?.message})` };
  }
};
const kontrol = async (etiket, beklenenAcik) => {
  const d = await durum();
  const gecti = d.acik === beklenenAcik;
  if (!gecti) hata++;
  console.log(`${gecti ? "PASS" : "FAIL"} ${etiket} -> ${d.detay} (beklenen ${beklenenAcik ? "ACIK" : "kapali"})`);
};

const plugin = (await import("../src/model-router.js")).default;

// === Senaryo A: OpenCode'un gercek yeniden yukleme sirasi (ASIL REGRESYON).
{
  const d1 = await plugin.setup(ctx);
  await bekle(350);
  await kontrol("A1 setup#1", true);

  const d2 = await plugin.setup(ctx);
  await bekle(350);
  await kontrol("A2 setup#2 — eski hala ayakta", true);

  d1();
  await bekle(400);
  await kontrol("A3 dispose(eski) — port OLMEMELI", true);

  d2();
  await bekle(400);
  await kontrol("A4 dispose(yeni) = son sahip — kapanmali", false);
}

// === Senaryo B: yalnizca yeni instance olurse eski sahiplik surdurur.
{
  const d1 = await plugin.setup(ctx);
  await bekle(350);
  const d2 = await plugin.setup(ctx);
  await bekle(350);
  await kontrol("B1 setup#1 + setup#2", true);

  d2();
  await bekle(400);
  await kontrol("B2 dispose(yeni) — eski sahip surer", true);

  d1();
  await bekle(400);
  await kontrol("B3 dispose(eski) = son sahip — kapanmali", false);
}

// === Senaryo C: tamamen kapandiktan sonra yeni setup yeniden bind edebilmeli.
{
  await bekle(200);
  const d1 = await plugin.setup(ctx);
  await bekle(500);
  await kontrol("C1 kapaliyken yeniden setup — bind edebilmeli", true);
  d1();
  await bekle(400);
  await kontrol("C2 dispose", false);
}

// === Senaryo D: cift dispose refcount sizintisi yaratmamali.
{
  const d1 = await plugin.setup(ctx);
  await bekle(350);
  const d2 = await plugin.setup(ctx);
  await bekle(350);
  d1();
  d1(); // ikinci cagri no-op olmali
  await bekle(400);
  await kontrol("D1 cift dispose(eski) — hala ACIK", true);
  d2();
  await bekle(400);
  await kontrol("D2 dispose(yeni) = son sahip", false);
}

console.log(hata === 0 ? "SONUC: TUM TESTLER GECTI" : `SONUC: ${hata} TEST BASARISIZ`);
process.exit(hata === 0 ? 0 : 1);
