/* =====================================================================
   NUVEM — funções do sistema que precisam sair para a internet
   (o que antes rodava no Apps Script e não cabe no banco):
     · noticias / radarAgora / cron  → radar de notícias (Google News + RSS + YouTube)
     · testarFonte / sugerirFontes   → cadastro de fontes do radar
     · atas / ataFeita               → pasta "Nortmont — atas para o sistema" no Google Drive
   Quem chama é o navegador, com o login do Supabase, ou o agendamento
   diário do banco (acao "cron", com o segredo da tabela segredos).
   ===================================================================== */
import { createClient } from "npm:@supabase/supabase-js@2";
import { XMLParser } from "npm:fast-xml-parser@4";

const URL_SB = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(URL_SB, SERVICE, { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { ...CORS, "Content-Type": "application/json" } });

const NOT_DIAS = 7, NOT_POR_FONTE = 10, NOT_GUARDA = 30, NOT_MIN = 30, NOT_FONTES = 12;
const SUG_VEICULOS = 10;
const SUG_CAMINHOS = ["/feed", "/rss", "/feed/", "/rss.xml", "/feed.xml", "/index.xml", "/blog/feed"];
const NEG_PADRAO = "tributação, reforma tributária, imposto, gestão, mercado, tendência, regulamentação, investimento, faturamento, crescimento";
const RUIDO_PADRAO = "obituário, faleceu, nota de pesar, velório, acidente, morreu, crime, polícia, preso, sorteio, novela, celebridade";
const PASTA_ATAS = "Nortmont — atas para o sistema";

type Item = { titulo: string; link: string; fonte: string; data: string; site: string };

/* ---------------- leitura de feeds ---------------- */
async function baixar(url: string, ms = 12000): Promise<Response> {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { redirect: "follow", signal: ctl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; NortmontRadar/1.0)" } });
  } finally { clearTimeout(t); }
}
const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@", textNodeName: "#t", removeNSPrefix: true });
const lista = <T>(x: T | T[] | undefined): T[] => x == null ? [] : Array.isArray(x) ? x : [x];
const txt = (x: unknown): string => {
  if (x == null) return "";
  if (typeof x === "object") return String((x as Record<string, unknown>)["#t"] ?? "").trim();
  return String(x).trim();
};
const dataISO = (s: string) => { const d = new Date(s); return isNaN(d.getTime()) ? "" : d.toISOString(); };

function lerFeedXml(texto: string): Item[] {
  const doc = xml.parse(texto);
  const canal = doc?.rss?.channel ?? doc?.RDF?.channel;
  if (canal) {
    const itens = lista(doc?.rss?.channel?.item ?? doc?.RDF?.item);
    return itens.map((it: Record<string, unknown>) => {
      const src = it.source as Record<string, unknown> | string | undefined;
      const fonte = txt(src);
      const site = typeof src === "object" && src ? String(src["@url"] ?? "") : "";
      let titulo = txt(it.title);
      if (fonte && titulo.endsWith(" - " + fonte)) titulo = titulo.slice(0, -(fonte.length + 3));
      return { titulo, link: txt(it.link), fonte, data: dataISO(txt(it.pubDate)), site };
    }).filter((x) => x.titulo && x.link);
  }
  const feed = doc?.feed;
  if (!feed) return [];
  const autor = feed.author;
  const nomeCanal = autor ? txt(lista(autor)[0]?.name) : txt(feed.title);
  return lista(feed.entry).map((e: Record<string, unknown>) => {
    let href = "";
    for (const l of lista(e.link as Record<string, string>[])) {
      if (!l["@rel"] || l["@rel"] === "alternate") { href = l["@href"] || ""; break; }
    }
    const quando = txt(e.published) || txt(e.updated);
    const site = href ? href.split("/").slice(0, 3).join("/") : "";
    return { titulo: txt(e.title), link: href, fonte: nomeCanal, data: dataISO(quando), site };
  }).filter((x) => x.titulo && x.link);
}

async function buscarFeed(url: string): Promise<Item[]> {
  const r = await baixar(url);
  if (r.status !== 200) throw new Error("o endereço respondeu " + r.status);
  return lerFeedXml(await r.text());
}
const feedGoogleNews = (termos: string) =>
  buscarFeed("https://news.google.com/rss/search?q=" + encodeURIComponent(termos.trim() + " when:" + NOT_DIAS + "d") +
    "&hl=pt-BR&gl=BR&ceid=BR:pt-150");

