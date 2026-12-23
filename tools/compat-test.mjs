// OpenCode 2.6.x plugin API uyumluluk + islev testi (izole gecici dosyalar; gercek config'e dokunmaz).
// Kullanim: node tools/compat-test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.MODEL_ROUTER_TEST_PORT || "39997");
process.env.MODEL_ROUTER_PORT = String(PORT);

const AJANLAR = [
  "orchestrator", "explorer", "librarian", "oracle", "designer", "fixer",
  "observer", "build", "plan", "compaction", "summary", "title",
];
const MODELLER = [
  { providerID: "mock-a", id: "m-alpha", name: "Mock Alpha" },
  { providerID: "mock-a", id: "m1", name: "Mock One" },
  { providerID: "mock-a", id: "team/model-x", name: "Mock Slash" },
  { providerID: "mock-b", id: "scout", name: "Mock Scout" },
  { providerID: "mock-b", id: "think", name: "Mock Think" },
  { providerID: "mock-b", id: "fix", name: "Mock Fix" },
];

function ref(s) {
  if (s == null) return undefined;
  if (typeof s === "object") return s;
  const i = s.indexOf("/");
  if (i < 1) return undefined;
  const rest = s.slice(i + 1);
  const h = rest.indexOf("#");
  if (h > 0) return { providerID: s.slice(0, i), id: rest.slice(0, h), variant: rest.slice(h + 1) };
  return { providerID: s.slice(0, i), id: rest };
}

function makeCtx({ ohmyAktif }) {
  const ajanlar = new Map(
    AJANLAR.map((id) => [id, { id, name: id, mode: "all", hidden: false, permissions: [], request: { settings: {}, headers: {}, body: {} } }])
  );
  const ilkAtama = {
    orchestrator: "mock-a/old-model",
    explorer: { providerID: "mock-b", id: "scout", variant: "high" },
    librarian: "mock-a/m1",
    observer: { providerID: "mock-a", id: "m-alpha", variant: "high" },
    build: "mock-a/old-model",
    plan: "mock-a/old-model",
  };
  for (const [id, m] of Object.entries(ilkAtama)) ajanlar.get(id).model = ref(m);

  const transforms = [];
  const editor = {
    list: () => [...ajanlar.values()].map((a) => structuredClone(a)),
    get: (id) => (ajanlar.has(id) ? structuredClone(ajanlar.get(id)) : undefined),
    update: (id, fn) => {
      if (!ajanlar.has(id)) return; // plugin'nin yeni ajan yaratmadigini da test etmis oluruz
      const draft = structuredClone(ajanlar.get(id));
      fn(draft);
      ajanlar.set(id, draft);
    },
    remove: (id) => ajanlar.delete(id),
    default: () => {},
  };
  let reloadSayisi = 0;
  const agent = {
    list: async () => ({ location: {}, data: [...ajanlar.values()].map((a) => structuredClone(a)) }),
    get: async ({ agentID }) => ({ location: {}, data: structuredClone(ajanlar.get(agentID)) }),
    transform: async (fn) => {
      fn(editor);
      transforms.push(fn);
      return { dispose: async () => {} };
    },
    reload: async () => {
      reloadSayisi++;
      for (const fn of transforms) fn(editor);
    },
  };

  const hooks = new Map();
  const switchCalls = [];
  const promptCalls = [];
  const session = {
    hook: async (name, cb) => {
      if (!hooks.has(name)) hooks.set(name, []);
      hooks.get(name).push(cb);
      return { dispose: async () => {} };
    },
    switchModel: async (input) => {
      switchCalls.push(input);
    },
    prompt: async (input) => {
      promptCalls.push(input);
    },
  };

  let commandDef = null;
  const command = {
    transform: async (fn) => {
      fn({ add: (def) => { commandDef = def; } });
      return { dispose: async () => {} };
    },
  };

  const model = {
    list: async () => ({
      location: {},
      data: MODELLER.map((m) => ({
        ...m,
        modelID: m.id,
        enabled: true,
        status: "active",
        time: { released: Date.now() },
      })),
    }),
  };
  const provider = {
    list: async () => ({ location: {}, data: [{ id: "mock-a" }, { id: "mock-b" }] }),
  };
  const plugin = {
    list: async () => ({
      location: {},
      data: ohmyAktif
        ? [{ id: "oh-my-opencode-slim", source: { type: "package", target: "oh-my-opencode-slim" }, state: { status: "active" } }]
        : [{ id: "opencode-model-router", source: { type: "local" }, state: { status: "active" } }],
    }),
  };

  return {
    ctx: { agent, session, command, model, provider, plugin },
    durum: { ajanlar, hooks, switchCalls, promptCalls, getCommandDef: () => commandDef, getReload: () => reloadSayisi },
  };
}

