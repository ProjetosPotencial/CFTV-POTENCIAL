// Teste real dos DVRs pela própria Vercel (sem PC nem monitor separado).
//
// Para cada DVR com endereço público (IP ou DDNS, ex.: loja.ddns-intelbras.com.br) a Vercel
// abre uma conexão TCP na porta do DVR (normalmente 37777). Respondeu = ONLINE; não respondeu = OFFLINE.
// Não usa usuário nem senha: só confere se o aparelho está no ar e alcançável pela internet.
// IP de rede interna (192.168.x, 10.x, Tailscale 100.64+) não é alcançável da Vercel e fica como "rede interna".
//
//   GET  /api/dvr-status                 último resultado guardado (login do painel)
//   POST /api/dvr-status                 { acao: "verificar", alvos?: [...], remover?: [...] } verifica todos
//                                        { acao: "testar", alvo: { host, porta, portas? } } teste detalhado de um
//   POST /api/dvr-status (com token)     verificação agendada: Authorization: Bearer DVR_WEBHOOK_TOKEN (encaminhador
//   GET  /api/dvr-status (com token)     do Apps Script) ou CRON_SECRET (Vercel Cron). Verifica todos os guardados.
//
// Guarda endereços, último status e mudanças no Upstash Redis (KV_REST_API_URL/TOKEN), o mesmo das
// notificações. Sem o banco, o teste funciona igual, só não fica guardado entre navegadores.

import net from "node:net";
import dns from "node:dns/promises";

const ALVOS = "dvr:alvos";
const STATUS = "dvr:status";
const MUDANCAS = "dvr:status:mudancas";
const ULTIMA = "dvr:status:ultima";
const MAX_ALVOS = 300;
const TIMEOUT_MS = 4000;
const TENTATIVAS = 2;
const enc = new TextEncoder();

const env = (n) => (process.env[n] || "").trim();
const kvUrl = () => (env("KV_REST_API_URL") || env("UPSTASH_REDIS_REST_URL")).replace(/\/+$/, "");
const kvToken = () => env("KV_REST_API_TOKEN") || env("UPSTASH_REDIS_REST_TOKEN");
const temBanco = () => !!(kvUrl() && kvToken());

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

async function kv(commands) {
  const res = await fetch(kvUrl() + "/pipeline", {
    method: "POST",
    headers: { Authorization: "Bearer " + kvToken(), "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error("Banco (Upstash) respondeu " + res.status);
  const out = await res.json();
  for (const r of out) if (r && r.error) throw new Error("Banco (Upstash): " + r.error);
  return out.map((r) => r.result);
}

async function mesmoSegredo(a, b) {
  const key = await crypto.subtle.importKey("raw", enc.encode("dvr-st-cmp"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.sign("HMAC", key, enc.encode(String(v)))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

// Pedido agendado (Apps Script ou Vercel Cron): só vale com um dos segredos.
// Retorna null quando não há cabeçalho (pedido normal do painel, já conferido pelo login no middleware).
async function tokenAgendado(request) {
  const auth = request.headers.get("authorization") || "";
  if (!auth) return null;
  const dado = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  for (const s of [env("DVR_WEBHOOK_TOKEN"), env("CRON_SECRET")]) if (s && dado && (await mesmoSegredo(dado, s))) return true;
  return false;
}

// ------------------------------------------------------------ endereços
function limparHost(h) {
  let s = String(h || "").trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/^\[|\]$/g, "");
  const m = s.match(/^([^:]+):(\d{1,5})$/); // "host:porta" digitado junto
  return m ? { host: m[1], porta: Number(m[2]) } : { host: s, porta: null };
}
const hostValido = (h) => h.length <= 253 && (/^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)*$/.test(h) || net.isIP(h) !== 0);
const portaValida = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;

function ipInterno(ip) {
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return ipInterno(v.slice(7));
    return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb");
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

function normalizarAlvo(a) {
  if (!a || typeof a !== "object") return null;
  const { host, porta: pHost } = limparHost(a.host);
  const porta = Number(a.porta) || pHost || 37777;
  const chave = String(a.chave || "").slice(0, 80);
  if (!chave || !host || !hostValido(host) || !portaValida(porta)) return null;
  return { chave, host, porta, nome: String(a.nome || "").slice(0, 120), serial: String(a.serial || "").slice(0, 40), loja: String(a.loja || "").slice(0, 120) };
}

// ------------------------------------------------------------ teste TCP
function conectar(ip, porta, timeout) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host: ip, port: porta });
    let fim = false;
    const acabar = (r) => { if (fim) return; fim = true; clearTimeout(timer); s.destroy(); resolve(r); };
    const timer = setTimeout(() => acabar({ ok: false, erro: "TIMEOUT" }), timeout);
    s.once("connect", () => acabar({ ok: true, ms: Date.now() - t0 }));
    s.once("error", (e) => acabar({ ok: false, erro: e.code || "ERRO" }));
  });
}