async function feedDoYoutube(url: string): Promise<string> {
  url = String(url || "").trim();
  if (url.includes("videos.xml")) return url;
  let m = /youtube\.com\/channel\/(UC[\w-]+)/.exec(url);
  if (m) return "https://www.youtube.com/feeds/videos.xml?channel_id=" + m[1];
  m = /[?&]list=([\w-]+)/.exec(url);
  if (m) return "https://www.youtube.com/feeds/videos.xml?playlist_id=" + m[1];
  if (!/youtube\.com|youtu\.be/.test(url)) return "";
  try {
    const r = await baixar(url);
    if (r.status !== 200) return "";
    const html = await r.text();
    const mm = /"channelId":"(UC[\w-]+)"/.exec(html) || /channel_id=(UC[\w-]+)/.exec(html);
    return mm ? "https://www.youtube.com/feeds/videos.xml?channel_id=" + mm[1] : "";
  } catch { return ""; }
}

/* ---------------- trilhas de busca (iguais às do Apps Script) ---------------- */
// deno-lint-ignore no-explicit-any
type Db = any;
function termosAutomaticos(db: Db, setor: string) {
  const cfg = db?.radarCfg || {};
  const l = (t: string, pad: string) => String(t || pad).split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
  const aspas = (x: string) => /\s/.test(x) ? '"' + x + '"' : x;
  const neg = l(cfg.negocio, NEG_PADRAO).slice(0, 10), ru = l(cfg.ruido, RUIDO_PADRAO).slice(0, 12);
  let q = '"' + String(setor).trim() + '"';
  if (neg.length) q += " (" + neg.map(aspas).join(" OR ") + ")";
  if (ru.length) q += " " + ru.map((x) => "-" + aspas(x)).join(" ");
  return q;
}
function trilhasDaBase(db: Db) {
  const cfg = db.setoresRadar || {};
  const porChave: Record<string, { chave: string; termos: string; fontes: Db[] }> = {};
  for (const p of db.projects || []) {
    if (p.archived) continue;
    const r = p.radar || {};
    if (r.off) continue;
    const proprios = String(r.termos || "").trim();
    if (proprios) { porChave["cliente:" + p.id] = { chave: "cliente:" + p.id, termos: proprios, fontes: r.fontes || [] }; continue; }
    const setor = String(p.setor || "").trim();
    if (!setor) continue;
    const c = cfg[setor] || {};
    const termos = String(c.termos || "").trim() || termosAutomaticos(db, setor);
    porChave["setor:" + setor] = { chave: "setor:" + setor, termos, fontes: c.fontes || [] };
  }
  return Object.values(porChave);
}
const chaveTitulo = (t: string) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

async function lerBase(): Promise<Db | null> {
  const { data } = await admin.from("base").select("texto").eq("id", 1).maybeSingle();
  try { return data?.texto ? JSON.parse(data.texto) : null; } catch { return null; }
}

async function buscarNoticias() {
  const db = await lerBase();
  if (!db) return { ok: false, erro: "A base ainda está vazia." };
  const corte = new Date(Date.now() - NOT_GUARDA * 864e5).toISOString();
  await admin.from("noticias").delete().lt("encontrada_em", corte);
  const { data: antigas } = await admin.from("noticias").select("chave,link,titulo").limit(20000);
  const jaTem: Record<string, 1> = {};
  for (const r of antigas || []) {
    jaTem[r.chave + "|" + r.link] = 1;
    const kt = chaveTitulo(r.titulo); if (kt) jaTem[r.chave + "|t|" + kt] = 1;
  }
  const trilhas = trilhasDaBase(db);
  const novas: Db[] = [], problemas: Db[] = [];
  let fontes = 0, erros = 0;
  await Promise.all(trilhas.map(async (t) => {
    const fs: { de: string; buscar: () => Promise<Item[]> }[] = [{ de: "Google News", buscar: () => feedGoogleNews(t.termos) }];
    for (const f of (t.fontes || []).slice(0, NOT_FONTES)) {
      if (!f || f.off) continue;
      fs.push({ de: f.nome || f.url, buscar: async () => {
        const u = f.tipo === "youtube" ? await feedDoYoutube(f.url) : String(f.url || "").trim();
        return u ? buscarFeed(u) : [];
      } });
    }
    const res = await Promise.all(fs.map(async (fonte) => {
      fontes++;
      try { return { fonte, itens: await fonte.buscar() }; }
      catch (e) { erros++; problemas.push({ trilha: t.chave, fonte: fonte.de, erro: String((e as Error)?.message || e) }); return null; }
    }));
    for (const x of res) {
      if (!x) continue;
      if (!x.itens.length && x.fonte.de !== "Google News") problemas.push({ trilha: t.chave, fonte: x.fonte.de, erro: "não veio nenhum item" });
      for (const it of x.itens.slice(0, NOT_POR_FONTE)) {
        const ch = t.chave + "|" + it.link, kt = chaveTitulo(it.titulo), chT = kt ? t.chave + "|t|" + kt : "";
        if (jaTem[ch] || (chT && jaTem[chT])) continue;
        jaTem[ch] = 1; if (chT) jaTem[chT] = 1;
        novas.push({ chave: t.chave, de: x.fonte.de, titulo: it.titulo, fonte: it.fonte || x.fonte.de, data: it.data, link: it.link, site: it.site || "" });
      }
    }
  }));
  for (let i = 0; i < novas.length; i += 500) await admin.from("noticias").insert(novas.slice(i, i + 500));
  const quando = new Date().toISOString();
  await admin.from("radar_estado").update({ quando, novas: novas.length, problemas: problemas.slice(0, 200) }).eq("id", 1);
  const { count } = await admin.from("noticias").select("id", { count: "exact", head: true });
  return { ok: true, trilhas: trilhas.length, fontes, novas: novas.length, guardadas: count || 0, erros, problemas, quando };
}