async function retryCalistir(durum, event) {
  const liste = durum.hooks.get("retry") || [];
  for (const cb of liste) await cb(event);
}

const gecici = mkdtempSync(join(tmpdir(), "model-router-compat-"));
const web = join(gecici, "web");
mkdirSync(web, { recursive: true });
for (const f of ["index.html", "app.js", "style.css"]) writeFileSync(join(web, f), f === "index.html" ? "<h1>OK</h1>" : "/* */", "utf8");
const stateYolu = join(gecici, "state.json");
const ohmyYolu = join(gecici, "oh-my-opencode-slim.json");
const hostYolu = join(gecici, "opencode.jsonc");
process.env.MODEL_ROUTER_STATE_PATH = stateYolu;
process.env.MODEL_ROUTER_OHMY_PATH = ohmyYolu;
process.env.MODEL_ROUTER_HOST_CONFIG = hostYolu;
process.env.MODEL_ROUTER_WEB_DIR = web;

const ilkState = {
  version: 1,
  updatedAt: new Date().toISOString(),
  chains: {
    orchestrator: {
      primary: { providerID: "mock-a", id: "m-alpha" },
      secondary: { providerID: "mock-b", id: "think" },
      tertiary: { providerID: "mock-a", id: "m1" },
    },
    build: {
      primary: { providerID: "mock-a", id: "m1" },
      secondary: { providerID: "mock-b", id: "fix" },
      tertiary: { providerID: "mock-b", id: "think" },
    },
    compaction: {
      primary: { providerID: "mock-a", id: "m-alpha" },
      secondary: { providerID: "mock-b", id: "think" },
      tertiary: null,
    },
    explorer: {
      primary: { providerID: "mock-b", id: "scout", variant: "high" },
      secondary: null,
      tertiary: null,
    },
    observer: {
      primary: { providerID: "mock-a", id: "m-alpha" },
      secondary: null,
      tertiary: null,
    },
  },
};
writeFileSync(stateYolu, JSON.stringify(ilkState, null, 2), "utf8");
writeFileSync(
  ohmyYolu,
  JSON.stringify(
    {
      preset: "dev",
      presets: { dev: { orchestrator: { model: "mock-a/preset-old", skills: [] } } },
      agents: { librarian: { model: ["mock-a/m1", "mock-a/m2"] } },
      fallback: { enabled: true, maxRetries: 1, retryDelayMs: 500 },
    },
    null,
    2
  ),
  "utf8"
);
writeFileSync(
  hostYolu,
  JSON.stringify(
    {
      agents: {
        orchestrator: { model: "mock-a/host-old" },
        build: { model: "mock-a/host-old" },
      },
      agent: {
        plan: { model: "mock-a/plan-old" },
        orchestrator: { model: "mock-a/legacy-old" },
      },
    },
    null,
    2
  ),
  "utf8"
);

const taban = `http://127.0.0.1:${PORT}`;
let gecen = 0;
let kalan = 0;
const kontrol = (ad, kosul, detay = "") => {
  if (kosul) {
    gecen++;
    console.log(`PASS ${ad}`);
  } else {
    kalan++;
    console.log(`FAIL ${ad}${detay ? ` -> ${detay}` : ""}`);
  }
};

const plugin = (await import("../src/model-router.js")).default;
const { ctx, durum } = makeCtx({ ohmyAktif: true });
const dispose = await plugin.setup(ctx);
await new Promise((r) => setTimeout(r, 300));

