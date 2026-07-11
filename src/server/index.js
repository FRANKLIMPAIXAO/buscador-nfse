import http from 'node:http';
import { URL } from 'node:url';
import { mkdirSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
// import 'dotenv/config'; // removido — pkg embute .env do snapshot. Em dev use: node --env-file=.env

import {
  db,
  empresasRepo,
  notasRepo,
  documentosRepo,
  cursorRepo,
  logsRepo,
} from '../db/index.js';
import { cofre } from '../crypto/cofre.js';
import { encrypt } from '../crypto/index.js';
import { inspecionarPfx, classificarAlerta } from '../crypto/cert-info.js';
import { distribuirPorEmpresa } from '../adn/distribuicao.js';
import { obterDanfsePdf } from '../adn/danfse.js';
import { baixarPorEmpresa } from '../portal/baixar.js';
import { gerarPacoteDominio } from '../exportador/dominio.js';
import { gerarDanfseLocalPdf } from '../exportador/danfse-pdf.js';
import { gerarRelatorioFaturamentoPdf, calcularResumoFaturamento, competenciaAnterior } from '../exportador/relatorio-faturamento.js';
import { gerarPacoteLote } from '../exportador/lote.js';
import { autoSyncAoIniciar, autoSyncStatus } from '../jobs/auto-sync.js';
import { autoConsultarChavesPendentes } from '../sefin/auto-consulta.js';
import { dispararOnboardingEmBackground } from '../onboarding.js';
import { extractMetaPlus } from '../nfse/parser.js';
import {
  consultarMunicipio,
  buscar as buscarMunicipio,
  getEstatisticas as getEstatisticasMunicipios,
} from '../municipios/lookup.js';
import { readFileSync } from 'node:fs';

const PORT = parseInt(process.env.NFSE_SERVER_PORT || '3000', 10);
const HOST = process.env.NFSE_SERVER_HOST || '127.0.0.1';

// In-memory: ids de execuções em andamento (evita disparos duplicados).
const execucoesAtivas = new Set();

// In-memory: fila circular de eventos de "Receita lenta" (retentativas ADN).
// O frontend faz polling em /api/status/retries pra mostrar banner amarelo.
const RETRIES_RECENTES = [];
const RETRIES_MAX = 20;
globalThis.__pacserviceRetryListener = (evt) => {
  RETRIES_RECENTES.push({ ...evt, em: Date.now() });
  if (RETRIES_RECENTES.length > RETRIES_MAX) RETRIES_RECENTES.shift();
};
function retriesNosUltimosSegundos(seg = 60) {
  const limite = Date.now() - seg * 1000;
  return RETRIES_RECENTES.filter((r) => r.em >= limite);
}

// ============================================
// Helpers
// ============================================
function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

function html(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(body);
}

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10MB (sobra pra pfx base64)
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error(`body excedeu ${MAX_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

// ============================================
// View: dashboard HTML
// ============================================
function dashboardHtml() {
  return PACSERVICE_HTML;
}

const PACSERVICE_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Buscador NFS-e · Padrão Nacional</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' rx='20' fill='%231e3a8a'/%3E%3Ctext x='50' y='62' font-size='42' fill='%23f97316' text-anchor='middle' font-family='Arial' font-weight='800'%3EPS%3C/text%3E%3C/svg%3E">
  <style>
    :root {
      --azul-900:#0c1e54; --azul-800:#1e3a8a; --azul-700:#2952c8; --azul-50:#eff3fc;
      --laranja-500:#f97316; --laranja-600:#ea580c; --laranja-50:#fff4ec;
      --cinza-900:#0f172a; --cinza-700:#334155; --cinza-500:#64748b; --cinza-300:#cbd5e1; --cinza-100:#f1f5f9; --cinza-50:#f8fafc;
      --branco:#ffffff;
      --verde:#10b981; --amarelo:#f59e0b; --vermelho:#ef4444;
      --sombra-sm: 0 1px 2px rgba(15,23,42,.06), 0 1px 3px rgba(15,23,42,.04);
      --sombra-md: 0 4px 6px -1px rgba(15,23,42,.08), 0 2px 4px -2px rgba(15,23,42,.04);
      --sombra-lg: 0 10px 15px -3px rgba(15,23,42,.08), 0 4px 6px -4px rgba(15,23,42,.04);
    }
    * { box-sizing:border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif; background:var(--cinza-50); color:var(--cinza-900); margin:0; min-height:100vh; display:flex; }

    /* ============ SIDEBAR ============ */
    .sidebar { width:240px; background:linear-gradient(180deg, var(--azul-900) 0%, var(--azul-800) 100%); color:white; padding:0; display:flex; flex-direction:column; position:fixed; top:0; left:0; bottom:0; }
    .sidebar-brand { padding:24px 20px; display:flex; align-items:center; gap:12px; border-bottom:1px solid rgba(255,255,255,.08); }
    .sidebar-logo { width:40px; height:40px; background:var(--laranja-500); border-radius:10px; display:flex; align-items:center; justify-content:center; font-weight:800; color:white; font-size:14px; letter-spacing:.05em; box-shadow:0 4px 12px rgba(249,115,22,.3); }
    .sidebar-brand-text { display:flex; flex-direction:column; }
    .sidebar-brand-text strong { font-size:18px; font-weight:700; letter-spacing:.02em; }
    .sidebar-brand-text small { font-size:11px; color:rgba(255,255,255,.6); }
    .sidebar-nav { padding:16px 12px; flex:1; }
    .nav-item { display:flex; align-items:center; gap:12px; padding:11px 14px; color:rgba(255,255,255,.75); text-decoration:none; border-radius:8px; margin-bottom:4px; font-size:14px; cursor:pointer; transition:all .15s; }
    .nav-item:hover { background:rgba(255,255,255,.08); color:white; }
    .nav-item.active { background:rgba(249,115,22,.18); color:var(--laranja-500); font-weight:600; }
    .nav-item .ico { width:18px; height:18px; display:inline-flex; align-items:center; justify-content:center; }
    .sidebar-footer { padding:16px 20px; border-top:1px solid rgba(255,255,255,.08); font-size:11px; color:rgba(255,255,255,.5); }
    .sidebar-footer .v { color:rgba(255,255,255,.7); }

    /* ============ MAIN ============ */
    .main { margin-left:240px; flex:1; padding:32px 40px; max-width:calc(100vw - 240px); }
    .page-head { display:flex; justify-content:space-between; align-items:flex-end; margin-bottom:24px; }
    .page-head h1 { margin:0 0 4px; font-size:28px; font-weight:700; color:var(--cinza-900); }
    .page-head p { margin:0; color:var(--cinza-500); font-size:14px; }
    .conn-badge { font-size:12px; color:var(--cinza-500); }
    .conn-badge.up::before { content:'●'; color:var(--verde); margin-right:6px; }

    /* ============ KPIs ============ */
    .kpi-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:20px; margin-bottom:28px; }
    .kpi { background:white; border-radius:12px; padding:22px; box-shadow:var(--sombra-sm); border:1px solid var(--cinza-100); }
    .kpi-label { font-size:11px; color:var(--cinza-500); text-transform:uppercase; letter-spacing:.06em; font-weight:600; margin-bottom:8px; }
    .kpi-value { font-size:30px; font-weight:700; color:var(--cinza-900); line-height:1; font-variant-numeric:tabular-nums; }
    .kpi-delta { font-size:12px; color:var(--cinza-500); margin-top:8px; }
    .kpi.accent .kpi-value { color:var(--laranja-500); }
    .kpi.azul .kpi-value { color:var(--azul-700); }

    /* ============ CARDS ============ */
    .card { background:white; border-radius:12px; box-shadow:var(--sombra-sm); border:1px solid var(--cinza-100); margin-bottom:20px; overflow:hidden; }
    .card-head { padding:18px 22px; border-bottom:1px solid var(--cinza-100); display:flex; justify-content:space-between; align-items:center; gap:16px; flex-wrap:wrap; }
    .card-head h2 { margin:0; font-size:15px; font-weight:600; color:var(--cinza-900); }
    .card-body { padding:0; }
    .card-body.padded { padding:20px 22px; }

    /* ============ TABELAS ============ */
    table { width:100%; border-collapse:collapse; font-size:13px; }
    thead th { text-align:left; padding:12px 22px; background:var(--cinza-50); color:var(--cinza-500); font-weight:600; text-transform:uppercase; font-size:11px; letter-spacing:.04em; border-bottom:1px solid var(--cinza-100); }
    tbody td { padding:14px 22px; border-bottom:1px solid var(--cinza-100); color:var(--cinza-700); vertical-align:middle; }
    tbody tr:hover { background:var(--cinza-50); }
    td.num { text-align:right; font-variant-numeric:tabular-nums; }
    td .strong { color:var(--cinza-900); font-weight:600; }
    td code { background:var(--azul-50); color:var(--azul-800); padding:2px 6px; border-radius:4px; font-size:12px; font-family:'JetBrains Mono', Consolas, monospace; }

    /* ============ BOTÕES ============ */
    .btn { background:var(--laranja-500); color:white; border:none; padding:9px 16px; border-radius:7px; cursor:pointer; font-size:13px; font-weight:600; transition:all .15s; display:inline-flex; align-items:center; gap:6px; }
    .btn:hover { background:var(--laranja-600); transform:translateY(-1px); box-shadow:var(--sombra-md); }
    .btn[disabled] { opacity:.4; cursor:not-allowed; }
    .btn.azul { background:var(--azul-700); }
    .btn.azul:hover { background:var(--azul-800); }
    .btn.outline { background:white; color:var(--cinza-700); border:1px solid var(--cinza-300); }
    .btn.outline:hover { background:var(--cinza-50); border-color:var(--cinza-500); }
    .btn.danger { background:white; color:var(--vermelho); border:1px solid #fecaca; }
    .btn.danger:hover { background:#fef2f2; border-color:var(--vermelho); }
    .btn.verde { background:var(--verde); color:white; }
    .btn.verde:hover { background:#059669; }
    .btn.sm { padding:6px 11px; font-size:12px; }

    /* ============ BADGES ============ */
    .badge { display:inline-block; padding:3px 9px; border-radius:12px; font-size:11px; font-weight:600; }
    .badge.verde { background:#d1fae5; color:#065f46; }
    .badge.azul { background:var(--azul-50); color:var(--azul-800); }
    .badge.amarelo { background:#fef3c7; color:#92400e; }
    .badge.vermelho { background:#fee2e2; color:#991b1b; }
    .badge.cinza { background:var(--cinza-100); color:var(--cinza-700); }
    .badge.laranja { background:var(--laranja-50); color:var(--laranja-600); }

    /* ============ FILTROS ============ */
    .filters { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
    .filters label { font-size:12px; color:var(--cinza-500); font-weight:500; }
    .filters select, .filters input { background:white; border:1px solid var(--cinza-300); border-radius:7px; padding:8px 12px; font-size:13px; color:var(--cinza-900); font-family:inherit; }
    .filters select:focus, .filters input:focus { outline:none; border-color:var(--azul-700); box-shadow:0 0 0 3px var(--azul-50); }

    /* ============ EMPTY / LOAD ============ */
    .empty { padding:60px 20px; text-align:center; color:var(--cinza-500); }
    .empty .icon { font-size:36px; margin-bottom:12px; opacity:.5; }
    .skeleton { padding:60px 20px; text-align:center; color:var(--cinza-500); font-size:13px; }

    /* ============ TOAST ============ */
    .toast { position:fixed; bottom:24px; right:24px; background:white; border:1px solid var(--cinza-100); box-shadow:var(--sombra-lg); padding:14px 20px; border-radius:10px; opacity:0; transform:translateY(10px); transition:all .25s; max-width:380px; z-index:9999; }
    .toast.show { opacity:1; transform:translateY(0); }
    .toast.ok { border-left:4px solid var(--verde); }
    .toast.err { border-left:4px solid var(--vermelho); }
    .toast.warn { border-left:4px solid var(--amarelo); }

    /* ============ DIALOG ============ */
    dialog { background:white; color:var(--cinza-900); border:1px solid var(--cinza-100); border-radius:14px; padding:0; min-width:460px; max-width:90vw; box-shadow:var(--sombra-lg); }
    dialog::backdrop { background:rgba(15,23,42,.5); backdrop-filter:blur(3px); }
    .dlg-head { padding:22px 26px 8px; }
    .dlg-head h3 { margin:0; color:var(--azul-800); font-weight:700; font-size:18px; }
    .dlg-head p { margin:6px 0 0; color:var(--cinza-500); font-size:13px; }
    .dlg-body { padding:18px 26px; }
    .field { display:flex; flex-direction:column; margin-bottom:14px; }
    .field label { font-size:12px; color:var(--cinza-700); margin-bottom:6px; font-weight:600; }
    .field input, .field select { background:white; border:1px solid var(--cinza-300); border-radius:7px; padding:9px 12px; font-size:13px; color:var(--cinza-900); font-family:inherit; }
    .field input:focus, .field select:focus { outline:none; border-color:var(--azul-700); box-shadow:0 0 0 3px var(--azul-50); }
    .field .hint { font-size:11px; color:var(--cinza-500); margin-top:4px; }
    .dlg-foot { padding:14px 26px 22px; display:flex; gap:8px; justify-content:flex-end; }

    /* Onboarding */
    #dlgOnboarding { min-width:600px; max-width:680px; }
    .onboard-head { padding:32px 32px 0; text-align:center; }
    .onboard-logo { width:64px; height:64px; background:var(--laranja-500); border-radius:16px; display:flex; align-items:center; justify-content:center; font-weight:800; color:white; font-size:24px; letter-spacing:.05em; margin:0 auto 16px; box-shadow:0 8px 24px rgba(249,115,22,.3); }
    .onboard-head h2 { margin:0 0 8px; font-size:24px; color:var(--azul-800); font-weight:700; }
    .onboard-head p { margin:0; color:var(--cinza-500); font-size:14px; }
    .onboard-body { padding:24px 32px; }
    .step { display:flex; gap:16px; margin-bottom:18px; }
    .step-num { flex:0 0 36px; height:36px; background:var(--azul-50); color:var(--azul-800); border-radius:50%; display:flex; align-items:center; justify-content:center; font-weight:800; font-size:15px; }
    .step-body h3 { margin:4px 0 6px; font-size:15px; color:var(--cinza-900); font-weight:600; }
    .step-body p { margin:0; color:var(--cinza-700); font-size:13px; line-height:1.6; }
    .step-body code { background:var(--cinza-100); padding:1px 6px; border-radius:3px; font-size:11px; }
    .onboard-foot { padding:16px 32px 24px; display:flex; justify-content:space-between; align-items:center; border-top:1px solid var(--cinza-100); }
    .onboard-check { font-size:13px; color:var(--cinza-700); display:flex; align-items:center; gap:6px; cursor:pointer; }
    .btn-ajuda { position:fixed; bottom:24px; left:264px; width:44px; height:44px; border-radius:50%; background:var(--azul-700); color:white; border:none; font-size:20px; font-weight:700; cursor:pointer; box-shadow:0 4px 16px rgba(30,58,138,.3); z-index:100; transition:all .15s; }
    .btn-ajuda:hover { background:var(--azul-800); transform:translateY(-2px); }

    /* Detalhe da empresa */
    .empresa-link { color:var(--cinza-900); font-weight:600; text-decoration:none; border-bottom:1px dashed var(--cinza-300); }
    .empresa-link:hover { color:var(--azul-700); border-color:var(--azul-700); }
    .breadcrumb { color:var(--cinza-500); font-size:13px; margin-bottom:8px; }
    .breadcrumb a { color:var(--azul-700); text-decoration:none; }
    .breadcrumb a:hover { text-decoration:underline; }
    .kpi-cluster { display:grid; grid-template-columns:repeat(4,1fr); gap:14px; margin-bottom:28px; }
    .kpi-mini { background:white; padding:16px; border-radius:10px; box-shadow:var(--sombra-sm); border:1px solid var(--cinza-100); }
    .kpi-mini .l { font-size:10px; color:var(--cinza-500); text-transform:uppercase; letter-spacing:.06em; font-weight:600; margin-bottom:6px; }
    .kpi-mini .v { font-size:20px; font-weight:700; color:var(--cinza-900); font-variant-numeric:tabular-nums; }
    .kpi-mini.azul .v { color:var(--azul-700); }
    .kpi-mini.laranja .v { color:var(--laranja-500); }
    .kpi-mini.verde .v { color:var(--verde); }
    .kpi-mini.vermelho .v { color:var(--vermelho); }
    @media (max-width:1100px) { .kpi-cluster { grid-template-columns:repeat(2,1fr); } }

    /* ============ MISC ============ */
    .row { display:flex; gap:12px; align-items:center; }
    .right { display:flex; justify-content:flex-end; }
    .muted { color:var(--cinza-500); }
    .sm-text { font-size:12px; }
    pre { font-size:11px; color:var(--cinza-700); margin:0; padding:18px 22px; max-height:300px; overflow:auto; font-family:'JetBrains Mono', Consolas, monospace; background:var(--cinza-50); }

    /* ============ DETAILS BOX (Dashboard) ============ */
    .two-col { display:grid; grid-template-columns:2fr 1fr; gap:20px; }
    @media (max-width:1100px) { .two-col { grid-template-columns:1fr; } .kpi-grid { grid-template-columns:repeat(2,1fr); } }

    /* ============ BANNER GLOBAL: Receita lenta ============ */
    .banner-aviso {
      display:flex; align-items:center; gap:14px;
      background: linear-gradient(135deg, #fef3c7 0%, #fed7aa 100%);
      border: 1px solid #fbbf24;
      border-left: 4px solid #f59e0b;
      color: #78350f;
      padding: 14px 20px; border-radius: 10px;
      margin-bottom: 18px;
      font-size: 14px;
      animation: bannerSlide 0.3s ease-out;
    }
    .banner-aviso .banner-ico { font-size: 24px; flex-shrink:0; }
    .banner-aviso strong { color: #78350f; }
    .banner-detalhe { display:block; margin-top:4px; font-size:12px; color:#9a3412; opacity:0.85; }
    @keyframes bannerSlide {
      from { opacity:0; transform: translateY(-10px); }
      to   { opacity:1; transform: translateY(0); }
    }
  </style>
</head>
<body>

  <!-- ========== SIDEBAR ========== -->
  <aside class="sidebar">
    <div class="sidebar-brand">
      <div class="sidebar-logo">PS</div>
      <div class="sidebar-brand-text">
        <strong>Buscador NFS-e</strong>
        <small>Robô NFS-e Nacional</small>
      </div>
    </div>
    <nav class="sidebar-nav" id="nav">
      <a class="nav-item active" data-route="dashboard"><span class="ico">📊</span>Dashboard</a>
      <a class="nav-item" data-route="empresas"><span class="ico">🏢</span>Empresas</a>
      <a class="nav-item" data-route="prestadas"><span class="ico">📤</span>Notas Prestadas</a>
      <a class="nav-item" data-route="tomadas"><span class="ico">📥</span>Notas Tomadas</a>
      <a class="nav-item" data-route="cancelamentos"><span class="ico">⊗</span>Cancelamentos</a>
      <a class="nav-item" data-route="conciliacao"><span class="ico">🔍</span>Conciliação</a>
    </nav>
    <div class="sidebar-footer">
      <div>Buscador NFS-e <span class="v">v0.1.0</span></div>
      <div id="conn" class="conn-badge">conectando…</div>
    </div>
  </aside>

  <!-- ========== MAIN ========== -->
  <main class="main" id="main">
    <!-- Banner global: site da Receita lento (ADN retentando) -->
    <div id="banner-receita-lenta" class="banner-aviso" style="display:none">
      <span class="banner-ico">🐢</span>
      <span class="banner-texto">
        <strong>Site da Receita Federal lento agora</strong> —
        o sistema está retentando automaticamente. Pode demorar um pouquinho.
        <span class="banner-detalhe" id="banner-receita-detalhe"></span>
      </span>
    </div>
    <!-- conteúdo trocado por JavaScript -->
    <div class="skeleton">carregando…</div>
  </main>

  <!-- ========== BOTÃO AJUDA FLUTUANTE ========== -->
  <button id="btnAjuda" class="btn-ajuda" title="Como usar o Buscador NFS-e">?</button>

  <!-- ========== TOAST ========== -->
  <div id="toast" class="toast"></div>

  <!-- ========== DIALOG: ONBOARDING ========== -->
  <dialog id="dlgOnboarding">
    <div class="onboard-head">
      <div class="onboard-logo">PS</div>
      <h2>Bem-vindo ao Buscador NFS-e</h2>
      <p>Robô que automatiza o download de NFS-e via API oficial do governo. Em 5 passos você está rodando.</p>
    </div>
    <div class="onboard-body">
      <div class="step">
        <div class="step-num">1</div>
        <div class="step-body">
          <h3>Cadastre uma empresa</h3>
          <p>Em <strong>Empresas → + Nova empresa</strong>, informe CNPJ, razão social, ambiente e faça upload do certificado A1 (.pfx) com a senha. O .pfx é cifrado com AES-256-GCM antes de tocar o disco.</p>
        </div>
      </div>
      <div class="step">
        <div class="step-num">2</div>
        <div class="step-body">
          <h3>Busque as NFS-e</h3>
          <p>Clique em <strong>▶ Buscar</strong> na linha da empresa. O robô conversa com a API ADN da Receita via mTLS, baixa em lotes de até 50 documentos por chamada (limite da API oficial) e itera até a Receita devolver "fim de fila". Pega só o que ainda não veio — controlado por cursor NSU persistente.</p>
        </div>
      </div>
      <div class="step">
        <div class="step-num">3</div>
        <div class="step-body">
          <h3>Analise as notas</h3>
          <p>Acesse <strong>Notas Prestadas / Tomadas</strong> e veja tudo classificado: código LC 116, alíquota ISS, retenções (IRRF, CSRF, INSS), valor líquido. Clique em <strong>📄 PDF</strong> pra abrir o DANFSe oficial assinado, ou <strong>📥 XML</strong> pra arquivar.</p>
        </div>
      </div>
      <div class="step">
        <div class="step-num">4</div>
        <div class="step-body">
          <h3>Exporte pro Domínio</h3>
          <p>Em <strong>Empresas</strong>, clique em <strong>📦 Exportar</strong>. Escolha a competência. O sistema gera um ZIP com os XMLs renomeados pra leitura humana (<code>2026-04-15_NF-1234_Cliente.xml</code>), separados em pastas <code>recebidas/</code> e <code>emitidas/</code>, com manifest CSV e README pra conferência. Importa direto em <strong>Domínio, Onvio, SCI, Alterdata, Folhamatic</strong> e qualquer outro sistema fiscal.</p>
        </div>
      </div>
      <div class="step">
        <div class="step-num">5</div>
        <div class="step-body">
          <h3>Concilie e durma tranquilo</h3>
          <p>A tela <strong>Conciliação</strong> cruza o que veio pela API ADN com o que aparece no portal nacional. Detecta divergência antes do fechamento mensal — nenhuma nota perdida.</p>
        </div>
      </div>
    </div>
    <div class="onboard-foot">
      <label class="onboard-check">
        <input type="checkbox" id="naoMostrarMais"> não mostrar mais
      </label>
      <button class="btn azul" id="btnFecharOnboarding">Entendi, vamos lá</button>
    </div>
  </dialog>

  <!-- ========== DIALOG: NOVA EMPRESA ========== -->
  <dialog id="dlgTrocarCert">
    <div class="dlg-head">
      <h3>🔑 Trocar certificado A1</h3>
      <p id="dtcSub">Envie o novo .pfx (cert renovado). Cifrado com AES-256-GCM antes de tocar o disco.</p>
    </div>
    <form id="frmTrocarCert">
      <div class="dlg-body">
        <div class="field">
          <label for="dtcSenha">Senha do novo .pfx</label>
          <input id="dtcSenha" type="password" required autocomplete="off">
        </div>
        <div class="field">
          <label for="dtcPfx">Arquivo .pfx</label>
          <input id="dtcPfx" type="file" accept=".pfx,.p12" required>
          <span class="hint">Precisa ser o certificado do MESMO CNPJ. Os dados já baixados são preservados.</span>
        </div>
        <div id="dtcMsg" class="sm-text" style="margin-top:8px;color:#b45309"></div>
      </div>
      <div class="dlg-foot">
        <button type="button" class="btn outline" onclick="document.getElementById('dlgTrocarCert').close()">Cancelar</button>
        <button type="submit" class="btn azul" id="dtcBtn">Trocar certificado</button>
      </div>
    </form>
  </dialog>

  <dialog id="dlgCadastrar">
    <div class="dlg-head">
      <h3>Cadastrar nova empresa</h3>
      <p>Certificado A1 será cifrado com AES-256-GCM antes de tocar o disco.</p>
    </div>
    <form id="frmCadastrar">
      <div class="dlg-body">
        <div class="field">
          <label for="inpCnpj">CNPJ <span class="muted">(somente dígitos)</span></label>
          <input id="inpCnpj" name="cnpj" required maxlength="14" pattern="\\d{14}" placeholder="12345678000199">
        </div>
        <div class="field">
          <label for="inpRazao">Razão social</label>
          <input id="inpRazao" name="razao" required placeholder="Cliente Exemplo Ltda">
        </div>
        <div class="field">
          <label for="inpAmbiente">Ambiente</label>
          <select id="inpAmbiente" name="ambiente">
            <option value="producao">Produção</option>
            <option value="homologacao">Homologação</option>
          </select>
        </div>
        <div class="field">
          <label for="inpSenha">Senha do .pfx</label>
          <input id="inpSenha" name="senha" type="password" required autocomplete="off">
        </div>
        <div class="field">
          <label for="inpPfx">Arquivo .pfx</label>
          <input id="inpPfx" name="pfx" type="file" accept=".pfx,.p12" required>
          <span class="hint">O .pfx é cifrado antes de ser persistido. Nunca fica em texto puro no disco.</span>
        </div>
        <!-- Cobertura por município (opcional) -->
        <div class="field" style="border-top:1px dashed var(--cinza-200); padding-top:14px; margin-top:6px">
          <label>📍 Município da empresa <span class="muted">(opcional — verificamos a cobertura na hora)</span></label>
          <div style="display:flex; gap:8px">
            <select id="inpUF" style="flex:0 0 90px">
              <option value="">UF</option>
              <option>AC</option><option>AL</option><option>AM</option><option>AP</option><option>BA</option>
              <option>CE</option><option>DF</option><option>ES</option><option>GO</option><option>MA</option>
              <option>MG</option><option>MS</option><option>MT</option><option>PA</option><option>PB</option>
              <option>PE</option><option>PI</option><option>PR</option><option>RJ</option><option>RN</option>
              <option>RO</option><option>RR</option><option>RS</option><option>SC</option><option>SE</option>
              <option>SP</option><option>TO</option>
            </select>
            <input id="inpMunicipio" placeholder="Ex.: Goiânia" style="flex:1" autocomplete="off">
          </div>
          <div id="badgeMunicipio" style="margin-top:8px; font-size:13px"></div>
        </div>
      </div>
      <div class="dlg-foot">
        <button type="button" class="btn outline" onclick="document.getElementById('dlgCadastrar').close()">Cancelar</button>
        <button type="submit" class="btn azul" id="btnCadastrar">Cadastrar</button>
      </div>
    </form>
  </dialog>

  <script>
    // ====================================================
    // Buscador NFS-e — SPA (rotas via hash)
    // ====================================================
    const $ = (id) => document.getElementById(id);
    const main = $('main');

    const toast = (msg, tipo='ok') => {
      const t = $('toast');
      t.textContent = msg;
      t.className = 'toast show ' + tipo;
      clearTimeout(t._t);
      t._t = setTimeout(() => t.className = 'toast ' + tipo, 4500);
    };

    async function fetchJson(url, opts={}) {
      const r = await fetch(url, { headers:{ 'Content-Type':'application/json' }, ...opts });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      return j;
    }
    const fmtMoeda = (v) => v == null ? '–' : Number(v).toLocaleString('pt-BR', { style:'currency', currency:'BRL' });
    const fmtNum = (v) => v == null ? '–' : Number(v).toLocaleString('pt-BR');
    const fmtData = (iso) => !iso ? '–' : iso.slice(0,10).split('-').reverse().join('/');
    // datetime('now') do SQLite grava em UTC (sem timezone). Converte pra Brasília (America/Sao_Paulo) na exibição.
    const fmtDataHora = (s) => {
      if (!s) return 'nunca';
      const d = new Date(String(s).replace(' ', 'T') + 'Z');
      if (isNaN(d.getTime())) return fmtData(s);
      return d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    };

    // ===== Helpers de Competência no formato BR (MM/AAAA) =====
    // Internamente o sistema usa YYYY-MM (formato ISO), mas o contador prefere MM/AAAA.
    // parseCompetenciaBR aceita várias formas e devolve YYYY-MM;
    // fmtCompetenciaBR pega YYYY-MM e devolve MM/AAAA pro display.
    function parseCompetenciaBR(entrada) {
      if (!entrada) return null;
      const s = String(entrada).trim().replace(/\\s+/g,'');
      // 06/2026  ou  06-2026
      let m = s.match(/^(\\d{1,2})[\\/\\-](\\d{4})$/);
      if (m) {
        const mes = String(parseInt(m[1],10)).padStart(2,'0');
        const ano = m[2];
        if (parseInt(mes,10) < 1 || parseInt(mes,10) > 12) return null;
        return ano + '-' + mes;
      }
      // 2026-06  ou  2026/06  (mantém compat)
      m = s.match(/^(\\d{4})[\\/\\-](\\d{1,2})$/);
      if (m) {
        const mes = String(parseInt(m[2],10)).padStart(2,'0');
        if (parseInt(mes,10) < 1 || parseInt(mes,10) > 12) return null;
        return m[1] + '-' + mes;
      }
      // 062026  (sem separador)
      m = s.match(/^(\\d{2})(\\d{4})$/);
      if (m) return m[2] + '-' + m[1];
      // 202606
      m = s.match(/^(\\d{4})(\\d{2})$/);
      if (m) return m[1] + '-' + m[2];
      return null;
    }
    function fmtCompetenciaBR(yyyymm) {
      if (!yyyymm || !/^\\d{4}-\\d{2}$/.test(yyyymm)) return yyyymm || '–';
      const [ano, mes] = yyyymm.split('-');
      return mes + '/' + ano;
    }
    function hojeCompetenciaBR() {
      const d = new Date();
      return String(d.getMonth()+1).padStart(2,'0') + '/' + d.getFullYear();
    }
    const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]));

    // ---- Estado global ----
    let empresasCache = [];

    // ---- Roteador ----
    const rotas = ['dashboard', 'empresas', 'prestadas', 'tomadas', 'cancelamentos', 'conciliacao'];
    function rotaAtual() {
      const r = location.hash.replace('#/', '');
      const base = r.split('/')[0];
      if (rotas.includes(base) || base === 'empresa') return r;
      return 'dashboard';
    }
    function navegar(r) { location.hash = '#/' + r; }
    function renderizarNav(rota) {
      const base = rota.split('/')[0];
      document.querySelectorAll('.nav-item').forEach(el => {
        // Detalhe de empresa fica destacado em "Empresas"
        const ativaPor = base === 'empresa' ? 'empresas' : base;
        el.classList.toggle('active', el.dataset.route === ativaPor);
      });
    }
    document.querySelectorAll('.nav-item').forEach(el => {
      el.addEventListener('click', (e) => { e.preventDefault(); navegar(el.dataset.route); });
    });
    window.addEventListener('hashchange', render);

    // ====================================================
    // POLLING AUTOMÁTICO — refresh sem F5
    // ====================================================
    // Estratégia: enquanto houver empresa com sync OU onboarding em andamento,
    // re-renderiza a cada 5s. Quando tudo tiver terminado, cai pra heartbeat
    // de 30s (pra capturar disparos manuais do cron). Cancela ao trocar de rota.
    let pollingTimer = null;
    function cancelarPolling() {
      if (pollingTimer) { clearTimeout(pollingTimer); pollingTimer = null; }
    }
    function agendarPolling(rotasComPolling = ['dashboard', 'empresas']) {
      cancelarPolling();
      const r = rotaAtual();
      if (!rotasComPolling.includes(r)) return;
      // Decide intervalo baseado em ter ou não trabalho em andamento.
      const temAtividade = empresasCache.some(e =>
        e.sync_em_andamento ||
        (e.onboarding_status && !['concluido','erro'].includes(e.onboarding_status))
      );
      const intervalo = temAtividade ? 5000 : 30000;
      pollingTimer = setTimeout(() => {
        // Só re-renderiza se ainda estiver na mesma rota
        if (rotasComPolling.includes(rotaAtual())) renderSuave();
      }, intervalo);
    }

    // Refresh automático "suave": NÃO re-renderiza (nem pula pro topo) enquanto o usuário está
    // digitando ou rolou a página pra ler. Quando renderiza, preserva a posição da rolagem.
    function usuarioInteragindo() {
      const el = document.activeElement;
      const digitando = el && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName || '');
      return digitando || window.scrollY > 40;
    }
    async function renderSuave() {
      if (usuarioInteragindo()) { agendarPolling(); return; }
      const y = window.scrollY;
      await render();
      if (y) window.scrollTo(0, y);
    }

    // ====================================================
    // BANNER GLOBAL: Receita lenta (retentativas ADN)
    // Polling independente — sempre ativo, em qualquer página.
    // ====================================================
    async function checarRetriesReceita() {
      try {
        const r = await fetchJson('/api/status/retries?janela=30');
        const banner = $('banner-receita-lenta');
        const detalhe = $('banner-receita-detalhe');
        if (!banner) return;
        if (r.ativos && r.ativos.length > 0) {
          const ultimo = r.ativos[r.ativos.length - 1];
          banner.style.display = 'flex';
          const empresa = ultimo.razao ? ' (' + escapeHtml(ultimo.razao) + ')' : '';
          detalhe.textContent = ultimo.motivo + empresa + ' — tentativa ' + ultimo.tentativa + '/' + ultimo.max;
        } else {
          banner.style.display = 'none';
        }
      } catch { /* sem conexão — não polui */ }
    }
    setInterval(checarRetriesReceita, 4000);
    checarRetriesReceita(); // primeira chamada imediata

    // ====================================================
    // Banner do AUTO-BUSCAR: pill flutuante com o progresso.
    // ====================================================
    let autoSyncEstavaRodando = false;
    async function checarAutoSync() {
      try {
        const s = await fetchJson('/api/status/autosync');
        let el = $('autosync-pill');
        if (s && s.rodando) {
          autoSyncEstavaRodando = true;
          if (!el) {
            el = document.createElement('div');
            el.id = 'autosync-pill';
            el.style.cssText = 'position:fixed;bottom:18px;right:18px;background:#0B2447;color:#fff;padding:10px 18px;border-radius:24px;font-size:13px;font-weight:600;box-shadow:0 6px 20px rgba(0,0,0,.28);z-index:9999;display:flex;align-items:center;gap:8px';
            document.body.appendChild(el);
          }
          el.textContent = '🔄 Atualizando notas ' + (s.feitos || 0) + '/' + (s.total || 0) + (s.atual ? ' · ' + s.atual : '');
        } else {
          if (el) el.remove();
          if (autoSyncEstavaRodando) { autoSyncEstavaRodando = false; toast('✅ Notas atualizadas', 'ok'); try { renderSuave(); } catch {} }
        }
      } catch { /* sem conexão — ignora */ }
    }
    setInterval(checarAutoSync, 3000);
    checarAutoSync();

    async function render() {
      cancelarPolling();
      const r = rotaAtual();
      renderizarNav(r);
      if (r === 'dashboard') return renderDashboard();
      if (r === 'empresas') return renderEmpresas();
      if (r === 'prestadas') return renderNotas('prestador', 'Notas Prestadas', 'Notas em que esta empresa emitiu o serviço.');
      if (r === 'tomadas') return renderNotas('tomador', 'Notas Tomadas', 'Notas em que esta empresa contratou o serviço.');
      if (r === 'cancelamentos') return renderCancelamentos();
      if (r === 'conciliacao') return renderConciliacao();
      if (r.startsWith('empresa/')) {
        const id = parseInt(r.split('/')[1], 10);
        if (!isNaN(id)) return renderDetalheEmpresa(id);
      }
    }

    // ====================================================
    // PÁGINA: Dashboard
    // ====================================================
    async function renderDashboard() {
      main.innerHTML = '<div class="skeleton">carregando dashboard…</div>';
      try {
        // Filtros persistidos em sessionStorage
        const fCnpj = sessionStorage.getItem('dashFiltroCnpj') || '';
        const fDe   = sessionStorage.getItem('dashFiltroDe')   || '';
        const fAte  = sessionStorage.getItem('dashFiltroAte')  || '';
        const qs = new URLSearchParams();
        if (fCnpj) qs.set('cnpj', fCnpj);
        if (fDe)   qs.set('de',   fDe);
        if (fAte)  qs.set('ate',  fAte);
        const [empresas, dash, logs] = await Promise.all([
          fetchJson('/api/empresas'),
          fetchJson('/api/dashboard' + (qs.toString() ? '?' + qs.toString() : '')),
          fetchJson('/api/logs?n=10'),
        ]);
        empresasCache = empresas;
        $('conn').textContent = 'conectado · ' + new Date().toLocaleTimeString('pt-BR');
        $('conn').className = 'conn-badge up';

        const topRows = dash.topEmpresas.map(t => \`
          <tr>
            <td><span class="strong">\${escapeHtml(t.razao)}</span></td>
            <td><code>\${t.cnpj}</code></td>
            <td class="num"><span class="badge azul">\${fmtNum(t.docs)} docs</span></td>
          </tr>\`).join('') || '<tr><td colspan="3" class="empty">Sem dados ainda.</td></tr>';

        const compRows = dash.porCompetencia.map(c => \`
          <tr>
            <td><span class="strong">\${fmtCompetenciaBR(c.competencia)}</span></td>
            <td class="num">\${fmtNum(c.docs)}</td>
          </tr>\`).join('') || '<tr><td colspan="2" class="empty">Sem dados ainda.</td></tr>';

        const logsHtml = logs.length === 0 ? 'Sem execuções ainda.' :
          logs.map(l => \`[\${(l.iniciado_em||'').slice(0,19)}] \${l.cnpj || ''} \${escapeHtml(l.razao_social || '')}
   notas=\${l.notas_baixadas} nsu_final=\${l.nsu_final} status=\${l.status}\${l.erro ? ' · erro=' + escapeHtml(l.erro.slice(0,80)) : ''}\`).join('\\n');

        const filtroAtivo = fCnpj || fDe || fAte;
        const optsEmp = empresas.map(e =>
          \`<option value="\${e.cnpj}" \${e.cnpj===fCnpj?'selected':''}>\${escapeHtml(e.razao_social)}</option>\`).join('');

        main.innerHTML = \`
          <div class="page-head">
            <div><h1>Dashboard</h1><p>Visão geral do robô Buscador NFS-e.</p></div>
            <span class="conn-badge up">atualizado \${new Date().toLocaleTimeString('pt-BR')}</span>
          </div>

          <div class="card" style="margin-bottom:18px">
            <div class="card-body">
              <div class="filters">
                <label>Empresa</label>
                <select id="dashEmp">
                  <option value="">— todas as empresas —</option>
                  \${optsEmp}
                </select>
                <label>De</label>
                <input id="dashDe" type="month" value="\${fDe}">
                <label>Até</label>
                <input id="dashAte" type="month" value="\${fAte}">
                <button class="btn outline sm" id="btnDashAplicar">aplicar</button>
                <button class="btn outline sm" id="btnDashLimpar">limpar</button>
                \${filtroAtivo ? '<span class="badge laranja">filtros ativos</span>' : ''}
              </div>
            </div>
          </div>

          <div class="kpi-grid">
            <div class="kpi azul">
              <div class="kpi-label">Empresas cadastradas</div>
              <div class="kpi-value">\${dash.totalEmpresas}</div>
              <div class="kpi-delta">\${dash.totalAtivas} ativas</div>
            </div>
            <div class="kpi accent">
              <div class="kpi-label">Documentos baixados</div>
              <div class="kpi-value">\${fmtNum(dash.totalDocs)}</div>
              <div class="kpi-delta">via API oficial ADN</div>
            </div>
            <div class="kpi">
              <div class="kpi-label">Última sincronização</div>
              <div class="kpi-value" style="font-size:18px">\${fmtDataHora(dash.ultimoSync)}</div>
              <div class="kpi-delta">\${dash.ultimoSync ? 'rodada anterior' : 'aguardando primeiro disparo'}</div>
            </div>
            <div class="kpi">
              <div class="kpi-label">Próxima execução</div>
              <div class="kpi-value" style="font-size:18px">cron agendado</div>
              <div class="kpi-delta">configurar em <code>NFSE_ADN_CRON</code></div>
            </div>
          </div>

          <div class="two-col">
            <div class="card">
              <div class="card-head">
                <h2>Top empresas por volume</h2>
                <a class="btn outline sm" href="#/empresas">ver todas →</a>
              </div>
              <div class="card-body">
                <table>
                  <thead><tr><th>Razão social</th><th>CNPJ</th><th class="num">Documentos</th></tr></thead>
                  <tbody>\${topRows}</tbody>
                </table>
              </div>
            </div>
            <div class="card">
              <div class="card-head"><h2>Por competência</h2></div>
              <div class="card-body">
                <table>
                  <thead><tr><th>Mês</th><th class="num">Docs</th></tr></thead>
                  <tbody>\${compRows}</tbody>
                </table>
              </div>
            </div>
          </div>

          \${dash.alertasCert && dash.alertasCert.length > 0 ? \`
          <div class="card" style="border-left:4px solid var(--laranja-500); margin-top:18px">
            <div class="card-head">
              <h2>⚠ Certificados que exigem atenção</h2>
              <span class="badge laranja">\${dash.alertasCert.length}</span>
            </div>
            <div class="card-body">
              <table>
                <thead><tr><th>Empresa</th><th>CNPJ</th><th>Emissor</th><th>Validade</th><th class="num">Dias</th><th>Status</th></tr></thead>
                <tbody>\${dash.alertasCert.map(a => {
                  const badge = a.nivel === 'vencido' ? 'vermelho' : (a.nivel === 'critico' ? 'vermelho' : 'amarelo');
                  const label = a.nivel === 'vencido' ? 'VENCIDO' : (a.nivel === 'critico' ? 'CRÍTICO' : 'atenção');
                  return \`<tr>
                    <td><span class="strong">\${escapeHtml(a.razao)}</span></td>
                    <td><code>\${a.cnpj}</code></td>
                    <td class="sm-text">\${escapeHtml(a.cert_emissor || '–')}</td>
                    <td>\${fmtData(a.cert_validade)}</td>
                    <td class="num"><span class="strong">\${a.diasParaVencer < 0 ? a.diasParaVencer : '+' + a.diasParaVencer}</span></td>
                    <td><span class="badge \${badge}">\${label}</span></td>
                  </tr>\`;
                }).join('')}</tbody>
              </table>
            </div>
          </div>
          \` : ''}

          <div class="card">
            <div class="card-head"><h2>📜 Últimas execuções</h2></div>
            <pre>\${escapeHtml(logsHtml)}</pre>
          </div>
        \`;

        // Handlers dos filtros
        $('btnDashAplicar').addEventListener('click', () => {
          sessionStorage.setItem('dashFiltroCnpj', $('dashEmp').value);
          sessionStorage.setItem('dashFiltroDe',   $('dashDe').value);
          sessionStorage.setItem('dashFiltroAte',  $('dashAte').value);
          renderDashboard();
        });
        $('btnDashLimpar').addEventListener('click', () => {
          sessionStorage.removeItem('dashFiltroCnpj');
          sessionStorage.removeItem('dashFiltroDe');
          sessionStorage.removeItem('dashFiltroAte');
          renderDashboard();
        });
        agendarPolling();
      } catch (e) {
        main.innerHTML = '<div class="empty"><div class="icon">⚠</div>Erro carregando dashboard: ' + escapeHtml(e.message) + '</div>';
      }
    }

    // ====================================================
    // PÁGINA: Empresas
    // ====================================================
    function certBadge(validade){
      if(!validade) return '<span class="badge cinza">sem info</span>';
      const dias = Math.ceil((new Date(validade).getTime() - Date.now())/86400000);
      const dt = fmtData(validade);
      if(dias < 0) return '<span class="badge vermelho">🔴 vencido</span>';
      if(dias <= 7) return '<span class="badge vermelho">🔴 ' + dias + 'd · ' + dt + '</span>';
      if(dias <= 30) return '<span class="badge amarelo">🟡 ' + dias + 'd · ' + dt + '</span>';
      if(dias <= 90) return '<span class="badge azul">🔵 ' + dt + '</span>';
      return '<span class="badge verde">🟢 ' + dt + '</span>';
    }

    async function renderEmpresas() {
      main.innerHTML = '<div class="skeleton">carregando empresas…</div>';
      try {
        const empresas = await fetchJson('/api/empresas');
        empresasCache = empresas;
        $('conn').textContent = 'conectado · ' + new Date().toLocaleTimeString('pt-BR');
        $('conn').className = 'conn-badge up';

        const linhas = empresas.length === 0 ?
          '<tr><td colspan="10" class="empty"><div class="icon">🏢</div>Nenhuma empresa cadastrada. Clique em "+ Nova empresa" no topo.</td></tr>' :
          empresas.map(e => {
            const onboardingEmAndamento = e.onboarding_status && !['concluido', 'erro'].includes(e.onboarding_status);
            const statusOnb = {
              'iniciando': '⏳ iniciando…',
              'adn-historico': '⏳ baixando ADN…',
              'portal-historico': '⏳ verificando portal…',
              'sefin-resolvendo': '⏳ resolvendo pendências…',
            };
            const lock = onboardingEmAndamento ? '<span class="badge azul">' + (statusOnb[e.onboarding_status] || '⏳ carregando…') + '</span>' :
                        (e.sync_em_andamento ? '<span class="badge amarelo">⏳ rodando</span>' :
                        (e.ativa ? '<span class="badge verde">ativa</span>' : '<span class="badge vermelho">inativa</span>'));
            const dis = e.sync_em_andamento ? 'disabled' : '';
            const amb = e.ambiente === 'producao' ? '<span class="badge azul">produção</span>' : '<span class="badge cinza">homologação</span>';
            return \`<tr>
              <td><input type="checkbox" class="selEmp" value="\${e.cnpj}" data-razao="\${escapeHtml(e.razao_social)}"></td>
              <td><span class="strong">#\${e.id}</span></td>
              <td><code>\${e.cnpj}</code></td>
              <td><a class="empresa-link" href="#/empresa/\${e.id}">\${escapeHtml(e.razao_social)}</a></td>
              <td>\${amb}</td>
              <td>\${certBadge(e.cert_validade)}</td>
              <td class="num"><span class="badge laranja">\${fmtNum(e.ultimo_nsu_adn ?? 0)}</span></td>
              <td class="num">\${fmtNum(e.docs_adn ?? 0)}</td>
              <td>\${lock}</td>
              <td class="num">
                <button class="btn sm" \${dis} onclick="distribuir(\${e.id})" title="Busca incremental via API ADN oficial. Robô itera lotes (até 50 docs/chamada) até a Receita devolver fim-de-fila. Pega só o que ainda não veio.">▶ Buscar</button>
                <button class="btn outline sm" \${dis} onclick="rodarPortal(\${e.id}, '\${escapeHtml(e.razao_social)}')" title="Varre o portal www.nfse.gov.br para detectar chaves que ainda não vieram pelo ADN. Útil pra conciliação (descobre nota faltante antes da Receita publicar).">🌐 Portal</button>
                <button class="btn azul sm" onclick="exportarDominio('\${e.cnpj}', '\${escapeHtml(e.razao_social)}')" title="Baixa ZIP com XMLs renomeados (data/número/contraparte) em subpastas emitidas/recebidas + planilha CSV de apuração + README. Importa direto no Domínio, Onvio, SCI, Alterdata e qualquer outro sistema fiscal.">📦 Exportar</button>
                <button class="btn outline sm" onclick="relatorioFaturamento('\${e.cnpj}', '\${escapeHtml(e.razao_social)}')" title="Gera um PDF de faturamento do mês: total faturado, nº de notas, ISS, retenções (IRRF/CSRF/INSS), maiores tomadores e composição por serviço (LC 116). Pronto pra conferência/apuração e pra mandar pro cliente.">📊 Relatório</button>
                <button class="btn outline sm" onclick="abrirTrocarCert(\${e.id}, '\${e.cnpj}', '\${escapeHtml(e.razao_social)}')" title="Trocar/renovar o certificado A1 (quando vencer). Envie o novo .pfx do mesmo CNPJ.">🔑 Cert</button>
                <button class="btn outline sm" onclick="abrirReset(\${e.id})">⟲</button>
                <button class="btn danger sm" onclick="remover(\${e.id}, '\${e.cnpj}')">🗑</button>
              </td>
            </tr>\`;
          }).join('');

        main.innerHTML = \`
          <div class="page-head">
            <div><h1>Empresas</h1><p>Cadastre certificados A1, dispare buscas e exporte pacotes para o Domínio.</p></div>
            <div style="display:flex; gap:8px;">
              <button class="btn azul" onclick="buscarTodas(this)" title="Sincroniza AGORA todas as empresas de uma vez, em segundo plano (NFS-e). Ignora a trava de tempo; o progresso aparece no selo do canto inferior direito.">▶ Buscar todas</button>
              <button class="btn azul" onclick="exportarLote()" title="Fechamento em lote: marque empresas (ou nenhuma = todas), escolha o mês e gere UM ZIP com tudo — XMLs por empresa, planilha de apuração geral (RESUMO-GERAL.csv) e o relatório de faturamento em PDF de cada cliente. Opção de incluir o DANFSe PDF de cada nota.">📦 Fechamento em lote</button>
              <button class="btn" onclick="abrirCadastro()">+ Nova empresa</button>
            </div>
          </div>
          <div class="card">
            <div class="card-body">
              <table>
                <thead><tr>
                  <th style="width:26px"><input type="checkbox" onclick="toggleTodas(this)" title="Selecionar todas"></th>
                  <th>ID</th><th>CNPJ</th><th>Razão social</th><th>Ambiente</th><th>Certificado</th>
                  <th class="num">Cursor NSU</th><th class="num">Documentos</th>
                  <th>Status</th><th class="num">Ações</th>
                </tr></thead>
                <tbody>\${linhas}</tbody>
              </table>
            </div>
          </div>
        \`;
        agendarPolling();
      } catch (e) {
        main.innerHTML = '<div class="empty">Erro: ' + escapeHtml(e.message) + '</div>';
      }
    }

    // ====================================================
    // PÁGINA: Prestadas / Tomadas (compartilham layout)
    // ====================================================
    async function renderNotas(papel, titulo, subtitulo) {
      if (empresasCache.length === 0) {
        try { empresasCache = await fetchJson('/api/empresas'); } catch {}
      }
      const selectedCnpj = sessionStorage.getItem('filtroCnpj') || (empresasCache[0]?.cnpj || '');
      const selectedComp = sessionStorage.getItem('filtroComp') || '';
      const selectedCompFim = sessionStorage.getItem('filtroCompFim') || '';

      const optsEmpresa = empresasCache.map(e =>
        \`<option value="\${e.cnpj}" \${e.cnpj===selectedCnpj?'selected':''}>\${escapeHtml(e.razao_social)} (\${e.cnpj})</option>\`).join('');

      main.innerHTML = \`
        <div class="page-head">
          <div><h1>\${titulo}</h1><p>\${subtitulo}</p></div>
        </div>
        <div class="card">
          <div class="card-head">
            <div class="filters">
              <label>Empresa</label>
              <select id="filtroEmpresa">\${optsEmpresa || '<option value="">— Cadastre uma empresa primeiro —</option>'}</select>
              <label>Período</label>
              <input id="filtroComp" type="month" value="\${selectedComp}" title="competência inicial">
              <span class="muted sm-text">até</span>
              <input id="filtroCompFim" type="month" value="\${selectedCompFim}" title="competência final — deixe vazio para só o mês inicial">
              <button class="btn outline sm" id="btnAplicar">aplicar</button>
              <button class="btn outline sm" id="btnLimpar">limpar</button>
            </div>
            <div id="totaisNota" class="muted sm-text"></div>
          </div>
          <div class="card-body">
            <div id="tabelaNotas" class="skeleton">carregando…</div>
          </div>
        </div>
      \`;

      async function carregar() {
        const cnpj = $('filtroEmpresa').value;
        const comp = $('filtroComp').value;
        const compFim = $('filtroCompFim').value;
        console.log('[Buscador NFS-e] carregar notas:', { cnpj, comp, compFim, papel });
        if (!cnpj) { $('tabelaNotas').innerHTML = '<div class="empty">Cadastre uma empresa primeiro.</div>'; return; }
        $('tabelaNotas').innerHTML = '<div class="skeleton">carregando…</div>';
        try {
          const qs = new URLSearchParams({ cnpj, papel });
          let ini = comp, fim = compFim;
          if (ini && fim && fim < ini) { const tmp = ini; ini = fim; fim = tmp; }
          if (ini && fim) { qs.set('compIni', ini); qs.set('compFim', fim); qs.set('limit', '1000'); }
          else if (ini) qs.set('competencia', ini);
          else if (fim) qs.set('competencia', fim);
          const t0 = Date.now();
          const notas = await fetchJson('/api/documentos?' + qs.toString());
          console.log('[Buscador NFS-e] ' + notas.length + ' notas em ' + (Date.now()-t0) + 'ms');
          if (notas.length === 0) {
            $('tabelaNotas').innerHTML = '<div class="empty"><div class="icon">📄</div>Nenhuma nota encontrada nos filtros aplicados.<br><small class="muted">Tente outra competência ou limpe o filtro.</small></div>';
            $('totaisNota').textContent = '';
            return;
          }
          const totalValor = notas.reduce((a,n) => a + (n.valorServico || 0), 0);
          const totalISS = notas.reduce((a,n) => a + (n.valorISS || 0), 0);
          const _periodo = (comp && compFim) ? (fmtCompetenciaBR(comp) + '–' + fmtCompetenciaBR(compFim) + ' · ') : (comp ? fmtCompetenciaBR(comp) + ' · ' : '');
          $('totaisNota').innerHTML = \`\${_periodo}<span class="strong">\${notas.length}</span> notas · serviço \${fmtMoeda(totalValor)} · ISS \${fmtMoeda(totalISS)}\`;

          const colContra = papel === 'prestador' ? 'Tomador' : 'Prestador';
          const linhas = notas.map(n => {
            const contra = papel === 'prestador' ? n.tomadorNome : n.prestadorNome;
            const contraCnpj = papel === 'prestador' ? n.tomadorCnpj : n.prestadorCnpj;
            const issBadge = n.issRetido ? '<span class="badge laranja">retido</span>' : '<span class="badge cinza">próprio</span>';
            const dlHref = n.chave
              ? '/api/documento/xml?chave=' + encodeURIComponent(n.chave)
              : '/api/documento/xml?nsu=' + n.nsu + '&cnpj=' + n.cnpj;
            const dlNome = (n.chave ? n.chave : ('nsu-' + n.nsu)) + '.xml';
            return \`<tr>
              <td>\${fmtData(n.dataEmissao)}</td>
              <td><span class="strong">\${escapeHtml(n.numero || '')}</span></td>
              <td><div class="strong">\${escapeHtml(contra || '—')}</div><div class="sm-text muted">\${escapeHtml(contraCnpj || '')}</div></td>
              <td>\${escapeHtml(n.codigoLC116 || '–')}</td>
              <td class="num"><span class="strong">\${fmtMoeda(n.valorServico)}</span></td>
              <td class="num">\${(n.aliquotaISS||0).toFixed(2)}%</td>
              <td class="num">\${fmtMoeda(n.valorISS)}</td>
              <td>\${issBadge}</td>
              <td class="num">\${fmtMoeda(n.csrf)}</td>
              <td class="num">\${fmtMoeda(n.irrf)}</td>
              <td class="num">
                <a class="btn outline sm" href="\${dlHref}" download="\${dlNome}" title="Baixar XML desta nota">📥 XML</a>
                \${n.chave ? \`<a class="btn azul sm pdf-btn" data-chave="\${n.chave}" href="/api/documento/pdf?chave=\${encodeURIComponent(n.chave)}" target="_blank" title="Abrir DANFSe (PDF)">📄 PDF</a>\` : ''}
              </td>
            </tr>\`;
          }).join('');
          $('tabelaNotas').innerHTML = \`
            <table>
              <thead><tr>
                <th>Emissão</th><th>Nº NFS-e</th><th>\${colContra}</th>
                <th>LC 116</th><th class="num">Valor serviço</th>
                <th class="num">Alíquota</th><th class="num">ISS</th><th>ISS</th>
                <th class="num">CSRF</th><th class="num">IRRF</th>
                <th class="num">Ações</th>
              </tr></thead>
              <tbody>\${linhas}</tbody>
            </table>
          \`;
          // Status dos PDFs (oficial cacheado vs ainda não baixado)
          atualizarBadgesPdf();
        } catch (e) {
          console.error('[Buscador NFS-e] erro carregando notas', e);
          $('tabelaNotas').innerHTML = '<div class="empty">Erro: ' + escapeHtml(e.message) + '</div>';
        }
      }

      async function atualizarBadgesPdf() {
        const botoes = document.querySelectorAll('.pdf-btn');
        if (!botoes.length) return;
        const chaves = Array.from(botoes).map((b) => b.dataset.chave).filter(Boolean);
        try {
          const qs = new URLSearchParams({ chaves: chaves.join(',') });
          const r = await fetch('/api/documento/pdf-status?' + qs.toString());
          if (!r.ok) return;
          const status = await r.json();
          botoes.forEach((b) => {
            const s = status[b.dataset.chave];
            if (s === 'oficial') {
              b.classList.add('verde');
              b.classList.remove('azul');
              b.innerHTML = '📄 PDF ✓';
              b.title = 'PDF oficial assinado pela Receita (já baixado)';
            } else {
              b.title = 'Clique pra baixar o PDF — vai tentar o oficial primeiro';
            }
          });
        } catch { /* offline ou bug — não atrapalha */ }
      }

      // Handlers — usam addEventListener (evita problemas de timing com onclick=globais)
      $('btnAplicar').addEventListener('click', () => {
        sessionStorage.setItem('filtroCnpj', $('filtroEmpresa').value);
        sessionStorage.setItem('filtroComp', $('filtroComp').value);
        sessionStorage.setItem('filtroCompFim', $('filtroCompFim').value);
        carregar();
      });
      $('btnLimpar').addEventListener('click', () => {
        sessionStorage.removeItem('filtroComp');
        sessionStorage.removeItem('filtroCompFim');
        $('filtroComp').value = '';
        $('filtroCompFim').value = '';
        carregar();
      });
      $('filtroEmpresa').addEventListener('change', () => {
        sessionStorage.setItem('filtroCnpj', $('filtroEmpresa').value);
        carregar();
      });

      carregar();
    }

    // ====================================================
    // PÁGINA: Detalhe da empresa (dashboard contábil)
    // ====================================================
    async function renderDetalheEmpresa(id) {
      const compSalva = sessionStorage.getItem('detalheEmpresa_comp_' + id) || '';

      main.innerHTML = \`
        <div class="page-head">
          <div>
            <div class="breadcrumb"><a href="#/empresas">← Empresas</a></div>
            <h1 id="empresaTitulo">Carregando…</h1>
            <p id="empresaSub" class="muted"></p>
          </div>
          <div class="filters">
            <label>Competência</label>
            <input id="detComp" type="month" value="\${compSalva}">
            <button class="btn outline sm" id="detAplicar">aplicar</button>
            <button class="btn outline sm" id="detLimpar">limpar (todas)</button>
            <button class="btn azul sm" id="detExportar">📦 Exportar Domínio</button>
          </div>
        </div>
        <div id="detalheBody" class="skeleton">carregando…</div>
      \`;

      $('detAplicar').addEventListener('click', () => {
        sessionStorage.setItem('detalheEmpresa_comp_' + id, $('detComp').value);
        carregar();
      });
      $('detLimpar').addEventListener('click', () => {
        sessionStorage.removeItem('detalheEmpresa_comp_' + id);
        $('detComp').value = '';
        carregar();
      });
      $('detExportar').addEventListener('click', () => {
        let comp = $('detComp').value;
        if (!comp) {
          const entrada = prompt('Mês/ano (MM/AAAA, ex.: 06/2026):', hojeCompetenciaBR());
          comp = parseCompetenciaBR(entrada);
        }
        if (!comp || !/^\\d{4}-\\d{2}$/.test(comp)) return toast('Competência inválida — use MM/AAAA', 'err');
        const cnpj = empresasCache.find(e => e.id === id)?.cnpj;
        if (!cnpj) return toast('CNPJ não encontrado', 'err');
        const url = '/api/exportar/dominio?cnpj=' + encodeURIComponent(cnpj) + '&competencia=' + comp;
        toast('📦 Gerando pacote…', 'ok');
        const a = document.createElement('a');
        a.href = url; a.download = 'nfse_' + cnpj + '_' + comp + '.zip';
        document.body.appendChild(a); a.click(); a.remove();
      });

      async function carregar() {
        $('detalheBody').innerHTML = '<div class="skeleton">analisando notas…</div>';
        try {
          const comp = $('detComp').value;
          const qs = comp ? '?competencia=' + comp : '';
          const r = await fetchJson('/api/empresa/' + id + '/resumo' + qs);
          $('empresaTitulo').textContent = r.empresa.razao;
          $('empresaSub').textContent = 'CNPJ ' + r.empresa.cnpj + ' · ambiente ' + r.empresa.ambiente + (comp ? ' · competência ' + fmtCompetenciaBR(comp) : ' · todas competências');

          const t = r.totais;
          const lc116Rows = r.porLC116.length === 0
            ? '<tr><td colspan="4" class="empty">Sem dados.</td></tr>'
            : r.porLC116.map(s => \`<tr>
                <td><code>\${s.codigo}</code></td>
                <td class="sm-text">\${escapeHtml(s.descricao || '–')}</td>
                <td class="num">\${fmtNum(s.count)}</td>
                <td class="num strong">\${fmtMoeda(s.valor)}</td>
              </tr>\`).join('');

          const tomadoresRows = r.porContraparte.tomadores.length === 0
            ? '<tr><td colspan="3" class="empty">Sem notas como prestador.</td></tr>'
            : r.porContraparte.tomadores.map(c => \`<tr>
                <td><div class="strong">\${escapeHtml(c.nome || '(sem nome)')}</div><div class="sm-text muted">\${c.cnpj}</div></td>
                <td class="num">\${fmtNum(c.count)}</td>
                <td class="num strong">\${fmtMoeda(c.valor)}</td>
              </tr>\`).join('');

          const prestadoresRows = r.porContraparte.prestadores.length === 0
            ? '<tr><td colspan="3" class="empty">Sem notas como tomador.</td></tr>'
            : r.porContraparte.prestadores.map(c => \`<tr>
                <td><div class="strong">\${escapeHtml(c.nome || '(sem nome)')}</div><div class="sm-text muted">\${c.cnpj}</div></td>
                <td class="num">\${fmtNum(c.count)}</td>
                <td class="num strong">\${fmtMoeda(c.valor)}</td>
              </tr>\`).join('');

          const evolucaoRows = (r.porCompetencia || []).length === 0 || comp
            ? null
            : r.porCompetencia.map(c => \`<tr>
                <td><span class="strong">\${fmtCompetenciaBR(c.competencia)}</span></td>
                <td class="num">\${fmtNum(c.count)}</td>
                <td class="num strong">\${fmtMoeda(c.valor)}</td>
              </tr>\`).join('');

          $('detalheBody').innerHTML = \`
            <div class="kpi-cluster">
              <div class="kpi-mini azul">
                <div class="l">Total de notas</div>
                <div class="v">\${fmtNum(t.totalNotas)}</div>
              </div>
              <div class="kpi-mini azul">
                <div class="l">Prestadas (emitidas)</div>
                <div class="v">\${fmtNum(t.notasPrestadas)}</div>
              </div>
              <div class="kpi-mini">
                <div class="l">Tomadas (recebidas)</div>
                <div class="v">\${fmtNum(t.notasTomadas)}</div>
              </div>
              <div class="kpi-mini">
                <div class="l">Canceladas</div>
                <div class="v">\${fmtNum(t.notasCanceladas)}</div>
              </div>
            </div>

            <div class="kpi-cluster">
              <div class="kpi-mini verde">
                <div class="l">Faturamento (serviço prestado)</div>
                <div class="v">\${fmtMoeda(t.faturamento)}</div>
              </div>
              <div class="kpi-mini">
                <div class="l">Valor pago a fornecedores</div>
                <div class="v">\${fmtMoeda(t.valorPagoAFornecedores)}</div>
              </div>
              <div class="kpi-mini laranja">
                <div class="l">ISS próprio</div>
                <div class="v">\${fmtMoeda(t.issProprio)}</div>
              </div>
              <div class="kpi-mini laranja">
                <div class="l">ISS retido</div>
                <div class="v">\${fmtMoeda(t.issRetido)}</div>
              </div>
            </div>

            <div class="kpi-cluster">
              <div class="kpi-mini laranja">
                <div class="l">IRRF retido</div>
                <div class="v">\${fmtMoeda(t.irrfRetido)}</div>
              </div>
              <div class="kpi-mini laranja">
                <div class="l">CSRF (PIS+COFINS+CSLL)</div>
                <div class="v">\${fmtMoeda(t.csrfRetido)}</div>
              </div>
              <div class="kpi-mini laranja">
                <div class="l">INSS retido</div>
                <div class="v">\${fmtMoeda(t.inssRetido)}</div>
              </div>
              <div class="kpi-mini verde">
                <div class="l">Valor líquido (prestado)</div>
                <div class="v">\${fmtMoeda(t.valorLiquidoPrestador)}</div>
              </div>
            </div>

            <div class="two-col">
              <div class="card">
                <div class="card-head"><h2>Top serviços (LC 116)</h2></div>
                <div class="card-body">
                  <table>
                    <thead><tr><th>Código</th><th>Descrição</th><th class="num">Notas</th><th class="num">Valor</th></tr></thead>
                    <tbody>\${lc116Rows}</tbody>
                  </table>
                </div>
              </div>
              \${evolucaoRows ? \`<div class="card">
                <div class="card-head"><h2>Por competência</h2></div>
                <div class="card-body">
                  <table>
                    <thead><tr><th>Mês</th><th class="num">Notas</th><th class="num">Valor</th></tr></thead>
                    <tbody>\${evolucaoRows}</tbody>
                  </table>
                </div>
              </div>\` : '<div class="card"><div class="card-head"><h2>Resumo do mês</h2></div><div class="card-body padded muted">Visualização da série histórica disponível ao limpar o filtro de competência.</div></div>'}
            </div>

            <div class="two-col">
              <div class="card">
                <div class="card-head"><h2>Top clientes (tomadores)</h2></div>
                <div class="card-body">
                  <table>
                    <thead><tr><th>Tomador</th><th class="num">Notas</th><th class="num">Valor</th></tr></thead>
                    <tbody>\${tomadoresRows}</tbody>
                  </table>
                </div>
              </div>
              <div class="card">
                <div class="card-head"><h2>Top fornecedores (prestadores)</h2></div>
                <div class="card-body">
                  <table>
                    <thead><tr><th>Prestador</th><th class="num">Notas</th><th class="num">Valor</th></tr></thead>
                    <tbody>\${prestadoresRows}</tbody>
                  </table>
                </div>
              </div>
            </div>
          \`;
        } catch (e) {
          $('detalheBody').innerHTML = '<div class="empty">Erro: ' + escapeHtml(e.message) + '</div>';
        }
      }
      // Garante empresasCache (pra Exportar saber CNPJ)
      if (empresasCache.length === 0) {
        try { empresasCache = await fetchJson('/api/empresas'); } catch {}
      }
      carregar();
    }

    // ====================================================
    // PÁGINA: Conciliação (ADN x Portal)
    // ====================================================
    async function renderConciliacao() {
      if (empresasCache.length === 0) {
        try { empresasCache = await fetchJson('/api/empresas'); } catch {}
      }
      // Default: overview (visão geral de TODAS as empresas) — mais útil pro escritório
      const selectedCnpj = sessionStorage.getItem('conciliacao_cnpj') || '__OVERVIEW__';
      const selectedComp = sessionStorage.getItem('filtroComp') || '';
      const optsEmpresa = empresasCache.map(e =>
        \`<option value="\${e.cnpj}" \${e.cnpj===selectedCnpj?'selected':''}>\${escapeHtml(e.razao_social)} (\${e.cnpj})</option>\`).join('');

      const overviewSel = selectedCnpj === '__OVERVIEW__' ? 'selected' : '';
      const optsComOverview = '<option value="__OVERVIEW__" ' + overviewSel + '>📊 Visão geral (todas as empresas)</option>' + optsEmpresa;

      main.innerHTML = \`
        <div class="page-head">
          <div>
            <h1>Conciliação ADN × Portal</h1>
            <p>Detecta notas que apareceram no portal nacional mas que o ADN ainda não distribuiu. Permite baixar via API Sefin Nacional sem esperar a Receita.</p>
          </div>
        </div>
        <div class="card">
          <div class="card-head">
            <div class="filters">
              <label>Empresa</label>
              <select id="conEmpresa">\${optsComOverview}</select>
              <label>Competência</label>
              <input id="conComp" type="month" value="\${selectedComp}">
              <button class="btn outline sm" id="conAplicar">aplicar</button>
              <button class="btn outline sm" id="conLimpar">limpar</button>
            </div>
          </div>
          <div class="card-body padded" id="conResultado">
            <div class="skeleton">carregando…</div>
          </div>
        </div>
      \`;

      async function carregar() {
        const cnpj = $('conEmpresa').value;
        const comp = $('conComp').value;
        if (!cnpj) { $('conResultado').innerHTML = '<div class="empty">Cadastre uma empresa primeiro.</div>'; return; }

        // ============== MODO OVERVIEW (multi-empresa) ==============
        if (cnpj === '__OVERVIEW__') {
          $('conResultado').innerHTML = '<div class="skeleton">carregando overview…</div>';
          try {
            const ov = await fetchJson('/api/conciliacao/overview');
            const totRow = ov.totalPendentes === 0
              ? '<span class="badge verde">✓ todas saudáveis</span>'
              : '<span class="badge laranja">⚠ ' + ov.totalPendentes + ' nota(s) aguardando ADN</span>';
            const linhas = ov.empresas.map(e => {
              let statusBadge;
              if (e.status === 'nao-verificado') statusBadge = '<span class="badge cinza">ℹ portal não verificado</span>';
              else if (e.status === 'saudavel') statusBadge = '<span class="badge verde">✓ saudável</span>';
              else if (e.status === 'critico') statusBadge = '<span class="badge vermelho">🔴 crítico</span>';
              else statusBadge = '<span class="badge laranja">⚠ atenção</span>';
              const acao = e.soPortal > 0
                ? '<button class="btn sm" data-empresa-id="' + e.id + '" data-tipo="overview">🔄 Resolver (' + e.soPortal + ')</button>'
                : '<span class="muted sm-text">—</span>';
              return \`<tr>
                <td><a class="empresa-link" href="#/empresa/\${e.id}">\${escapeHtml(e.razao)}</a><div class="sm-text muted">\${e.cnpj}</div></td>
                <td class="num">\${fmtNum(e.adn)}</td>
                <td class="num">\${fmtNum(e.portal)}</td>
                <td class="num strong">\${fmtNum(e.emComum)}</td>
                <td class="num"><span class="strong" style="color:\${e.soPortal>0?'var(--laranja-600)':'var(--cinza-500)'}">\${e.soPortal}</span></td>
                <td>\${statusBadge}</td>
                <td>\${acao}</td>
              </tr>\`;
            }).join('') || '<tr><td colspan="7" class="empty">Sem empresas cadastradas.</td></tr>';
            $('conResultado').innerHTML = \`
              <div class="card" style="margin-bottom:18px; background:linear-gradient(135deg, #f8fafc 0%, white 100%); border:1px solid var(--cinza-100)">
                <div class="card-body padded" style="display:flex; align-items:center; justify-content:space-between">
                  <div>
                    <div style="font-size:13px; color:var(--cinza-500); margin-bottom:4px">SAÚDE DO ESCRITÓRIO</div>
                    <div style="font-size:18px; font-weight:600; color:var(--cinza-900)">\${ov.empresas.length} empresa(s) monitorada(s)</div>
                  </div>
                  <div>\${totRow}</div>
                </div>
              </div>
              <table>
                <thead><tr>
                  <th>Empresa</th>
                  <th class="num">ADN</th>
                  <th class="num">Portal</th>
                  <th class="num">Conciliadas</th>
                  <th class="num">⚡ Pendentes</th>
                  <th>Status</th>
                  <th>Ação</th>
                </tr></thead>
                <tbody>\${linhas}</tbody>
              </table>
            \`;
          } catch (e) {
            $('conResultado').innerHTML = '<div class="empty">Erro: ' + escapeHtml(e.message) + '</div>';
          }
          return;
        }

        // ============== MODO POR EMPRESA ==============
        $('conResultado').innerHTML = '<div class="skeleton">cruzando ADN × Portal…</div>';
        try {
          const qs = new URLSearchParams({ cnpj });
          if (comp) qs.set('competencia', comp);
          const r = await fetchJson('/api/conciliacao?' + qs.toString());
          const t = r.totais;
          const okBadge = '<span class="badge verde">✓ saudável</span>';
          const alertBadge = '<span class="badge laranja">⚠ atenção</span>';

          const linhasSoADN = r.soADN.length === 0
            ? '<tr><td colspan="3" class="empty">Nenhuma nota presente só no ADN.</td></tr>'
            : r.soADN.map(d => \`<tr>
                <td><code>\${(d.chave_acesso || '').slice(0,20)}…</code></td>
                <td>NSU \${d.nsu}</td>
                <td>\${fmtData(d.data_hora_geracao)}</td>
              </tr>\`).join('');

          const linhasSoPortal = r.soPortal.length === 0
            ? '<tr><td colspan="3" class="empty">Nenhuma nota presente só no portal.</td></tr>'
            : r.soPortal.map(n => \`<tr>
                <td><code>\${(n.chave_acesso || '').slice(0,20)}…</code></td>
                <td>\${n.competencia || '–'}</td>
                <td>\${n.ator || '–'}</td>
              </tr>\`).join('');

          $('conResultado').innerHTML = \`
            \${t.soPortal > 0 ? \`
              <div class="card" style="background:linear-gradient(135deg, #fff4ec 0%, #fffaf5 100%); border:1px solid #fed7aa; margin-bottom:18px">
                <div class="card-body padded" style="display:flex; align-items:center; justify-content:space-between; gap:16px">
                  <div>
                    <div style="font-size:14px; font-weight:600; color:var(--laranja-600); margin-bottom:4px">⚡ \${t.soPortal} nota(s) detectada(s) no portal mas ainda não no ADN</div>
                    <div style="font-size:13px; color:var(--cinza-700)">O sistema pode consultar essas notas diretamente na API Sefin Nacional <strong>sem esperar o ADN distribuir</strong>.</div>
                  </div>
                  <button class="btn" id="btnAutoConsultar" data-empresa-id="\${r.empresa.id}" style="white-space:nowrap">🔄 Buscar agora (\${t.soPortal})</button>
                </div>
              </div>
            \` : ''}

            <div class="kpi-grid" style="margin-bottom:18px">
              <div class="kpi azul">
                <div class="kpi-label">Total ADN</div>
                <div class="kpi-value">\${fmtNum(t.adn)}</div>
                <div class="kpi-delta">via API oficial</div>
              </div>
              <div class="kpi">
                <div class="kpi-label">Total Portal</div>
                <div class="kpi-value">\${fmtNum(t.portal)}</div>
                <div class="kpi-delta">via scraper autenticado</div>
              </div>
              <div class="kpi accent">
                <div class="kpi-label">Conciliadas</div>
                <div class="kpi-value">\${fmtNum(t.emComum)}</div>
                <div class="kpi-delta">presentes nas duas fontes</div>
              </div>
              <div class="kpi">
                <div class="kpi-label">⚡ Pendentes do ADN</div>
                <div class="kpi-value" style="color:\${t.soPortal>0?'var(--laranja-500)':(t.portal===0?'var(--cinza-500)':'var(--verde)')}">\${fmtNum(t.soPortal)}</div>
                <div class="kpi-delta">\${t.portal === 0 ? '<span class="badge cinza">ℹ portal não verificado</span>' : (t.soPortal === 0 ? okBadge : alertBadge)}</div>
              </div>
            </div>
            \${t.portal === 0 ? \`
              <div class="card" style="background:linear-gradient(135deg, #f1f5f9 0%, white 100%); border:1px dashed var(--cinza-300); margin-bottom:18px">
                <div class="card-body padded" style="text-align:center">
                  <div style="font-size:14px; color:var(--cinza-700); margin-bottom:8px">
                    ℹ Esta empresa ainda não foi conciliada com o portal nacional.
                  </div>
                  <div style="font-size:12px; color:var(--cinza-500)">
                    Pra conciliação completa, é preciso rodar o scraper do portal pelo menos uma vez. (CLI: <code>portal:baixar:competencia --id \${r.empresa.id} --competencia \${comp || 'YYYY-MM'}</code>)
                  </div>
                </div>
              </div>
            \` : ''}

            <div class="two-col">
              <div class="card">
                <div class="card-head">
                  <h2>⚡ Pendentes do ADN — precisam ação (<span class="badge laranja">\${t.soPortal}</span>)</h2>
                </div>
                <div class="card-body">
                  <table>
                    <thead><tr><th>Chave</th><th>Compet.</th><th>Ator</th></tr></thead>
                    <tbody>\${linhasSoPortal}</tbody>
                  </table>
                </div>
              </div>
              <div class="card">
                <div class="card-head">
                  <h2>Histórico só no ADN (<span class="badge azul">\${t.soADN}</span>) <span class="muted sm-text">— portal ainda não verificado</span></h2>
                </div>
                <div class="card-body">
                  <table>
                    <thead><tr><th>Chave</th><th>NSU</th><th>Geração</th></tr></thead>
                    <tbody>\${linhasSoADN}</tbody>
                  </table>
                </div>
              </div>
            </div>

            <div class="card" style="margin-top:18px">
              <div class="card-head"><h2>Como interpretar</h2></div>
              <div class="card-body padded">
                <p><strong style="color:var(--azul-700)">Só no ADN</strong> · raro. Pode acontecer com notas muito novas que ainda não apareceram na listagem do portal, ou se o scraper do portal falhou na última passada.</p>
                <p><strong style="color:var(--laranja-600)">Só no Portal</strong> · mais comum. O ADN tem atraso típico de horas após a emissão. Se persistir por dias, é sinal de problema (cert sem permissão, município não aderente).</p>
                <p><strong style="color:var(--verde)">Em comum</strong> · saudável. Quanto maior esse número, mais confiança você tem no fechamento do mês.</p>
              </div>
            </div>
          \`;
        } catch (e) {
          $('conResultado').innerHTML = '<div class="empty">Erro: ' + escapeHtml(e.message) + '</div>';
        }
      }

      $('conAplicar').addEventListener('click', () => {
        sessionStorage.setItem('conciliacao_cnpj', $('conEmpresa').value);
        sessionStorage.setItem('filtroComp', $('conComp').value);
        carregar();
      });
      $('conLimpar').addEventListener('click', () => {
        sessionStorage.removeItem('filtroComp');
        $('conComp').value = '';
        carregar();
      });
      $('conEmpresa').addEventListener('change', () => {
        sessionStorage.setItem('conciliacao_cnpj', $('conEmpresa').value);
        carregar();
      });

      // Delegação pro botão de auto-consulta (criado dinamicamente)
      // Cobre #btnAutoConsultar (modo por empresa) E botões "🔄 Resolver" do overview
      $('conResultado').addEventListener('click', async (ev) => {
        const btn = ev.target.closest('[data-empresa-id]');
        if (!btn) return;
        const empresaId = parseInt(btn.dataset.empresaId, 10);
        if (!empresaId) return;
        btn.disabled = true;
        const txtOriginal = btn.textContent;
        btn.textContent = '🔄 Consultando Sefin Nacional...';
        try {
          const r = await fetchJson('/api/conciliacao/auto-consultar/' + empresaId, { method:'POST' });
          if (r.tentadas === 0) {
            toast(r.mensagem || 'Nada a fazer', 'ok');
          } else {
            toast(\`✓ \${r.sucessos}/\${r.tentadas} notas baixadas via Sefin Nacional\${r.falhas.length ? ' · ' + r.falhas.length + ' falha(s)' : ''}\`, r.sucessos > 0 ? 'ok' : 'warn');
          }
          carregar(); // recarrega a tela mostrando o novo estado
        } catch (e) {
          toast('Erro: ' + e.message, 'err');
          btn.disabled = false;
          btn.textContent = txtOriginal;
        }
      });

      carregar();
    }

    // ====================================================
    // PÁGINA: Cancelamentos
    // ====================================================
    async function renderCancelamentos() {
      if (empresasCache.length === 0) {
        try { empresasCache = await fetchJson('/api/empresas'); } catch {}
      }
      const selectedCnpj = sessionStorage.getItem('filtroCnpj') || (empresasCache[0]?.cnpj || '');
      const optsEmpresa = '<option value="">Todas as empresas</option>' + empresasCache.map(e =>
        \`<option value="\${e.cnpj}" \${e.cnpj===selectedCnpj?'selected':''}>\${escapeHtml(e.razao_social)} (\${e.cnpj})</option>\`).join('');

      main.innerHTML = \`
        <div class="page-head">
          <div><h1>Cancelamentos & Substituições</h1><p>Eventos detectados em notas vinculadas às empresas cadastradas.</p></div>
        </div>
        <div class="card">
          <div class="card-head">
            <div class="filters">
              <label>Empresa</label>
              <select id="filtroEmpresaCanc">\${optsEmpresa}</select>
              <button class="btn outline sm" onclick="carregarCancelamentos()">aplicar</button>
            </div>
            <div id="totaisCanc" class="muted sm-text"></div>
          </div>
          <div class="card-body">
            <div id="tabelaCanc" class="skeleton">carregando…</div>
          </div>
        </div>
      \`;

      window.carregarCancelamentos = async () => {
        const cnpj = $('filtroEmpresaCanc').value;
        $('tabelaCanc').innerHTML = '<div class="skeleton">carregando…</div>';
        try {
          const qs = new URLSearchParams();
          if (cnpj) qs.set('cnpj', cnpj);
          const eventos = await fetchJson('/api/cancelamentos?' + qs.toString());
          if (eventos.length === 0) {
            $('tabelaCanc').innerHTML = '<div class="empty"><div class="icon">✅</div>Nenhum cancelamento detectado.</div>';
            $('totaisCanc').textContent = '';
            return;
          }
          $('totaisCanc').innerHTML = \`<span class="strong">\${eventos.length}</span> evento(s) de cancelamento\`;
          const linhas = eventos.map(ev => {
            const tipo = ev.tipoEvento === '99' || /substitu/i.test(ev.motivo || '') ?
              '<span class="badge laranja">substituição</span>' :
              '<span class="badge vermelho">cancelamento</span>';
            const dlEvento = '/api/documento/xml?nsu=' + ev.nsu + '&cnpj=' + ev.cnpj;
            const dlSub = ev.chaveSubstituta ?
              '<a class="btn outline sm" href="/api/documento/xml?chave=' + encodeURIComponent(ev.chaveSubstituta) + '" download="' + ev.chaveSubstituta + '.xml">📥 substituta</a>' :
              '–';
            return \`<tr>
              <td>\${fmtData(ev.dhEvento)}</td>
              <td><code>\${(ev.chaveAcesso || '').slice(0,20)}…</code></td>
              <td>\${tipo}</td>
              <td>\${escapeHtml(ev.motivo || '–')}</td>
              <td>\${ev.chaveSubstituta ? '<code>'+ev.chaveSubstituta.slice(0,20)+'…</code>' : '–'}</td>
              <td class="num"><a class="btn outline sm" href="\${dlEvento}" download="evento-\${ev.nsu}.xml">📥 evento</a> \${dlSub}</td>
            </tr>\`;
          }).join('');
          $('tabelaCanc').innerHTML = \`
            <table>
              <thead><tr><th>Data</th><th>Chave original</th><th>Tipo</th><th>Motivo</th><th>Chave substituta</th><th class="num">Ações</th></tr></thead>
              <tbody>\${linhas}</tbody>
            </table>
          \`;
        } catch (e) {
          $('tabelaCanc').innerHTML = '<div class="empty">Erro: ' + escapeHtml(e.message) + '</div>';
        }
      };
      carregarCancelamentos();
    }

    function exportarDominio(cnpj, razao) {
      const entrada = prompt('Exportar pacote de XMLs para qual mês/ano? (MM/AAAA, ex.: 06/2026)', hojeCompetenciaBR());
      if (!entrada) return;
      const competencia = parseCompetenciaBR(entrada);
      if (!competencia) return toast('Competência inválida — use MM/AAAA, ex.: 06/2026', 'err');
      const url = '/api/exportar/dominio?cnpj=' + encodeURIComponent(cnpj) + '&competencia=' + competencia;
      toast('📦 Gerando pacote de ' + razao + '…', 'ok');
      const a = document.createElement('a');
      a.href = url;
      a.download = 'nfse_' + cnpj + '_' + competencia + '.zip';
      document.body.appendChild(a); a.click(); a.remove();
    }
    function relatorioFaturamento(cnpj, razao) {
      const entrada = prompt('Relatório de faturamento de qual mês/ano? (MM/AAAA, ex.: 06/2026)', hojeCompetenciaBR());
      if (!entrada) return;
      const competencia = parseCompetenciaBR(entrada);
      if (!competencia) return toast('Competência inválida — use MM/AAAA, ex.: 06/2026', 'err');
      const url = '/api/relatorio/faturamento?cnpj=' + encodeURIComponent(cnpj) + '&competencia=' + competencia;
      toast('📊 Gerando relatório de ' + razao + '…', 'ok');
      window.open(url, '_blank');
    }
    function toggleTodas(cb) {
      document.querySelectorAll('.selEmp').forEach((x) => { x.checked = cb.checked; });
    }
    async function buscarTodas(btn) {
      try {
        if (btn) { btn.disabled = true; btn.textContent = '⏳ iniciando…'; }
        const r = await fetch('/api/autosync/rodar', { method: 'POST' });
        if (r.ok) toast('▶ Buscando todas as empresas — acompanhe no selo do canto.', 'ok');
        else toast('Não consegui iniciar a busca agora.', 'err');
      } catch { toast('Sem conexão com o servidor.', 'err'); }
      finally { if (btn) { setTimeout(() => { btn.disabled = false; btn.textContent = '▶ Buscar todas'; }, 2500); } }
    }

    async function exportarLote() {
      const sel = Array.from(document.querySelectorAll('.selEmp:checked')).map((x) => x.value);
      let escopo;
      if (sel.length === 0) {
        if (!confirm('Nenhuma empresa marcada.\\n\\nExportar o fechamento de TODAS as empresas?')) return;
        escopo = 'todas as empresas';
      } else {
        escopo = sel.length + ' empresa(s)';
      }
      const entrada = prompt('Fechamento em lote — qual mês/ano? (MM/AAAA, ex.: 06/2026)', hojeCompetenciaBR());
      if (!entrada) return;
      const competencia = parseCompetenciaBR(entrada);
      if (!competencia) return toast('Competência inválida — use MM/AAAA, ex.: 06/2026', 'err');
      const incluirPdf = confirm('Incluir o DANFSe (PDF) de cada nota?\\n\\nOK = sim (mais completo, porém mais lento)\\nCancelar = não (mais rápido)');
      toast('📦 Gerando fechamento de ' + escopo + ' (' + competencia + ')… pode demorar um pouco.', 'ok');
      try {
        const r = await fetch('/api/exportar/lote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cnpjs: sel, competencia, incluirPdf }),
        });
        if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || ('HTTP ' + r.status)); }
        const blob = await r.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'fechamento_' + competencia + '.zip';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        const n = r.headers.get('X-Empresas') || '?';
        toast('✅ Fechamento gerado (' + n + ' empresa(s))!', 'ok');
      } catch (e) { toast('Erro: ' + e.message, 'err'); }
    }
    function abrirCadastro() {
      $('frmCadastrar').reset();
      $('badgeMunicipio').innerHTML = '';
      $('dlgCadastrar').showModal();
      setTimeout(() => $('inpCnpj').focus(), 60);
    }

    let _trocarCertId = null;
    function abrirTrocarCert(id, cnpj, razao){
      _trocarCertId = id;
      $('frmTrocarCert').reset();
      $('dtcMsg').textContent = '';
      $('dtcSub').textContent = 'Empresa ' + razao + ' (' + cnpj + ') — envie o novo .pfx. Cifrado com AES-256-GCM.';
      $('dlgTrocarCert').showModal();
    }
    async function trocarCertificado(ev){
      if(ev) ev.preventDefault();
      const file = $('dtcPfx').files[0], senha = $('dtcSenha').value;
      if(!file || !senha){ $('dtcMsg').textContent = 'Informe a senha e o arquivo .pfx.'; return; }
      const btn = $('dtcBtn'); btn.disabled = true; btn.textContent = 'validando…';
      $('dtcMsg').textContent = 'abrindo o certificado…';
      try{
        const pfx_b64 = await lerPfxComoBase64(file);
        const r = await fetch('/api/empresa/' + _trocarCertId + '/certificado', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pfx_b64,senha})});
        const d = await r.json().catch(()=>({}));
        if(r.ok){ $('dlgTrocarCert').close(); toast('🔑 Certificado atualizado — vence ' + fmtData(d.cert_validade), 'ok'); render(); }
        else { $('dtcMsg').textContent = d.error || 'Erro ao trocar o certificado.'; }
      }catch(e){ $('dtcMsg').textContent = 'Erro: ' + e.message; }
      finally{ btn.disabled = false; btn.textContent = 'Trocar certificado'; }
    }
    setTimeout(()=>{ const f = $('frmTrocarCert'); if(f) f.addEventListener('submit', trocarCertificado); }, 120);

    // Checagem ao vivo do município (debounced) — sem chamadas em rajada
    let _municipioTimer;
    async function checarMunicipio() {
      clearTimeout(_municipioTimer);
      _municipioTimer = setTimeout(async () => {
        const uf = $('inpUF').value;
        const nome = $('inpMunicipio').value.trim();
        const slot = $('badgeMunicipio');
        if (!uf || nome.length < 3) { slot.innerHTML = ''; return; }
        try {
          const qs = new URLSearchParams({ uf, nome });
          const r = await fetch('/api/municipio/status?' + qs.toString());
          if (r.status === 404) {
            slot.innerHTML = '<span class="badge cinza">município não encontrado na base oficial — verifique o nome</span>';
            return;
          }
          if (!r.ok) return;
          const m = await r.json();
          let html;
          if (m.aderenteADN && m.aderenteEmissor) {
            html = '<span class="badge verde">✅ ' + escapeHtml(m.nome) + '/' + m.uf + ' COBERTURA TOTAL: ADN + Emissor Nacional</span>' +
                   '<div class="muted sm-text" style="margin-top:4px">Vigência: ' + escapeHtml(m.inicioVigencia || '–') + '</div>';
          } else if (m.aderenteADN) {
            html = '<span class="badge verde">✅ ' + escapeHtml(m.nome) + '/' + m.uf + ' está no ADN Nacional</span>' +
                   '<div class="muted sm-text" style="margin-top:4px">Vigência: ' + escapeHtml(m.inicioVigencia || '–') + ' — as notas vão chegar automaticamente</div>';
          } else {
            html = '<span class="badge laranja">⏳ ' + escapeHtml(m.nome) + '/' + m.uf + ' ainda NÃO está no ADN</span>' +
                   '<div class="muted sm-text" style="margin-top:4px">As notas TOMADAS funcionam normal. As PRESTADAS dependem da prefeitura aderir (Reforma Tributária obriga até dez/2026).</div>';
          }
          slot.innerHTML = html;
        } catch { /* offline ou bug — não atrapalha cadastro */ }
      }, 350);
    }
    // Liga os listeners depois que o DOM carregar tudo
    setTimeout(() => {
      if ($('inpUF')) $('inpUF').addEventListener('change', checarMunicipio);
      if ($('inpMunicipio')) $('inpMunicipio').addEventListener('input', checarMunicipio);
    }, 100);
    async function remover(id, cnpj) {
      if (!confirm('Remover empresa ' + cnpj + '?\\n\\nO .pfx cifrado é apagado. Documentos baixados ficam no banco.')) return;
      try {
        await fetchJson('/api/empresa/' + id, { method:'DELETE' });
        toast('Empresa ' + cnpj + ' removida', 'ok');
        render();
      } catch (e) { toast('Erro: ' + e.message, 'err'); }
    }
    async function abrirReset(id) {
      const v = prompt('Resetar cursor NSU para qual valor? (0 = reprocessar do zero)', '0');
      if (v == null) return;
      const nsu = parseInt(v, 10);
      if (isNaN(nsu)) return toast('Valor inválido', 'err');
      try {
        await fetchJson('/api/cursor/reset/' + id, { method:'POST', body: JSON.stringify({ nsu }) });
        toast('Cursor resetado para ' + nsu, 'ok');
        render();
      } catch (e) { toast('Erro: ' + e.message, 'err'); }
    }
    function lerPfxComoBase64(file) {
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => { const v = String(r.result || ''); resolve(v.includes(',') ? v.split(',', 2)[1] : v); };
        r.onerror = () => reject(new Error('falha lendo arquivo'));
        r.readAsDataURL(file);
      });
    }
    $('frmCadastrar').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('btnCadastrar');
      btn.disabled = true; btn.textContent = 'Enviando…';
      try {
        const file = $('inpPfx').files[0];
        if (!file) throw new Error('selecione o arquivo .pfx');
        if (file.size > 1024 * 1024) throw new Error('arquivo > 1MB — provavelmente não é um .pfx');
        const pfx_b64 = await lerPfxComoBase64(file);
        const r = await fetchJson('/api/empresa', {
          method:'POST',
          body: JSON.stringify({
            cnpj: $('inpCnpj').value.replace(/\\D/g, ''),
            razao: $('inpRazao').value.trim(),
            ambiente: $('inpAmbiente').value,
            uf: ($('inpUF').value || '').trim().toUpperCase(),
            senha: $('inpSenha').value,
            pfx_b64,
          }),
        });
        toast('✓ ' + r.razao + ' cadastrada. ' + (r.mensagem || 'Robô já está carregando o histórico em segundo plano.'), 'ok');
        $('dlgCadastrar').close();
        render();
        // Recarrega depois de 5s pra capturar progresso do onboarding
        setTimeout(render, 5000);
      } catch (e) { toast('Erro: ' + e.message, 'err'); }
      finally { btn.disabled = false; btn.textContent = 'Cadastrar'; }
    });

    // ---- Onboarding ----
    function abrirOnboarding() {
      const dlg = $('dlgOnboarding');
      if (dlg && !dlg.open) dlg.showModal();
    }
    $('btnAjuda').addEventListener('click', abrirOnboarding);
    $('btnFecharOnboarding').addEventListener('click', () => {
      if ($('naoMostrarMais').checked) localStorage.setItem('pacservice_viu_onboarding', '1');
      $('dlgOnboarding').close();
    });

    // Auto-mostrar na 1ª vez se não tiver empresas E não vimos antes
    (async function autoOnboarding() {
      if (localStorage.getItem('pacservice_viu_onboarding') === '1') return;
      try {
        const empresas = await fetchJson('/api/empresas');
        if (empresas.length === 0) {
          setTimeout(abrirOnboarding, 800);
        }
      } catch {}
    })();

    // ---- Bootstrap ----
    if (!location.hash) navegar('dashboard'); else render();
    // Atualiza dashboard automaticamente a cada 8s quando visível
    setInterval(() => { if (rotaAtual() === 'dashboard') renderSuave(); }, 8000);
  </script>
</body>
</html>`;

// ============================================
// Roteamento
// ============================================
async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;

  try {
    // Dashboard
    if (req.method === 'GET' && path === '/') {
      return html(res, 200, dashboardHtml());
    }

    if (req.method === 'GET' && path === '/api/empresas') {
      const empresas = empresasRepo.findAll.all().map((e) => {
        cursorRepo.ensure.run(e.cnpj);
        const c = cursorRepo.get.get(e.cnpj);
        return {
          ...e,
          ultimo_nsu_adn: c.ultimo_nsu,
          docs_adn: documentosRepo.countByCnpj.get(e.cnpj).total,
          notas_portal: notasRepo.countByEmpresa.get(e.id).total,
        };
      });
      return json(res, 200, empresas);
    }

    if (req.method === 'GET' && /^\/api\/empresa\/\d+$/.test(path)) {
      const id = parseInt(path.split('/').pop(), 10);
      const empresa = empresasRepo.findById.get(id);
      if (!empresa) return json(res, 404, { error: 'empresa não encontrada' });
      cursorRepo.ensure.run(empresa.cnpj);
      const c = cursorRepo.get.get(empresa.cnpj);
      return json(res, 200, {
        ...empresa,
        ultimo_nsu_adn: c.ultimo_nsu,
        docs_adn: documentosRepo.countByCnpj.get(empresa.cnpj).total,
        notas_portal: notasRepo.countByEmpresa.get(empresa.id).total,
      });
    }

    if (req.method === 'GET' && path === '/api/logs') {
      const limit = parseInt(url.searchParams.get('n') || '20', 10);
      return json(res, 200, logsRepo.recent.all(limit));
    }

    // GET /api/municipio/status?uf=GO&nome=GOIANIA
    // Devolve o status do município na adesão ao ADN (lista oficial gov.br/nfse).
    if (req.method === 'GET' && path === '/api/municipio/status') {
      const uf = url.searchParams.get('uf');
      const nome = url.searchParams.get('nome');
      if (!uf || !nome) return json(res, 400, { error: 'uf e nome obrigatórios' });
      const r = consultarMunicipio(uf, nome);
      if (!r) return json(res, 404, { error: 'município não encontrado na base oficial', uf, nome });
      return json(res, 200, r);
    }

    // GET /api/municipio/buscar?q=GOIA — autocomplete livre (até 30 resultados)
    if (req.method === 'GET' && path === '/api/municipio/buscar') {
      const q = url.searchParams.get('q') || '';
      return json(res, 200, buscarMunicipio(q));
    }

    // GET /api/municipio/stats — estatísticas agregadas pra dashboard
    if (req.method === 'GET' && path === '/api/municipio/stats') {
      return json(res, 200, getEstatisticasMunicipios());
    }

    // GET /api/status/retries — eventos recentes de retentativa do ADN
    // (servidor da Receita lento/instável). Usado pra mostrar banner amigável.
    if (req.method === 'GET' && path === '/api/status/retries') {
      const janelaSeg = parseInt(url.searchParams.get('janela') || '60', 10);
      return json(res, 200, {
        ativos: retriesNosUltimosSegundos(janelaSeg),
        totalCircular: RETRIES_RECENTES.length,
      });
    }

    // GET /api/status/autosync — progresso da busca automática ao iniciar (banner).
    if (req.method === 'GET' && path === '/api/status/autosync') {
      return json(res, 200, autoSyncStatus());
    }

    // POST /api/autosync/rodar — dispara o auto-buscar de TODAS as empresas sob demanda (botão "Buscar todas").
    if (req.method === 'POST' && path === '/api/autosync/rodar') {
      if (globalThis.__pacserviceAutoSync && globalThis.__pacserviceAutoSync.rodando) return json(res, 200, { ok: true, jaRodando: true });
      autoSyncAoIniciar({ forcar: true }).catch((e) => console.warn(`[auto-sync] manual: ${e.message}`));
      return json(res, 202, { ok: true });
    }

    // GET /api/dashboard?cnpj=...&de=YYYY-MM&ate=YYYY-MM — KPIs agregados (filtros opcionais)
    if (req.method === 'GET' && path === '/api/dashboard') {
      const fCnpj = (url.searchParams.get('cnpj') || '').replace(/\D/g, '') || null;
      const fDe   = url.searchParams.get('de')  || null;   // formato YYYY-MM
      const fAte  = url.searchParams.get('ate') || null;
      const empresas = empresasRepo.findAll.all();
      const totalEmpresas = empresas.length;
      const totalAtivas = empresas.filter((e) => e.ativa).length;
      const ultimoSync = db.prepare("SELECT MAX(iniciado_em) as m FROM sync_logs").get().m;

      // WHERE dinâmico para os queries filtrados
      const condicoes = [];
      const params = [];
      if (fCnpj) { condicoes.push('cnpj = ?'); params.push(fCnpj); }
      if (fDe)   { condicoes.push("substr(data_hora_geracao,1,7) >= ?"); params.push(fDe); }
      if (fAte)  { condicoes.push("substr(data_hora_geracao,1,7) <= ?"); params.push(fAte); }
      const whereDocs = condicoes.length ? 'WHERE ' + condicoes.join(' AND ') : '';

      const totalDocs = db.prepare(`SELECT COUNT(*) as t FROM documentos ${whereDocs}`).get(...params).t;

      // Documentos por competência (até 12 meses — depois cabe paginação)
      const porComp = db.prepare(`
        SELECT substr(data_hora_geracao, 1, 7) as competencia, COUNT(*) as docs
          FROM documentos
         ${whereDocs ? whereDocs + ' AND' : 'WHERE'} data_hora_geracao IS NOT NULL
         GROUP BY competencia
         ORDER BY competencia DESC
         LIMIT 12
      `).all(...params);

      // Top 5 empresas por volume — se filtrou por empresa, fica só ela
      const topEmpresas = db.prepare(`
        SELECT cnpj, COUNT(*) as docs
          FROM documentos
         ${whereDocs}
         GROUP BY cnpj
         ORDER BY docs DESC
         LIMIT 5
      `).all(...params).map((row) => {
        const e = empresasRepo.findByCnpj.get(row.cnpj);
        return { ...row, razao: e?.razao_social || '(removida)' };
      });
      // Certificados que exigem atenção (vencem em ≤ 30 dias ou já venceram)
      const alertasCert = [];
      for (const e of empresas) {
        if (!e.cert_validade) continue;
        const dias = Math.ceil((new Date(e.cert_validade).getTime() - Date.now()) / 86400000);
        const alerta = classificarAlerta(dias);
        if (['vencido', 'critico', 'atencao'].includes(alerta.nivel)) {
          alertasCert.push({
            id: e.id, cnpj: e.cnpj, razao: e.razao_social,
            cert_validade: e.cert_validade,
            cert_emissor: e.cert_emissor,
            diasParaVencer: dias,
            nivel: alerta.nivel,
            cor: alerta.cor,
          });
        }
      }
      alertasCert.sort((a, b) => a.diasParaVencer - b.diasParaVencer);

      return json(res, 200, {
        totalEmpresas, totalAtivas, totalDocs,
        ultimoSync,
        porCompetencia: porComp,
        topEmpresas,
        alertasCert,
        filtros: { cnpj: fCnpj, de: fDe, ate: fAte },
      });
    }

    // GET /api/documento/pdf-status?chave=...&chaves=... — devolve status do cache pra UI
    // 'oficial' = PDF do ADN já cacheado em disco
    // 'desconhecido' = nunca foi pedido (vai precisar bater no ADN)
    if (req.method === 'GET' && path === '/api/documento/pdf-status') {
      const lista = (url.searchParams.get('chaves') || url.searchParams.get('chave') || '')
        .split(',').map((s) => s.trim()).filter(Boolean);
      if (!lista.length) return json(res, 200, {});
      const { DANFSE_DIR } = await import('../paths.js');
      const out = {};
      for (const chave of lista) {
        const doc = db.prepare('SELECT cnpj FROM documentos WHERE chave_acesso = ? LIMIT 1').get(chave);
        if (!doc) { out[chave] = 'desconhecido'; continue; }
        const p = join(DANFSE_DIR, doc.cnpj, `${chave}.pdf`);
        out[chave] = existsSync(p) ? 'oficial' : 'desconhecido';
      }
      return json(res, 200, out);
    }

    // GET /api/documento/pdf?chave=... — gera/busca o DANFSe via API ADN DANFSe
    if (req.method === 'GET' && path === '/api/documento/pdf') {
      const chave = url.searchParams.get('chave');
      if (!chave) return json(res, 400, { error: 'chave obrigatória' });
      const doc = db.prepare('SELECT * FROM documentos WHERE chave_acesso = ? LIMIT 1').get(chave);
      if (!doc) return json(res, 404, { error: 'documento não encontrado no banco' });
      const empresa = empresasRepo.findByCnpj.get(doc.cnpj);
      if (!empresa) return json(res, 404, { error: 'empresa do CNPJ não cadastrada' });
      try {
        const { pdf, cacheHit } = await obterDanfsePdf(empresa.id, chave);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="DANFSe-${chave}.pdf"`,
          'Content-Length': pdf.length,
          'X-Cache': cacheHit ? 'HIT' : 'MISS',
          'X-Source': 'adn-oficial',
        });
        res.end(pdf);
        console.log(`[server] DANFSe ADN ${chave.slice(0,20)}… (${pdf.length} bytes, cache=${cacheHit ? 'hit' : 'miss'})`);
      } catch (eAdn) {
        // ============================================
        // Fallback: gera DANFSe LOCAL a partir do XML que já temos
        // Quando o município não está aderido ao padrão nacional, o ADN devolve
        // 502/404 — aí caímos no nosso renderizador pdfkit.
        // ============================================
        console.warn(`[server] ADN falhou (${eAdn.message.slice(0, 80)}…), tentando gerar local`);
        try {
          const xml = readFileSync(doc.xml_path, 'utf8');
          const pdfLocal = await gerarDanfseLocalPdf(xml);
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `inline; filename="DANFSe-LOCAL-${chave}.pdf"`,
            'Content-Length': pdfLocal.length,
            'X-Source': 'pacservice-local',
            'X-Warning': 'gerado-localmente-municipio-nao-aderente',
          });
          res.end(pdfLocal);
          console.log(`[server] DANFSe LOCAL ${chave.slice(0,20)}… (${pdfLocal.length} bytes)`);
          return;
        } catch (eLocal) {
          console.error(`[server] Fallback local também falhou: ${eLocal.message}`);
          // se até o local falhou, mostra a página de erro original do ADN
        }
        const e = eAdn;
        console.error(`[server] DANFSe erro: ${e.message}`);
        const msgCurta = (e.message || '').slice(0, 300);
        const naoAderente = /502|município|aderente|gateway/i.test(e.message);
        const ibge = chave.slice(0, 7);
        const htmlErro = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="UTF-8"><title>DANFSe indisponível</title>
<style>
  body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:60px auto;padding:0 24px;color:#0f172a;line-height:1.6}
  h1{color:#ea580c;margin:0 0 8px;font-size:24px}
  .sub{color:#64748b;margin:0 0 24px;font-size:14px}
  .box{background:${naoAderente ? '#fff7ed' : '#fef2f2'};border-left:4px solid ${naoAderente ? '#f97316' : '#ef4444'};padding:16px 20px;border-radius:8px;margin:20px 0}
  code{background:#f1f5f9;color:#1e3a8a;padding:2px 8px;border-radius:4px;font-size:90%;font-family:Consolas,monospace}
  pre{background:#f8fafc;padding:12px;border-radius:6px;font-size:12px;overflow-x:auto;border:1px solid #e2e8f0}
  a.btn{display:inline-block;margin-top:20px;padding:10px 16px;background:#1e3a8a;color:white;text-decoration:none;border-radius:8px;font-weight:600}
  a.btn:hover{background:#0c1e54}
  .icon{font-size:48px;margin-bottom:8px}
</style></head>
<body>
  <div class="icon">${naoAderente ? '🗺️' : '⚠️'}</div>
  <h1>${naoAderente ? 'Município não aderente ao ADN' : 'Não foi possível gerar o DANFSe'}</h1>
  <p class="sub">A geração de PDF via API oficial não está disponível para esta nota.</p>
  <div class="box">
    ${naoAderente
      ? '<strong>Provável causa:</strong> o município emissor desta nota (código IBGE <code>' + ibge + '</code>) ainda <strong>não aderiu</strong> ao padrão nacional NFS-e. Nesse caso, o DANFSe precisa ser obtido pelo <strong>portal do município emissor</strong>, não pelo ADN.'
      : '<strong>Erro do ADN DANFSe:</strong> a API retornou um erro inesperado. Tente novamente em alguns minutos.'}
  </div>
  <p><strong>Chave de acesso:</strong></p>
  <p><code>${chave}</code></p>
  <p><strong>Resposta do servidor:</strong></p>
  <pre>${msgCurta.replace(/</g, '&lt;')}</pre>
  <a class="btn" href="javascript:history.back()">← Voltar</a>
</body></html>`;
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(htmlErro);
      }
      return;
    }

    // GET /api/documento/xml?chave=... — devolve o XML armazenado em disco
    // Suporta também ?nsu=N&cnpj=... como alternativa quando a chave estiver ausente
    if (req.method === 'GET' && path === '/api/documento/xml') {
      const chave = url.searchParams.get('chave');
      const nsuParam = url.searchParams.get('nsu');
      const cnpjParam = String(url.searchParams.get('cnpj') || '').replace(/\D/g, '');
      let doc = null;
      if (chave) {
        doc = db.prepare('SELECT * FROM documentos WHERE chave_acesso = ? LIMIT 1').get(chave);
      } else if (nsuParam && cnpjParam) {
        doc = db.prepare('SELECT * FROM documentos WHERE cnpj = ? AND nsu = ? LIMIT 1')
          .get(cnpjParam, parseInt(nsuParam, 10));
      }
      if (!doc) return json(res, 404, { error: 'documento não encontrado' });
      try {
        const xml = readFileSync(doc.xml_path, 'utf8');
        const nomeArquivo = (chave || `nsu-${doc.nsu}`) + '.xml';
        res.writeHead(200, {
          'Content-Type': 'application/xml; charset=utf-8',
          'Content-Disposition': `attachment; filename="${nomeArquivo}"`,
          'Content-Length': Buffer.byteLength(xml, 'utf8'),
        });
        res.end(xml);
      } catch (e) {
        return json(res, 404, { error: `XML não encontrado em disco: ${e.message}` });
      }
      return;
    }

    // GET /api/documentos?cnpj=&papel=prestador|tomador|todos&competencia=YYYY-MM&limit=200
    if (req.method === 'GET' && path === '/api/documentos') {
      const cnpjFiltro = String(url.searchParams.get('cnpj') || '').replace(/\D/g, '');
      const papel = url.searchParams.get('papel') || 'todos'; // prestador | tomador | cancelados
      const competencia = url.searchParams.get('competencia');
      const compIni = url.searchParams.get('compIni');
      const compFim = url.searchParams.get('compFim');
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '200', 10), 1000);

      const where = ['1=1'];
      const params = [];
      if (cnpjFiltro) { where.push('cnpj = ?'); params.push(cnpjFiltro); }
      if (compIni && compFim) {
        // Filtro por INTERVALO de competência (ex.: 2026-01 a 2026-06).
        where.push("(substr(data_hora_geracao, 1, 7) BETWEEN ? AND ? OR data_hora_geracao IS NULL)");
        params.push(compIni, compFim);
      } else if (competencia) {
        where.push("(substr(data_hora_geracao, 1, 7) = ? OR data_hora_geracao IS NULL)");
        params.push(competencia);
      }
      where.push("(tipo_documento IS NULL OR upper(tipo_documento) != 'EVENTO')");

      const docs = db.prepare(`
        SELECT * FROM documentos WHERE ${where.join(' AND ')}
         ORDER BY nsu DESC LIMIT ?
      `).all(...params, limit);

      const resultados = [];
      for (const d of docs) {
        try {
          const xml = readFileSync(d.xml_path, 'utf8');
          const meta = extractMetaPlus(xml);
          if (meta._tipoRaiz === 'evento') continue;
          const empresaCnpj = d.cnpj;
          const ehPrestador = meta.cnpjPrestador === empresaCnpj;
          const ehTomador = meta.cnpjTomador === empresaCnpj;
          const papelDoc = ehPrestador ? 'prestador' : ehTomador ? 'tomador' : 'outro';
          if (papel === 'prestador' && !ehPrestador) continue;
          if (papel === 'tomador' && !ehTomador) continue;
          resultados.push({
            nsu: d.nsu, cnpj: d.cnpj, papel: papelDoc,
            chave: meta.chaveAcesso, numero: meta.numeroNFSe,
            dataEmissao: meta.dhEmissao,
            prestadorCnpj: meta.cnpjPrestador, prestadorNome: meta.nomePrestador,
            tomadorCnpj: meta.cnpjTomador || meta.cpfTomador, tomadorNome: meta.nomeTomador,
            municipioIncidencia: meta.codMunIncidencia,
            codigoLC116: meta.codTribNac, cnae: meta.cnae,
            discriminacao: meta.discriminacao,
            valorServico: meta.valorServico, valorISS: meta.valorISS,
            aliquotaISS: meta.aliquotaISS, issRetido: meta.issRetido,
            irrf: meta.retencoes?.irrf, csrf: meta.retencoes?.csrf, inss: meta.retencoes?.inss,
            valorLiquido: meta.valorLiquido,
          });
        } catch { /* ignora docs com XML corrompido / arquivo ausente */ }
      }
      return json(res, 200, resultados);
    }

    // POST /api/conciliacao/auto-consultar/:empresaId
    // Busca via API Sefin Nacional as chaves que estão SÓ NO PORTAL (faltando no ADN)
    if (req.method === 'POST' && /^\/api\/conciliacao\/auto-consultar\/\d+$/.test(path)) {
      const id = parseInt(path.split('/').pop(), 10);
      try {
        const r = await autoConsultarChavesPendentes(id);
        return json(res, 200, r);
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    // GET /api/conciliacao/overview — visão multi-empresa
    // Devolve uma linha por empresa com totais e flag de saúde
    if (req.method === 'GET' && path === '/api/conciliacao/overview') {
      const empresas = empresasRepo.findAll.all();
      const linhas = [];
      let totalPendentes = 0;
      for (const e of empresas) {
        const adnTot = db.prepare(
          "SELECT COUNT(*) as t FROM documentos WHERE cnpj = ? AND chave_acesso IS NOT NULL " +
          "AND (tipo_documento IS NULL OR upper(tipo_documento) != 'EVENTO')"
        ).get(e.cnpj).t;
        const portalTot = db.prepare(
          "SELECT COUNT(*) as t FROM notas WHERE empresa_id = ?"
        ).get(e.id).t;
        const emComum = db.prepare(
          "SELECT COUNT(*) as t FROM notas n " +
          "INNER JOIN documentos d ON d.chave_acesso = n.chave_acesso " +
          "WHERE n.empresa_id = ? AND d.cnpj = ?"
        ).get(e.id, e.cnpj).t;
        const soPortal = portalTot - emComum; // pendentes do ADN
        const soADN = adnTot - emComum;       // histórico não verificado no portal

        if (soPortal > 0) totalPendentes += soPortal;
        let status;
        if (portalTot === 0) status = 'nao-verificado';
        else if (soPortal === 0) status = 'saudavel';
        else if (soPortal <= 3) status = 'atencao';
        else status = 'critico';

        linhas.push({
          id: e.id, cnpj: e.cnpj, razao: e.razao_social,
          adn: adnTot, portal: portalTot, emComum, soPortal, soADN,
          status,
        });
      }
      linhas.sort((a, b) => b.soPortal - a.soPortal); // pior primeiro
      return json(res, 200, { totalPendentes, empresas: linhas });
    }

    // GET /api/conciliacao?cnpj=&competencia=
    // Cruza documentos (ADN) com notas (portal scraper) por chave_acesso.
    if (req.method === 'GET' && path === '/api/conciliacao') {
      const cnpjFiltro = String(url.searchParams.get('cnpj') || '').replace(/\D/g, '');
      const comp = url.searchParams.get('competencia');
      if (!cnpjFiltro) return json(res, 400, { error: 'cnpj obrigatório' });
      const empresa = empresasRepo.findByCnpj.get(cnpjFiltro);
      if (!empresa) return json(res, 404, { error: 'empresa não cadastrada' });

      // Documentos do ADN (filtramos NFSE — eventos não entram na conciliação)
      const docsADN = db.prepare(`
        SELECT chave_acesso, data_hora_geracao, nsu
          FROM documentos
         WHERE cnpj = ? AND chave_acesso IS NOT NULL
           AND (tipo_documento IS NULL OR upper(tipo_documento) != 'EVENTO')
      `).all(cnpjFiltro);

      // Notas do portal scraper
      const notasPortal = db.prepare(`
        SELECT chave_acesso, competencia, ator, baixada_em
          FROM notas
         WHERE empresa_id = ?
      `).all(empresa.id);

      // Filtra por competência se informada
      const matchComp = (s) => !comp || (s || '').slice(0, 7) === comp;
      const adnFiltrados = docsADN.filter((d) => matchComp(d.data_hora_geracao));
      const portalFiltrados = notasPortal.filter((n) => !comp || n.competencia === comp);

      const setADN = new Set(adnFiltrados.map((d) => d.chave_acesso));
      const setPortal = new Set(portalFiltrados.map((n) => n.chave_acesso));

      const soADN = adnFiltrados.filter((d) => !setPortal.has(d.chave_acesso));
      const soPortal = portalFiltrados.filter((n) => !setADN.has(n.chave_acesso));
      const emComum = adnFiltrados.filter((d) => setPortal.has(d.chave_acesso));

      return json(res, 200, {
        empresa: { id: empresa.id, cnpj: empresa.cnpj, razao: empresa.razao_social },
        totais: {
          adn: adnFiltrados.length,
          portal: portalFiltrados.length,
          emComum: emComum.length,
          soADN: soADN.length,
          soPortal: soPortal.length,
        },
        soADN: soADN.slice(0, 200),
        soPortal: soPortal.slice(0, 200),
      });
    }

    // GET /api/empresa/:id/resumo?competencia=YYYY-MM
    if (req.method === 'GET' && /^\/api\/empresa\/\d+\/resumo$/.test(path)) {
      const id = parseInt(path.split('/')[3], 10);
      const empresa = empresasRepo.findById.get(id);
      if (!empresa) return json(res, 404, { error: 'empresa não encontrada' });
      const comp = url.searchParams.get('competencia');

      const docs = db.prepare(`
        SELECT * FROM documentos
         WHERE cnpj = ?
           AND (tipo_documento IS NULL OR upper(tipo_documento) != 'EVENTO')
      `).all(empresa.cnpj);

      // Acumuladores
      const resumo = {
        empresa: { id: empresa.id, cnpj: empresa.cnpj, razao: empresa.razao_social, ambiente: empresa.ambiente },
        competencia: comp,
        totais: {
          totalNotas: 0, notasPrestadas: 0, notasTomadas: 0,
          notasCanceladas: 0,
          faturamento: 0, valorPagoAFornecedores: 0,
          issProprio: 0, issRetido: 0,
          irrfRetido: 0, csrfRetido: 0, inssRetido: 0,
          valorLiquidoPrestador: 0,
        },
        porLC116: {},   // codigo -> { count, valor }
        porContraparte: { prestadores: {}, tomadores: {} }, // cnpj -> { nome, count, valor }
        porCompetencia: {}, // YYYY-MM -> { count, valor }
      };

      for (const d of docs) {
        let xml;
        try {
          xml = readFileSync(d.xml_path, 'utf8');
        } catch { continue; }
        const meta = extractMetaPlus(xml);
        if (meta._parseError || meta._tipoRaiz === 'evento') continue;

        const compDoc = (meta.dhEmissao || '').slice(0, 7);
        if (comp && compDoc !== comp) continue;

        const ehPrestador = meta.cnpjPrestador === empresa.cnpj;
        const ehTomador = (meta.cnpjTomador || meta.cpfTomador) === empresa.cnpj;
        const valor = meta.valorServico || 0;

        resumo.totais.totalNotas++;
        if (ehPrestador) {
          resumo.totais.notasPrestadas++;
          resumo.totais.faturamento += valor;
          resumo.totais.valorLiquidoPrestador += meta.valorLiquido || 0;
        }
        if (ehTomador) {
          resumo.totais.notasTomadas++;
          resumo.totais.valorPagoAFornecedores += valor;
        }

        // ISS
        if (meta.issRetido) resumo.totais.issRetido += meta.valorISS || 0;
        else if (ehPrestador) resumo.totais.issProprio += meta.valorISS || 0;

        // Retenções federais
        resumo.totais.irrfRetido += meta.retencoes?.irrf || 0;
        resumo.totais.csrfRetido += meta.retencoes?.csrf || 0;
        resumo.totais.inssRetido += meta.retencoes?.inss || 0;

        // Por LC 116
        const lc = meta.codTribNac || 'sem-código';
        resumo.porLC116[lc] = resumo.porLC116[lc] || { codigo: lc, count: 0, valor: 0, descricao: meta.discriminacao?.slice(0, 60) || '' };
        resumo.porLC116[lc].count++;
        resumo.porLC116[lc].valor += valor;

        // Por contraparte
        if (ehPrestador) {
          const k = meta.cnpjTomador || meta.cpfTomador || 'sem-cnpj';
          resumo.porContraparte.tomadores[k] = resumo.porContraparte.tomadores[k] || { cnpj: k, nome: meta.nomeTomador, count: 0, valor: 0 };
          resumo.porContraparte.tomadores[k].count++;
          resumo.porContraparte.tomadores[k].valor += valor;
        }
        if (ehTomador) {
          const k = meta.cnpjPrestador || 'sem-cnpj';
          resumo.porContraparte.prestadores[k] = resumo.porContraparte.prestadores[k] || { cnpj: k, nome: meta.nomePrestador, count: 0, valor: 0 };
          resumo.porContraparte.prestadores[k].count++;
          resumo.porContraparte.prestadores[k].valor += valor;
        }

        // Por competência (só se filtro estiver vazio — pra ver série histórica)
        if (!comp && compDoc) {
          resumo.porCompetencia[compDoc] = resumo.porCompetencia[compDoc] || { competencia: compDoc, count: 0, valor: 0 };
          resumo.porCompetencia[compDoc].count++;
          resumo.porCompetencia[compDoc].valor += valor;
        }
      }

      // Converte mapas em arrays ordenados
      resumo.porLC116 = Object.values(resumo.porLC116).sort((a, b) => b.valor - a.valor).slice(0, 10);
      resumo.porContraparte.prestadores = Object.values(resumo.porContraparte.prestadores).sort((a, b) => b.valor - a.valor).slice(0, 10);
      resumo.porContraparte.tomadores = Object.values(resumo.porContraparte.tomadores).sort((a, b) => b.valor - a.valor).slice(0, 10);
      resumo.porCompetencia = Object.values(resumo.porCompetencia).sort((a, b) => a.competencia.localeCompare(b.competencia));

      return json(res, 200, resumo);
    }

    // GET /api/cancelamentos?cnpj=&competencia=
    if (req.method === 'GET' && path === '/api/cancelamentos') {
      const cnpjFiltro = String(url.searchParams.get('cnpj') || '').replace(/\D/g, '');
      const competencia = url.searchParams.get('competencia');
      const where = ['1=1'];
      const params = [];
      if (cnpjFiltro) { where.push('cnpj = ?'); params.push(cnpjFiltro); }
      where.push("upper(tipo_documento) = 'EVENTO'");

      const docs = db.prepare(`
        SELECT * FROM documentos WHERE ${where.join(' AND ')}
         ORDER BY nsu DESC LIMIT 500
      `).all(...params);

      const resultados = [];
      for (const d of docs) {
        try {
          const xml = readFileSync(d.xml_path, 'utf8');
          const meta = extractMetaPlus(xml);
          const compMatch = !competencia || (meta.dhEmissao || '').slice(0, 7) === competencia
            || (d.data_hora_geracao || '').slice(0, 7) === competencia;
          if (!compMatch) continue;
          resultados.push({
            nsu: d.nsu, cnpj: d.cnpj,
            chaveAcesso: meta.chaveAcesso || d.chave_acesso,
            chaveSubstituta: meta.chaveSubstituta,
            tipoEvento: meta.tipoEvento || d.tipo_evento,
            motivo: meta.motivoEvento,
            dhEvento: meta.dhEmissao || d.data_hora_geracao,
          });
        } catch { /* skip */ }
      }
      return json(res, 200, resultados);
    }

    if (req.method === 'POST' && path.startsWith('/api/adn/distribuir/')) {
      const id = parseInt(path.split('/').pop(), 10);
      const empresa = empresasRepo.findById.get(id);
      if (!empresa) return json(res, 404, { error: 'empresa não encontrada' });
      if (execucoesAtivas.has(id)) {
        return json(res, 409, { error: 'já em execução no servidor' });
      }
      execucoesAtivas.add(id);
      // Dispara em background — não bloqueia a resposta HTTP.
      distribuirPorEmpresa(id)
        .then((r) => console.log(`[server] ADN/${id}: ${r.documentos} docs, motivo=${r.motivoParada}`))
        .catch((e) => console.error(`[server] ADN/${id} erro: ${e.message}`))
        .finally(() => execucoesAtivas.delete(id));
      return json(res, 202, { disparado: true, empresa_id: id, mensagem: 'rodando em background' });
    }

    if (req.method === 'POST' && path.startsWith('/api/portal/baixar/')) {
      const id = parseInt(path.split('/').pop(), 10);
      const body = await readBody(req);
      const { de, ate } = body;
      if (!de || !ate) return json(res, 400, { error: 'envie { de, ate } em YYYY-MM-DD' });
      if (execucoesAtivas.has(id)) return json(res, 409, { error: 'já em execução' });
      execucoesAtivas.add(id);
      baixarPorEmpresa(id, { de, ate })
        .then((r) => console.log(`[server] portal/${id}: ${r.totalBaixadas} notas`))
        .catch((e) => console.error(`[server] portal/${id} erro: ${e.message}`))
        .finally(() => execucoesAtivas.delete(id));
      return json(res, 202, { disparado: true, empresa_id: id });
    }

    // GET /api/exportar/dominio?cnpj=...&competencia=YYYY-MM&ator=todas&semCanceladas=0&comEventos=0
    if (req.method === 'GET' && path === '/api/exportar/dominio') {
      const cnpj = String(url.searchParams.get('cnpj') || '').replace(/\D/g, '');
      const competencia = url.searchParams.get('competencia');
      const ator = url.searchParams.get('ator') || 'todas';
      const semCanceladas = url.searchParams.get('semCanceladas') === '1';
      const comEventos = url.searchParams.get('comEventos') === '1';
      if (!cnpj || !competencia) return json(res, 400, { error: 'cnpj e competencia obrigatórios' });
      try {
        const { buffer, totais, nomeArquivo } = await gerarPacoteDominio({
          cnpj, competencia, ator,
          incluirCanceladas: !semCanceladas,
          incluirEventos: comEventos,
        });
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${nomeArquivo}"`,
          'Content-Length': buffer.length,
          'X-Total-Arquivos': totais.totalArquivos,
          'X-Total-Valor': totais.valorTotal.toFixed(2),
        });
        res.end(buffer);
        console.log(`[server] exportado ${nomeArquivo} (${buffer.length} bytes, ${totais.totalArquivos} arq.)`);
        return;
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    // GET /api/relatorio/faturamento?cnpj=...&competencia=YYYY-MM — PDF de faturamento
    if (req.method === 'GET' && path === '/api/relatorio/faturamento') {
      const cnpj = String(url.searchParams.get('cnpj') || '').replace(/\D/g, '');
      const competencia = url.searchParams.get('competencia');
      if (!cnpj || !competencia) return json(res, 400, { error: 'cnpj e competencia obrigatórios' });
      const empresa = empresasRepo.findByCnpj.get(cnpj);
      if (!empresa) return json(res, 404, { error: 'empresa não cadastrada' });
      try {
        const resumo = calcularResumoFaturamento({ db, empresa, competencia });
        const compAnt = competenciaAnterior(competencia);
        const faturamentoAnterior = compAnt
          ? calcularResumoFaturamento({ db, empresa, competencia: compAnt }).totais.faturamento
          : null;
        const pdf = await gerarRelatorioFaturamentoPdf({ empresa, competencia, resumo, faturamentoAnterior });
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="relatorio-faturamento_${cnpj}_${competencia}.pdf"`,
          'Content-Length': pdf.length,
        });
        res.end(pdf);
        console.log(`[server] relatório faturamento ${cnpj} ${competencia} (${pdf.length} bytes)`);
        return;
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    // POST /api/exportar/lote — body { cnpjs:[], competencia, incluirPdf, incluirEventos }
    // cnpjs vazio = TODAS as empresas. Gera ZIP-mestre (1 subpasta por empresa) + manifest/resumo gerais.
    if (req.method === 'POST' && path === '/api/exportar/lote') {
      const body = await readBody(req);
      const competencia = body.competencia;
      if (!competencia || !/^\d{4}-\d{2}$/.test(competencia)) return json(res, 400, { error: 'competencia YYYY-MM obrigatória' });
      const cnpjs = Array.isArray(body.cnpjs) ? body.cnpjs.map((c) => String(c).replace(/\D/g, '')).filter((c) => c.length === 14) : [];
      const incluirPdf = !!body.incluirPdf;
      const incluirEventos = !!body.incluirEventos;
      const empresas = cnpjs.length
        ? cnpjs.map((c) => empresasRepo.findByCnpj.get(c)).filter(Boolean)
        : empresasRepo.findAll.all();
      if (!empresas.length) return json(res, 400, { error: 'nenhuma empresa encontrada' });
      try {
        const { buffer, nomeArquivo, resumoGeral } = await gerarPacoteLote({
          db, empresas, competencia, incluirPdf, incluirEventos,
          onProgresso: (p) => console.log(`[server] lote ${p.i}/${p.total}: ${p.empresa}`),
        });
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${nomeArquivo}"`,
          'Content-Length': buffer.length,
          'X-Empresas': resumoGeral.empresas,
          'X-Total-Arquivos': resumoGeral.totalArquivos,
        });
        res.end(buffer);
        console.log(`[server] fechamento lote ${competencia}: ${resumoGeral.empresas} empresas, ${resumoGeral.totalArquivos} arq., ${buffer.length} bytes`);
        return;
      } catch (e) {
        console.error(`[server] erro lote: ${e.message}`);
        return json(res, 400, { error: e.message });
      }
    }

    // Cadastra empresa via JSON: { cnpj, razao, ambiente, senha, pfx_b64 }
    if (req.method === 'POST' && path === '/api/empresa') {
      const body = await readBody(req);
      const cnpjLimpo = String(body.cnpj || '').replace(/\D/g, '');
      if (cnpjLimpo.length !== 14) return json(res, 400, { error: 'CNPJ deve ter 14 dígitos' });
      const razao = String(body.razao || '').trim();
      if (razao.length < 2) return json(res, 400, { error: 'razão social obrigatória' });
      const ambiente = body.ambiente;
      if (!['producao', 'homologacao'].includes(ambiente)) {
        return json(res, 400, { error: 'ambiente deve ser "producao" ou "homologacao"' });
      }
      const senha = String(body.senha || '');
      if (senha.length === 0) return json(res, 400, { error: 'senha do .pfx obrigatória' });
      if (typeof body.pfx_b64 !== 'string' || body.pfx_b64.length < 100) {
        return json(res, 400, { error: 'pfx_b64 ausente ou muito pequeno' });
      }
      if (empresasRepo.findByCnpj.get(cnpjLimpo)) {
        return json(res, 409, { error: `CNPJ ${cnpjLimpo} já cadastrado` });
      }

      let pfxBuffer;
      try {
        pfxBuffer = Buffer.from(body.pfx_b64, 'base64');
      } catch {
        return json(res, 400, { error: 'pfx_b64 inválido (base64 corrompido)' });
      }
      if (pfxBuffer.length < 100) {
        return json(res, 400, { error: 'pfx parece vazio depois do decode' });
      }

      // VALIDA O CERTIFICADO ANTES DE SALVAR. Se a senha estiver errada (ou o .pfx não abrir),
      // não adianta cadastrar — o robô nunca autenticaria no ADN/SEFAZ e baixaria 0 documentos.
      // Avisa na hora, em vez de aceitar em silêncio e deixar a validade "sem info".
      let certInfo;
      try {
        certInfo = await inspecionarPfx(pfxBuffer, senha);
      } catch (e) {
        return json(res, 400, {
          error: 'Não consegui abrir o certificado com essa senha. Confira a SENHA do .pfx ' +
            '(e se o arquivo é o certificado A1 correto da empresa) e tente de novo.',
        });
      }
      // Confere que o certificado é REALMENTE do CNPJ informado (evita subir o .pfx de outra empresa).
      const cnpjCert = String(certInfo.cnpjCpf || '').replace(/\D/g, '');
      if (cnpjCert.length === 14 && cnpjCert !== cnpjLimpo) {
        return json(res, 400, {
          error: `Este certificado é do CNPJ ${cnpjCert}, mas você informou ${cnpjLimpo}. ` +
            'Confira se subiu o .pfx da empresa certa.',
        });
      }

      const { CERTS_DIR } = await import('../paths.js');
      mkdirSync(CERTS_DIR, { recursive: true });
      const destPath = join(CERTS_DIR, `${cnpjLimpo}.pfx.enc`);
      writeFileSync(destPath, encrypt(pfxBuffer), 'utf8');

      const senhaEnc = cofre.guardarSenhaPfx(senha);
      empresasRepo.insert.run(cnpjLimpo, razao, destPath, senhaEnc, ambiente);
      const nova = empresasRepo.findByCnpj.get(cnpjLimpo);
      cursorRepo.ensure.run(cnpjLimpo);

      // UF da empresa — necessária p/ clientes fora de GO.
      const ufBody = String(body.uf || '').trim().toUpperCase();
      if (/^[A-Z]{2}$/.test(ufBody)) empresasRepo.setUf.run(ufBody, nova.id);

      // Cert já validado acima — grava validade/emissor pro badge (cert bom nunca fica "sem info").
      try {
        empresasRepo.setCertInfo.run(certInfo.validoAte.toISOString(), certInfo.emissor, nova.id);
      } catch (e) {
        console.warn(`[server] não consegui gravar validade do cert: ${e.message}`);
      }

      // 🚀 AUTO-ONBOARDING: dispara em background o carregamento histórico
      // (ADN completo + Portal últimos 6 meses + Sefin auto-consulta).
      // O cliente recebe 201 imediato e o robô vai trabalhando.
      dispararOnboardingEmBackground(nova.id);

      return json(res, 201, {
        id: nova.id, cnpj: cnpjLimpo, razao, ambiente,
        onboarding: 'iniciado',
        mensagem: 'Empresa cadastrada. O robô está carregando o histórico em segundo plano.',
      });
    }

    // POST /api/empresa/:id/certificado — TROCA/RENOVA o .pfx (cert vencido ou renovado).
    // Re-cifra o novo .pfx no mesmo caminho, atualiza a senha no cofre e a validade.
    if (req.method === 'POST' && /^\/api\/empresa\/\d+\/certificado$/.test(path)) {
      const id = parseInt(path.split('/')[3], 10);
      const emp = empresasRepo.findById.get(id);
      if (!emp) return json(res, 404, { error: 'empresa não encontrada' });
      const body = await readBody(req);
      const senha = String(body.senha || '');
      if (!senha) return json(res, 400, { error: 'senha do .pfx obrigatória' });
      if (typeof body.pfx_b64 !== 'string' || body.pfx_b64.length < 100) return json(res, 400, { error: 'pfx_b64 ausente ou muito pequeno' });
      let pfxBuffer;
      try { pfxBuffer = Buffer.from(body.pfx_b64, 'base64'); } catch { return json(res, 400, { error: 'pfx_b64 inválido (base64 corrompido)' }); }
      if (pfxBuffer.length < 100) return json(res, 400, { error: 'pfx parece vazio depois do decode' });
      // Valida a senha abrindo o .pfx (falha aqui = senha errada ou pfx corrompido).
      let info;
      try { info = await inspecionarPfx(pfxBuffer, senha); }
      catch (e) { return json(res, 400, { error: 'Não consegui abrir o .pfx — confira a senha. (' + e.message + ')' }); }
      // Segurança: o novo certificado tem que ser do MESMO CNPJ da empresa.
      if (info.cnpjCpf && info.cnpjCpf.replace(/\D/g, '') !== emp.cnpj) {
        return json(res, 400, { error: 'Esse certificado é de outro CNPJ (' + info.cnpjCpf + '). Envie o certificado da empresa ' + emp.cnpj + '.' });
      }
      try {
        const { CERTS_DIR } = await import('../paths.js');
        mkdirSync(CERTS_DIR, { recursive: true });
        const destPath = emp.cert_path || join(CERTS_DIR, `${emp.cnpj}.pfx.enc`);
        writeFileSync(destPath, encrypt(pfxBuffer), 'utf8');
        empresasRepo.setCertPass.run(cofre.guardarSenhaPfx(senha), id);
        empresasRepo.setCertInfo.run(info.validoAte.toISOString(), info.emissor, id);
        console.log(`[server] certificado trocado ${emp.cnpj} — vence ${info.validoAte.toISOString().slice(0,10)}`);
        return json(res, 200, { ok: true, cert_validade: info.validoAte.toISOString(), emissor: info.emissor, diasParaVencer: info.diasParaVencer });
      } catch (e) { return json(res, 500, { error: e.message }); }
    }

    // POST /api/empresas/backfill-cert — extrai validade das empresas já cadastradas
    if (req.method === 'POST' && path === '/api/empresas/backfill-cert') {
      const todas = empresasRepo.findAll.all();
      const r = { atualizadas: 0, erros: [] };
      for (const e of todas) {
        if (e.cert_validade) continue;
        try {
          const pfx = cofre.abrirPfx(e.cert_path);
          const senha = cofre.abrirSenhaPfx(e.cert_pass_enc);
          const info = await inspecionarPfx(pfx, senha);
          empresasRepo.setCertInfo.run(info.validoAte.toISOString(), info.emissor, e.id);
          r.atualizadas++;
        } catch (err) {
          r.erros.push({ cnpj: e.cnpj, motivo: err.message.slice(0, 100) });
        }
      }
      return json(res, 200, r);
    }

    // Remove empresa (apaga registro + arquivo cifrado)
    if (req.method === 'DELETE' && path.startsWith('/api/empresa/')) {
      const id = parseInt(path.split('/').pop(), 10);
      const empresa = empresasRepo.findById.get(id);
      if (!empresa) return json(res, 404, { error: 'empresa não encontrada' });
      // Apaga registro do banco (cursor + documentos ficam — auditoria; reuse de cnpj não é comum)
      const r = db.prepare('DELETE FROM empresas WHERE id = ?').run(id);
      // Apaga arquivo cifrado, melhor esforço
      try { unlinkSync(empresa.cert_path); } catch { /* já podia ter sumido */ }
      return json(res, 200, { removida: r.changes === 1, cnpj: empresa.cnpj });
    }

    if (req.method === 'POST' && path.startsWith('/api/cursor/reset/')) {
      const id = parseInt(path.split('/').pop(), 10);
      const empresa = empresasRepo.findById.get(id);
      if (!empresa) return json(res, 404, { error: 'empresa não encontrada' });
      const body = await readBody(req);
      const nsu = Math.max(0, parseInt(body.nsu, 10) || 0);
      cursorRepo.ensure.run(empresa.cnpj);
      cursorRepo.reset.run(nsu, empresa.cnpj);
      return json(res, 200, { ok: true, cnpj: empresa.cnpj, novo_nsu: nsu });
    }

    return json(res, 404, { error: 'rota não encontrada' });
  } catch (e) {
    console.error('[server]', e);
    return json(res, 500, { error: e.message });
  }
}