async function noticias(p: Db) {
  const { data: est } = await admin.from("radar_estado").select("quando,problemas").eq("id", 1).maybeSingle();
  let q = admin.from("noticias").select("chave,de,titulo,fonte,data,link,site").order("id", { ascending: true }).limit(5000);
  if (p.chave) q = q.eq("chave", String(p.chave));
  const { data, error } = await q;
  if (error) return { ok: false, erro: error.message };
  return { ok: true, itens: data || [], quando: est?.quando || "", problemas: est?.problemas || [] };
}

async function radarAgora(p: Db, reg: (i: Db[]) => Promise<void>) {
  const { data: est } = await admin.from("radar_estado").select("manual,buscando_desde").eq("id", 1).maybeSingle();
  const ultimo = est?.manual ? Date.parse(est.manual) : 0;
  if (Date.now() - ultimo < NOT_MIN * 60000 && !p.forcar)
    return { ok: false, erro: "A busca manual já rodou há pouco. Ela acontece sozinha todo dia de madrugada." };
  if (est?.buscando_desde && Date.now() - Date.parse(est.buscando_desde) < 3 * 60000)
    return { ok: false, erro: "O radar já está buscando agora." };
  const agora = new Date().toISOString();
  await admin.from("radar_estado").update({ manual: agora, buscando_desde: agora }).eq("id", 1);
  try {
    const r = await buscarNoticias();
    if (r.ok) await reg([{ area: "Sistema", acao: "atualizou o radar de notícias", item: "",
      detalhe: r.novas + " nova(s) em " + r.fontes + " fonte(s)", chave: "radar" }]);
    return r;
  } finally { await admin.from("radar_estado").update({ buscando_desde: null }).eq("id", 1); }
}

async function testarFonte(p: Db) {
  const tipo = String(p.tipo || "rss"), bruto = String(p.url || "").trim();
  if (!bruto) return { ok: false, erro: "Cole o endereço da fonte." };
  let url = bruto;
  if (tipo === "youtube") {
    url = await feedDoYoutube(bruto);
    if (!url) return { ok: false, erro: "Não achei o canal nesse endereço. Abra o canal no YouTube e copie o endereço da barra." };
  }
  let itens: Item[] = [];
  try { itens = await buscarFeed(url); } catch { return { ok: false, erro: "O endereço não respondeu como feed." }; }
  if (!itens.length) return { ok: false, erro: "O endereço respondeu, mas não veio nenhum item. Confira se é mesmo o RSS.", url };
  return { ok: true, url, n: itens.length, nome: itens[0].fonte || "", exemplos: itens.slice(0, 3).map((x) => x.titulo) };
}