try {
  // 1) 2.6.x API: agent.list ({location,data}) + model.list + transform senkron
  const st = await (await fetch(`${taban}/api/state`)).json();
  kontrol("GET /api/state 200 + ok", st.ok === true && st.server?.version === "0.4.1");
  kontrol("agent.list'ten 12 ajan", Array.isArray(st.agents) && st.agents.length === 12, `agents=${st.agents?.length}`);
  const ork = st.agents.find((a) => a.id === "orchestrator");
  kontrol("agent.current model objesinden okunuyor", ork?.current === "mock-a/m-alpha", `current=${ork?.current}`);
  const comp = st.agents.find((a) => a.id === "compaction");
  kontrol("config blogu olmayan compaction runtime transform ile atandi", comp?.current === "mock-a/m-alpha", `current=${comp?.current}`);
  const exp = st.agents.find((a) => a.id === "explorer");
  kontrol("variant agent.list model objesinden korunuyor", exp?.current === "mock-b/scout/high", `current=${exp?.current}`);
  const obs = st.agents.find((a) => a.id === "observer");
  kontrol("transform ayni modelin mevcut variant'ini korur", obs?.current === "mock-a/m-alpha/high", `current=${obs?.current}`);
  kontrol("model.list dari {data} normalize edildi (6 model)", st.meta?.catalogCount === 6, `catalog=${st.meta?.catalogCount}`);
  kontrol("hasOhMy plugin+dosya sinyali", st.meta?.hasOhMy === true);

  // 2) /model-router komutu katalogu ctx.model.list'ten aliyor (eski ctx.catalog degil)
  const def = durum.getCommandDef();
  kontrol("/model-router komutu kayitli", def?.name === "model-router");
  await def.execute({ sessionID: "s-cmd", prompt: { text: "/model-router" }, delivery: "steer" });
  const cmdText = durum.promptCalls[0]?.text || "";
  kontrol("komut prompt olustu (delivery korundu)", durum.promptCalls.length === 1 && durum.promptCalls[0].delivery === "steer");
  kontrol("komut model secenekleri dolu (mock-a/m-alpha)", cmdText.includes("mock-a/m-alpha"), cmdText.slice(0, 120));
  kontrol("komut 'katalog yok' yedegine dusmedi", !cmdText.includes("Kesfedilmis model katalogu yok"));

  // 3) /api/apply: oh-my + host (V2 agents + legacy agent) + runtime transform
  const ap = await (await fetch(`${taban}/api/apply`, { method: "POST" })).json();
  kontrol("apply ok", ap.ok === true);
  kontrol("apply reload ok", ap.reload === "ok", `reload=${ap.reload}`);
  kontrol("runtimeApplied build+compaction iceriyor", Array.isArray(ap.runtimeApplied) && ap.runtimeApplied.includes("build") && ap.runtimeApplied.includes("compaction"), JSON.stringify(ap.runtimeApplied));
  const ohmySon = JSON.parse(readFileSync(ohmyYolu, "utf8"));
  const orkModel = ohmySon.agents?.orchestrator?.model;
  kontrol("oh-my orchestrator zinciri 3 adim", Array.isArray(orkModel) && orkModel.length === 3 && orkModel[0]?.id === "mock-a/m-alpha" && orkModel[2]?.id === "mock-a/m1", JSON.stringify(orkModel));
  kontrol("oh-my bilinmeyen ajan (build) yazilmadi", !("build" in (ohmySon.agents || {})));
  kontrol("oh-my preset korundu", typeof ohmySon.presets?.dev?.orchestrator?.model === "string");
  const hostSon = JSON.parse(readFileSync(hostYolu, "utf8"));
  kontrol("host V2 agents.orchestrator.model guncellendi", hostSon.agents?.orchestrator?.model === "mock-a/m-alpha");
  kontrol("host V2 agents.build.model guncellendi", hostSon.agents?.build?.model === "mock-a/m1");
  kontrol("host legacy agent.orchestrator.model guncellendi", hostSon.agent?.orchestrator?.model === "mock-a/m-alpha");
  kontrol("host config'te olmayan plan dokunulmadan kaldi", hostSon.agent?.plan?.model === "mock-a/plan-old");
  const st2 = await (await fetch(`${taban}/api/state`)).json();
  const build2 = st2.agents.find((a) => a.id === "build");
  kontrol("apply sonrasi build runtime modeli m1", build2?.current === "mock-a/m1", `current=${build2?.current}`);
  kontrol("apply sonrasi compaction runtime modeli m-alpha", st2.agents.find((a) => a.id === "compaction")?.current === "mock-a/m-alpha");

  // 4) retry fallback: oh-my yonetmeyen ajan (build) icin router akisi
  const buildEvent1 = {
    sessionID: "s-build",
    agent: "build",
    model: { providerID: "mock-a", id: "m1" },
    error: { type: "provider.rate-limit", status: 429, message: "429 rate limit" },
    attempt: 1,
    decision: { retry: false },
  };
  const oncekiSwitch = durum.switchCalls.length;
  await retryCalistir(durum, buildEvent1);
  kontrol("router fallback build:m1 -> secondary mock-b/fix", durum.switchCalls.length === oncekiSwitch + 1 && durum.switchCalls.at(-1)?.model?.providerID === "mock-b" && durum.switchCalls.at(-1)?.model?.id === "fix", JSON.stringify(durum.switchCalls.at(-1)));
  kontrol("router retry karari {retry:true,delay:0}", buildEvent1.decision?.retry === true && buildEvent1.decision?.delay === 0);
  const buildEvent2 = {
    sessionID: "s-build",
    agent: "build",
    model: { providerID: "mock-b", id: "fix" },
    error: { type: "provider.internal", status: 500, message: "internal server error" },
    attempt: 2,
    decision: { retry: false },
  };
  await retryCalistir(durum, buildEvent2);
  kontrol("router fallback ikinci adim -> tertiary mock-b/think", durum.switchCalls.at(-1)?.model?.id === "think" && buildEvent2.decision?.retry === true);
  const beforeExhaust = durum.switchCalls.length;
  const buildEvent3 = {
    sessionID: "s-build",
    agent: "build",
    model: { providerID: "mock-b", id: "think" },
    error: { type: "provider.internal", status: 500, message: "internal server error" },
    attempt: 3,
    decision: { retry: false },
  };
  await retryCalistir(durum, buildEvent3);
  kontrol("zincir tukendiginde ekstra switch yok", durum.switchCalls.length === beforeExhaust && buildEvent3.decision?.retry === false);

  // invalid-request (or. topP uyumsuzlugu) da yedek modele gecirir
  const buildInv = {
    sessionID: "s-build-nr",
    agent: "build",
    model: { providerID: "mock-a", id: "m1" },
    error: { type: "provider.invalid-request", status: 400, message: "topP: requires a native Responses target" },
    attempt: 1,
    decision: { retry: false },
  };
  await retryCalistir(durum, buildInv);
  kontrol("invalid-request'ta da fallback switch", buildInv.decision?.retry === true && durum.switchCalls.at(-1)?.model?.id === "fix");

  // kullanici iptalinde fallback yok
  const abortEv = {
    sessionID: "s-abort",
    agent: "build",
    model: { providerID: "mock-a", id: "m1" },
    error: { type: "provider.aborted", message: "aborted" },
    attempt: 1,
    decision: { retry: false },
  };
  const beforeAbort = durum.switchCalls.length;
  await retryCalistir(durum, abortEv);
  kontrol("abort'ta fallback yok", durum.switchCalls.length === beforeAbort && abortEv.decision?.retry === false);

  // oh-my yonettigi ajan (orchestrator) icin router susar (cift mudahale yok)
  const orkEv = {
    sessionID: "s-ork",
    agent: "orchestrator",
    model: { providerID: "mock-a", id: "m-alpha" },
    error: { type: "provider.rate-limit", status: 429, message: "429" },
    attempt: 1,
    decision: { retry: false },
  };
  const beforeOrk = durum.switchCalls.length;
  await retryCalistir(durum, orkEv);
  kontrol("oh-my yonettigi ajan icin router switch etmez", durum.switchCalls.length === beforeOrk);

  // 5) save: variant korumasi + silme/ekleme
  const save = await (await fetch(`${taban}/api/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chains: { explorer: { primary: "mock-b/scout", secondary: "mock-a/m1", tertiary: null } } }),
  })).json();
  kontrol("POST /api/save ok", save.ok === true);
  const stateSon = JSON.parse(readFileSync(stateYolu, "utf8"));
  kontrol("save explorer variant korundu", stateSon.chains?.explorer?.primary?.variant === "high");

  // 5b) JSONC (yorumlu) host config: regex dususu hem V2 agents hem legacy agent blogunu gunceller
  writeFileSync(
    hostYolu,
    `{\n  // yorum: regex dususu testi\n  "agents": {\n    "orchestrator": { "model": "old/a" },\n    "build": { "model": "old/b" }\n  },\n  "agent": {\n    "orchestrator": { "model": "old/c" }\n  }\n}\n`,
    "utf8"
  );
  const ap3 = await (await fetch(`${taban}/api/apply`, { method: "POST" })).json();
  const hostHam = readFileSync(hostYolu, "utf8");
  const rxModels = [...hostHam.matchAll(/"orchestrator"\s*:\s*\{[^}]*?"model"\s*:\s*"([^"]*)"/g)].map((m) => m[1]);
  kontrol("JSONC regex apply ok", ap3.ok === true && ap3.hostUpdated?.includes("orchestrator"), JSON.stringify({ notes: ap3.notes }));
  kontrol("JSONC regex hem agents hem agent orchestrator guncelledi", rxModels.length === 2 && rxModels.every((x) => x === "mock-a/m-alpha"), JSON.stringify(rxModels));
  kontrol("JSONC regex build guncelledi", /"build"\s*:\s*\{[^}]*?"model"\s*:\s*"mock-a\/m1"/.test(hostHam));
} finally {
  try { dispose(); } catch {}
}

// 6) oh-my plugin aktif DEGILKEN (dosya var olsa bile) router kendi fallback'ini yonetir
await new Promise((r) => setTimeout(r, 350));
{
  const { ctx: ctx2, durum: durum2 } = makeCtx({ ohmyAktif: false });
  const dispose2 = await plugin.setup(ctx2);
  await new Promise((r) => setTimeout(r, 250));
  try {
    const orkEv = {
      sessionID: "s-ork2",
      agent: "orchestrator",
      model: { providerID: "mock-a", id: "m-alpha" },
      error: { type: "provider.rate-limit", status: 429, message: "429" },
      attempt: 1,
      decision: { retry: false },
    };
    await retryCalistir(durum2, orkEv);
    kontrol("oh-my plugin yokken router orchestrator fallback yapar", orkEv.decision?.retry === true && durum2.switchCalls.at(-1)?.model?.id === "think", JSON.stringify(durum2.switchCalls.at(-1)));
  } finally {
    try { dispose2(); } catch {}
  }
}

// 7) oh-my JSONC config (yorumlu) + oh-my fallback kapali davranisi
await new Promise((r) => setTimeout(r, 350));
{
  const ohmyJsoncYolu = join(gecici, "oh-my-opencode-slim.jsonc");
  process.env.MODEL_ROUTER_OHMY_PATH = ohmyJsoncYolu;
  writeFileSync(
    ohmyJsoncYolu,
    `{\n  // yorum: JSONC oh-my\n  "agents": {\n    "orchestrator": { "model": [{"id":"mock-a/m-alpha"},{"id":"mock-b/think"}] },\n  },\n  "fallback": { "enabled": true },\n}\n`,
    "utf8"
  );
  writeFileSync(stateYolu, JSON.stringify({
    version: 1,
    chains: {
      orchestrator: { primary: { providerID: "mock-a", id: "m-alpha" }, secondary: { providerID: "mock-b", id: "think" }, tertiary: null },
      build: { primary: { providerID: "mock-a", id: "m1" }, secondary: { providerID: "mock-b", id: "fix" }, tertiary: null },
    },
  }), "utf8");
  const { ctx: ctx3, durum: d3 } = makeCtx({ ohmyAktif: true });
  const disp3 = await plugin.setup(ctx3);
  await new Promise((r) => setTimeout(r, 250));
  try {
    const ev = {
      sessionID: "s-jsonc",
      agent: "orchestrator",
      model: { providerID: "mock-a", id: "m-alpha" },
      error: { type: "provider.rate-limit", status: 429, message: "429" },
      attempt: 1,
      decision: { retry: false },
    };
    await retryCalistir(d3, ev);
    kontrol("JSONC oh-my zinciri: router susar", d3.switchCalls.length === 0 && ev.decision?.retry === false);
    const ap3 = await (await fetch(`${taban}/api/apply`, { method: "POST" })).json();
    const parsed = JSON.parse(readFileSync(ohmyJsoncYolu, "utf8"));
    kontrol("JSONC oh-my apply dosyayi gunceller", ap3.ok === true && parsed.agents?.orchestrator?.model?.length === 2 && existsSync(ohmyJsoncYolu + ".model-router.bak"));
    writeFileSync(ohmyJsoncYolu, JSON.stringify({ agents: { orchestrator: { model: [{ id: "mock-a/m-alpha" }, { id: "mock-b/think" }] } }, fallback: { enabled: false } }), "utf8");
    const ev2 = {
      sessionID: "s-jsonc-2",
      agent: "orchestrator",
      model: { providerID: "mock-a", id: "m-alpha" },
      error: { type: "provider.rate-limit", status: 429, message: "429" },
      attempt: 1,
      decision: { retry: false },
    };
    await retryCalistir(d3, ev2);
    kontrol("oh-my fallback kapali: router devralir", d3.switchCalls.length === 1 && d3.switchCalls[0]?.model?.id === "think" && ev2.decision?.retry === true);
  } finally {
    try { disp3(); } catch {}
  }
}

console.log(kalan === 0 ? `SONUC: TUM TESTLER GECTI (${gecen})` : `SONUC: ${kalan} TEST BASARISIZ (${gecen} gecti)`);
process.exit(kalan === 0 ? 0 : 1);