// Anti-crash GLOBAL: nenhum erro async sem catch pode derrubar o exe.
// Bug em scraper, falha de import dinâmico, qualquer coisa — só loga e segue.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason?.message || reason);
  if (reason?.stack) console.error(reason.stack);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err?.message || err);
  if (err?.stack) console.error(err.stack);
});

const server = http.createServer(handler);
server.listen(PORT, HOST, () => {
  console.log(`🚀 Buscador NFS-e dashboard em http://${HOST}:${PORT}`);
  console.log(`   Ctrl-C para parar.`);

  // Quando rodando dentro do .exe (pkg), abre o navegador automaticamente.
  // Em modo dev puro (NFSE_DEV=1 sem pkg), não abre — você já tem seu navegador.
  // Override: PACSERVICE_NO_BROWSER=1 desliga.
  const ehPkg = process.env.PACSERVICE_PKG === '1';
  const ehDevSemPkg = process.env.NFSE_DEV === '1' && !ehPkg;
  if (!ehDevSemPkg && process.env.PACSERVICE_NO_BROWSER !== '1') {
    setTimeout(() => abrirNavegador(`http://${HOST}:${PORT}`), 700);
  }

  // AUTO-BUSCAR ao iniciar: atualiza as NFS-e em background, com trava de tempo.
  // Desliga com PACSERVICE_NO_AUTOSYNC=1.
  if (process.env.PACSERVICE_NO_AUTOSYNC !== '1') {
    setTimeout(() => {
      autoSyncAoIniciar().catch((e) => console.warn(`[auto-sync] não iniciou: ${e.message}`));
    }, 3500);
  }
});

/**
 * Abre URL no navegador padrão do SO. Cross-platform.
 */
function abrirNavegador(url) {
  const plat = process.platform;
  try {
    if (plat === 'win32') {
      // start "" tabname → o "" é o título da janela cmd (necessário pra evitar bug)
      spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (plat === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    console.log(`   🌐 Navegador aberto em ${url}`);
  } catch (e) {
    console.warn(`   ⚠ Não consegui abrir o navegador automaticamente: ${e.message}`);
    console.warn(`   Abra manualmente: ${url}`);
  }
}