const raizDoSite = (u: string) => { const m = /^https?:\/\/[^\/]+/i.exec(String(u || "").trim()); return m ? m[0] : ""; };
async function feedServe(u: string) {
  try {
    const r = await baixar(u, 8000);
    if (r.status !== 200) return false;
    const t = await r.text();
    if (!/<rss|<feed[\s>]|<channel>/i.test(t.slice(0, 4000))) return false;
    return lerFeedXml(t).length > 0;
  } catch { return false; }
}
async function acharFeed(site: string) {
  site = raizDoSite(site); if (!site) return "";
  try {
    const r = await baixar(site, 8000);
    if (r.status === 200) {
      const html = (await r.text()).slice(0, 200000);
      const re = /<link[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]*>/gi;
      let m;
      while ((m = re.exec(html))) {
        const h = /href=["']([^"']+)["']/i.exec(m[0]); if (!h) continue;
        let u = h[1];
        if (u.startsWith("//")) u = "https:" + u; else if (u.startsWith("/")) u = site + u;
        if (/comment/i.test(u)) continue;
        if (await feedServe(u)) return u;
      }
    }
  } catch { /* segue para os caminhos comuns */ }
  for (const c of SUG_CAMINHOS) if (await feedServe(site + c)) return site + c;
  return "";
}
async function sugerirFontes(p: Db) {
  const setor = String(p.setor || "").trim();
  if (!setor) return { ok: false, erro: "Setor não informado." };
  const db = await lerBase();
  if (!db) return { ok: false, erro: "A base ainda está vazia." };
  const jaTem: Record<string, 1> = {};
  for (const f of ((db.setoresRadar || {})[setor] || {}).fontes || []) { const r = raizDoSite(f.url); if (r) jaTem[r.toLowerCase()] = 1; }
  const termos = String(p.termos || "").trim() || termosAutomaticos(db, setor);
  let itens: Item[] = [];
  try { itens = await feedGoogleNews(termos); } catch { /* sem resultado */ }
  try { itens = itens.concat(await feedGoogleNews('"' + setor + '"')); } catch { /* sem resultado */ }
  const conta: Record<string, { site: string; nome: string; n: number; exemplo: string }> = {};
  for (const it of itens) {
    const site = raizDoSite(it.site); if (!site) continue;
    const k = site.toLowerCase();
    if (!conta[k]) conta[k] = { site, nome: it.fonte || site, n: 0, exemplo: it.titulo };
    conta[k].n++;
  }
  const veic = Object.values(conta).sort((a, b) => b.n - a.n).slice(0, SUG_VEICULOS).filter((v) => !jaTem[v.site.toLowerCase()]);
  const achadas = await Promise.all(veic.map(async (v) => {
    const feed = await acharFeed(v.site);
    return { nome: v.nome, site: v.site, url: feed, n: v.n, exemplo: v.exemplo, temFeed: !!feed };
  }));
  return { ok: true, setor, fontes: achadas, comFeed: achadas.filter((x) => x.temFeed).length };
}

/* ---------------- Google Drive (atas), com uma conta de serviço ---------------- */
let TOKEN_DRIVE: { v: string; exp: number } | null = null;
const b64url = (b: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b as ArrayBuffer);
  let s = ""; bytes.forEach((x) => s += String.fromCharCode(x));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
async function tokenDrive(): Promise<string> {
  if (TOKEN_DRIVE && TOKEN_DRIVE.exp > Date.now() + 60000) return TOKEN_DRIVE.v;
  const bruto = Deno.env.get("GOOGLE_SA_JSON");
  if (!bruto) throw new Error("sem_conta_servico");
  const sa = JSON.parse(bruto);
  const agora = Math.floor(Date.now() / 1000);
  const cab = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const corpo = b64url(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/drive",
    aud: "https://oauth2.googleapis.com/token", iat: agora, exp: agora + 3600 }));
  const pem = String(sa.private_key).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const chave = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const ass = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", chave, new TextEncoder().encode(cab + "." + corpo));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: cab + "." + corpo + "." + b64url(ass) }) });
  const j = await r.json();
  if (!j.access_token) throw new Error("O Google recusou a conta de serviço: " + (j.error_description || j.error || r.status));
  TOKEN_DRIVE = { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}