async function resolver(host) {
  if (net.isIP(host)) return { ip: host };
  try {
    const r = await dns.lookup(host, { family: 0 });
    return { ip: r.address };
  } catch (e) {
    return { erro: e.code === "ENOTFOUND" || e.code === "ENODATA" ? "SEM_DNS" : "DNS_" + (e.code || "ERRO") };
  }
}

async function verificarAlvo(a) {
  const agora = new Date().toISOString();
  const r = await resolver(a.host);
  if (r.erro) return { estado: "OFFLINE", ok: false, erro: r.erro, detalhe: `O endereço ${a.host} não existe ou não foi atualizado (DDNS sem IP).`, checked_at: agora };
  if (ipInterno(r.ip)) return { estado: "REDE_INTERNA", ok: false, ip: r.ip, detalhe: `${r.ip} é endereço de rede interna: só é alcançado de dentro da loja/VPN, não pela internet.`, checked_at: agora };
  let c;
  for (let i = 0; i < TENTATIVAS; i++) {
    c = await conectar(r.ip, a.porta, TIMEOUT_MS);
    if (c.ok || c.erro === "ECONNREFUSED") break;
  }
  if (c.ok) return { estado: "ONLINE", ok: true, ip: r.ip, latency_ms: c.ms, detalhe: `Porta ${a.porta} respondeu em ${c.ms} ms.`, checked_at: agora };
  const detalhe = c.erro === "ECONNREFUSED"
    ? `O endereço responde, mas a porta ${a.porta} está fechada (DVR desligado, porta errada ou sem redirecionamento no roteador).`
    : c.erro === "TIMEOUT" ? `Sem resposta na porta ${a.porta} em ${TIMEOUT_MS / 1000} s × ${TENTATIVAS} (DVR ou internet da loja fora do ar).`
    : `Falha ao conectar na porta ${a.porta} (${c.erro}).`;
  return { estado: "OFFLINE", ok: false, ip: r.ip, erro: c.erro, detalhe, checked_at: agora };
}

async function emLotes(lista, n, fn) {
  const out = new Array(lista.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, lista.length) }, async () => {
    while (i < lista.length) { const k = i++; out[k] = await fn(lista[k]); }
  }));
  return out;
}

// ------------------------------------------------------------ verificação geral
async function lerGuardado() {
  const [alvos, status, mudancas, ultima] = await kv([["HGETALL", ALVOS], ["HGETALL", STATUS], ["LRANGE", MUDANCAS, "0", "199"], ["GET", ULTIMA]]);
  const obj = (arr) => {
    const o = {};
    for (let i = 0; i + 1 < (arr || []).length; i += 2) { try { o[arr[i]] = JSON.parse(arr[i + 1]); } catch (e) { /* ignora */ } }
    return o;
  };
  return { alvos: obj(alvos), status: obj(status), mudancas: (mudancas || []).map((s) => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean), ultima: ultima || null };
}

async function verificarTodos({ novos = [], remover = [], cacheSeg = 0 } = {}) {
  const banco = temBanco();
  // Vários navegadores abertos: se alguém verificou há pouco e nada mudou, devolve o guardado.
  if (banco && cacheSeg && !novos.length && !remover.length) {
    const g = await lerGuardado();
    if (g.ultima && Date.now() - Date.parse(g.ultima) < cacheSeg * 1000) return { configured: { storage: true }, ...g, verificado_em: g.ultima, cache: true };
  }
  let alvos = {}, anterior = {};
  if (banco) {
    const cmds = [];
    for (const a of novos) cmds.push(["HSET", ALVOS, a.chave, JSON.stringify({ ...a, atualizado: new Date().toISOString() })]);
    for (const k of remover) cmds.push(["HDEL", ALVOS, k], ["HDEL", STATUS, k]);
    if (cmds.length) await kv(cmds);
    const g = await lerGuardado();
    alvos = g.alvos; anterior = g.status;
  } else {
    for (const a of novos) alvos[a.chave] = a;
  }
  const lista = Object.values(alvos).slice(0, MAX_ALVOS);
  const res = await emLotes(lista, 30, verificarAlvo);
  const status = {}, mudancas = [];
  lista.forEach((a, i) => {
    const r = res[i];
    const ant = anterior[a.chave];
    const mudou = !ant || ant.estado !== r.estado;
    status[a.chave] = {
      ...r,
      since: mudou ? r.checked_at : ant.since || r.checked_at,
      last_ok: r.ok ? r.checked_at : ant ? ant.last_ok || null : null,
    };
    if (ant && mudou) mudancas.push({ ts: r.checked_at, chave: a.chave, nome: a.nome, loja: a.loja, serial: a.serial, de: ant.estado, para: r.estado, detalhe: r.detalhe });
  });
  if (banco && lista.length) {
    const cmds = [["HSET", STATUS, ...Object.entries(status).flatMap(([k, v]) => [k, JSON.stringify(v)])], ["SET", ULTIMA, new Date().toISOString()]];
    for (const m of mudancas) cmds.push(["LPUSH", MUDANCAS, JSON.stringify(m)]);
    if (mudancas.length) cmds.push(["LTRIM", MUDANCAS, "0", "999"]);
    await kv(cmds);
  }
  return { configured: { storage: banco }, alvos, status, mudancas, verificado_em: new Date().toISOString() };
}

// ------------------------------------------------------------ rotas
export async function GET(request) {
  const tk = await tokenAgendado(request);
  if (tk === false) return json(401, { detail: "Token inválido." });
  try {
    if (tk) return json(200, await verificarTodos());
    if (!temBanco()) return json(200, { configured: { storage: false }, alvos: {}, status: {}, mudancas: [] });
    return json(200, { configured: { storage: true }, ...(await lerGuardado()) });
  } catch (e) {
    return json(502, { detail: e.message });
  }
}

export async function POST(request) {
  const tk = await tokenAgendado(request);
  if (tk === false) return json(401, { detail: "Token inválido." });
  let body = {};
  try { body = await request.json(); } catch (e) { /* corpo vazio = verificar tudo */ }
  // Proteção extra contra CSRF para o pedido do navegador (além do SameSite do cookie).
  const origin = request.headers.get("origin");
  if (!tk && origin && origin !== new URL(request.url).origin) return json(403, { detail: "Origem não permitida." });

  try {
    if (!tk && body.acao === "testar") {
      const a = normalizarAlvo({ chave: "teste", ...body.alvo });
      if (!a) return json(400, { detail: "Endereço ou porta inválidos." });
      const portas = [...new Set([a.porta, ...(Array.isArray(body.alvo.portas) ? body.alvo.portas.map(Number).filter(portaValida) : [])])].slice(0, 4);
      const r = await resolver(a.host);
      const passos = [];
      if (r.erro) {
        passos.push({ ok: false, text: `DNS: ${a.host} não encontrado (${r.erro}). Se for DDNS, o DVR não está atualizando o endereço (sem internet ou DDNS desligado).` });
        return json(200, { ok: false, estado: "OFFLINE", passos, checked_at: new Date().toISOString() });
      }
      passos.push({ ok: true, text: net.isIP(a.host) ? `Endereço IP ${r.ip}` : `DNS: ${a.host} → ${r.ip}` });
      if (ipInterno(r.ip)) {
        passos.push({ ok: null, text: `${r.ip} é de rede interna. A Vercel (internet) não alcança esse endereço. Cadastre o IP público/DDNS da loja com a porta liberada no roteador.` });
        return json(200, { ok: false, estado: "REDE_INTERNA", passos, checked_at: new Date().toISOString() });
      }
      let principal = null;
      for (const p of portas) {
        const c = await conectar(r.ip, p, TIMEOUT_MS);
        if (p === a.porta) principal = c;
        passos.push({ ok: c.ok, text: c.ok ? `TCP ${p}: respondeu em ${c.ms} ms` : c.erro === "ECONNREFUSED" ? `TCP ${p}: porta fechada (recusada)` : c.erro === "TIMEOUT" ? `TCP ${p}: sem resposta em ${TIMEOUT_MS / 1000} s` : `TCP ${p}: ${c.erro}` });
      }
      return json(200, { ok: !!principal.ok, estado: principal.ok ? "ONLINE" : "OFFLINE", latency_ms: principal.ms ?? null, ip: r.ip, passos, checked_at: new Date().toISOString() });
    }

    const novos = tk ? [] : (Array.isArray(body.alvos) ? body.alvos : []).slice(0, MAX_ALVOS).map(normalizarAlvo).filter(Boolean);
    const remover = tk ? [] : (Array.isArray(body.remover) ? body.remover : []).map((k) => String(k).slice(0, 80)).filter(Boolean).slice(0, MAX_ALVOS);
    return json(200, await verificarTodos({ novos, remover, cacheSeg: tk ? 0 : 45 }));
  } catch (e) {
    return json(502, { detail: e.message });
  }
}

// Só para testes locais (node --test).
export const _test = { normalizarAlvo, ipInterno, limparHost, verificarAlvo };