async function drive(caminho: string, init: RequestInit = {}) {
  const tk = await tokenDrive();
  const sep = caminho.includes("?") ? "&" : "?";
  return fetch("https://www.googleapis.com/drive/v3/" + caminho + sep + "supportsAllDrives=true",
    { ...init, headers: { ...(init.headers || {}), Authorization: "Bearer " + tk } });
}
const aspasQ = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
async function acharPasta(nome: string, pai?: string, criar = false): Promise<string> {
  let q = "name='" + aspasQ(nome) + "' and mimeType='application/vnd.google-apps.folder' and trashed=false";
  if (pai) q += " and '" + pai + "' in parents";
  const r = await (await drive("files?includeItemsFromAllDrives=true&fields=files(id,name)&q=" + encodeURIComponent(q))).json();
  if (r.files?.length) return r.files[0].id;
  if (!criar) return "";
  const c = await (await drive("files?fields=id", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: nome, mimeType: "application/vnd.google-apps.folder", parents: pai ? [pai] : undefined }) })).json();
  return c.id;
}
const ERRO_DRIVE_CFG = "A leitura da pasta do Drive ainda não foi configurada no Supabase (falta a conta de serviço do Google). Enquanto isso, use a aba “Colar”.";
async function atas() {
  const pasta = await acharPasta(PASTA_ATAS);
  if (!pasta) return { ok: false, erro: "Não achei a pasta “" + PASTA_ATAS + "” no Drive. Compartilhe essa pasta com a conta de serviço do sistema." };
  const q = "'" + pasta + "' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'";
  const r = await (await drive("files?includeItemsFromAllDrives=true&pageSize=60&orderBy=modifiedTime desc&fields=files(id,name,mimeType,modifiedTime,size)&q=" + encodeURIComponent(q))).json();
  const lista: Db[] = [];
  for (const f of (r.files || [])) {
    if (lista.length >= 30) break;
    if (Number(f.size || 0) > 400 * 1024) continue;
    let texto = "";
    try {
      const rr = f.mimeType === "application/vnd.google-apps.document"
        ? await drive("files/" + f.id + "/export?mimeType=text/plain")
        : await drive("files/" + f.id + "?alt=media");
      texto = rr.ok ? await rr.text() : "";
    } catch { texto = ""; }
    lista.push({ id: f.id, nome: f.name, quando: Date.parse(f.modifiedTime), texto });
  }
  return { ok: true, atas: lista, pasta: { nome: PASTA_ATAS, url: "https://drive.google.com/drive/folders/" + pasta, id: pasta } };
}
async function ataFeita(p: Db, reg: (i: Db[]) => Promise<void>) {
  if (!p.id) return { ok: false, erro: "Arquivo não informado." };
  const pasta = await acharPasta(PASTA_ATAS);
  const f = await (await drive("files/" + encodeURIComponent(String(p.id)) + "?fields=id,name,parents")).json();
  if (!pasta || !(f.parents || []).includes(pasta)) return { ok: false, erro: "Este arquivo não está na pasta das atas." };
  const sub = await acharPasta(p.descartar ? "Descartadas" : "Lançadas", pasta, true);
  const mv = await drive("files/" + f.id + "?addParents=" + sub + "&removeParents=" + pasta + "&fields=id", { method: "PATCH",
    headers: { "Content-Type": "application/json" }, body: "{}" });
  if (!mv.ok) return { ok: false, erro: "Não consegui mover o arquivo no Drive (" + mv.status + ")." };
  await reg([{ area: "Tarefas", acao: p.descartar ? "descartou uma ata" : "lançou tarefas de uma ata", item: f.name,
    detalhe: p.descartar ? "" : (Number(p.n) || 0) + " tarefa(s)", chave: "ata:" + f.id }]);
  return { ok: true };
}

/* ---------------- entrada ---------------- */
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let p: Db = {};
  try { p = await req.json(); } catch { /* corpo vazio */ }
  const acao = String(p.acao || "");
  try {
    if (acao === "cron") {
      const { data } = await admin.from("segredos").select("valor").eq("chave", "cron").maybeSingle();
      if (!data || req.headers.get("x-cron") !== data.valor) return json({ ok: false, erro: "negado" });
      return json(await buscarNoticias());
    }
    const auth = req.headers.get("Authorization") || "";
    const eu = createClient(URL_SB, ANON, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data: v } = await eu.rpc("nuvem_rev");
    if (!v || !v.ok) return json({ ok: false, erro: "sessao" });
    const leitor = v.cargo === "viewer";
    const reg = async (itens: Db[]) => { await eu.rpc("nuvem_registrar", { p_itens: itens }); };
    const soLeitura = { ok: false, erro: "Seu acesso é só de leitura." };
    switch (acao) {
      case "noticias": return json(await noticias(p));
      case "radarAgora": return json(leitor ? soLeitura : await radarAgora(p, reg));
      case "testarFonte": return json(leitor ? soLeitura : await testarFonte(p));
      case "sugerirFontes": return json(leitor ? soLeitura : await sugerirFontes(p));
      case "atas": return json(leitor ? soLeitura : await atas());
      case "ataFeita": return json(leitor ? soLeitura : await ataFeita(p, reg));
      default: return json({ ok: false, erro: "ação desconhecida" });
    }
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    return json({ ok: false, erro: msg === "sem_conta_servico" ? ERRO_DRIVE_CFG : msg });
  }
});
