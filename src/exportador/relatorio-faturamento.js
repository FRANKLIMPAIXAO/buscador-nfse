import { readFileSync } from 'node:fs';
import { extractMetaPlus } from '../nfse/parser.js';

// pdfkit: import estático (pkg não suporta dynamic import) — vira require() no bundle CJS.
import PDFDocumentRaw from 'pdfkit';
const PDFDocument = PDFDocumentRaw.default || PDFDocumentRaw;

/**
 * Relatório de faturamento (PDF) de uma empresa numa competência.
 *
 * A agregação é PRÓPRIA (não usa o endpoint /api/empresa/:id/resumo) de propósito,
 * pra não acoplar/quebrar o que já roda no Dashboard. Mesma lógica de papel/valores
 * do extractMetaPlus.
 */

const AZUL = '#1e3a8a', LARANJA = '#f97316', CINZA = '#64748b', ESCURO = '#1e293b';
const BORDA = '#e2e8f0', BG = '#f8fafc', VERDE = '#059669', VERDEBG = '#ecfdf5', VERMELHO = '#dc2626';

/** 'YYYY-MM' → competência do mês anterior (ou null se inválida). */
export function competenciaAnterior(comp) {
  if (!/^\d{4}-\d{2}$/.test(comp || '')) return null;
  let [y, m] = comp.split('-').map(Number);
  m -= 1; if (m === 0) { m = 12; y -= 1; }
  return `${y}-${String(m).padStart(2, '0')}`;
}

/**
 * Agrega o faturamento de uma empresa lendo os XMLs do banco.
 * @param {object} a
 * @param {import('better-sqlite3').Database} a.db
 * @param {{cnpj:string, razao_social:string}} a.empresa
 * @param {string|null} a.competencia  'YYYY-MM' (null = todas)
 */
export function calcularResumoFaturamento({ db, empresa, competencia }) {
  const docs = db.prepare(
    `SELECT xml_path, data_hora_geracao FROM documentos
      WHERE cnpj = ? AND (tipo_documento IS NULL OR upper(tipo_documento) != 'EVENTO')`,
  ).all(empresa.cnpj);

  const t = {
    notasPrestadas: 0, notasTomadas: 0,
    faturamento: 0, valorLiquido: 0,
    issProprio: 0, issRetido: 0,
    irrf: 0, pis: 0, cofins: 0, csll: 0, csrf: 0, inss: 0,
    tomadosValor: 0, tomadosCount: 0, tomadosIrrf: 0, tomadosIssRetido: 0, tomadosCsrf: 0, tomadosInss: 0,
  };
  const porLC116 = {}, tomadores = {}, fornecedores = {};

  for (const d of docs) {
    let xml;
    try { xml = readFileSync(d.xml_path, 'utf8'); } catch { continue; }
    const m = extractMetaPlus(xml);
    if (m._parseError || m._tipoRaiz === 'evento') continue;

    const comp = (m.dhEmissao || '').slice(0, 7) || (d.data_hora_geracao || '').slice(0, 7);
    if (competencia && comp !== competencia) continue;

    const ehPrest = m.cnpjPrestador === empresa.cnpj;
    const ehToma = (m.cnpjTomador || m.cpfTomador) === empresa.cnpj;
    const v = m.valorServico || 0;

    if (ehPrest) {
      t.notasPrestadas++;
      t.faturamento += v;
      t.valorLiquido += m.valorLiquido || 0;
      if (m.issRetido) t.issRetido += m.valorISS || 0; else t.issProprio += m.valorISS || 0;
      t.irrf += m.retencoes?.irrf || 0;
      t.pis += m.retencoes?.pis || 0;
      t.cofins += m.retencoes?.cofins || 0;
      t.csll += m.retencoes?.csll || 0;
      t.csrf += m.retencoes?.csrf || 0;
      t.inss += m.retencoes?.inss || 0;

      const lc = m.codTribNac || 'sem código';
      porLC116[lc] = porLC116[lc] || { codigo: lc, count: 0, valor: 0, descricao: (m.discriminacao || '').slice(0, 46) };
      porLC116[lc].count++; porLC116[lc].valor += v;

      const k = m.cnpjTomador || m.cpfTomador || 'sem-cnpj';
      tomadores[k] = tomadores[k] || { cnpj: k, nome: m.nomeTomador || '—', count: 0, valor: 0 };
      tomadores[k].count++; tomadores[k].valor += v;
    }
    if (ehToma) {
      t.notasTomadas++; t.tomadosValor += v; t.tomadosCount++;
      t.tomadosIrrf += m.retencoes?.irrf || 0;
      t.tomadosCsrf += m.retencoes?.csrf || 0;
      t.tomadosInss += m.retencoes?.inss || 0;
      if (m.issRetido) t.tomadosIssRetido += m.valorISS || 0;

      const fk = m.cnpjPrestador || 'sem-cnpj';
      fornecedores[fk] = fornecedores[fk] || { cnpj: fk, nome: m.nomePrestador || '—', count: 0, valor: 0 };
      fornecedores[fk].count++; fornecedores[fk].valor += v;
    }
  }

  return {
    totais: t,
    porLC116: Object.values(porLC116).sort((a, b) => b.valor - a.valor).slice(0, 6),
    tomadores: Object.values(tomadores).sort((a, b) => b.valor - a.valor).slice(0, 6),
    fornecedores: Object.values(fornecedores).sort((a, b) => b.valor - a.valor).slice(0, 8),
  };
}

/**
 * Gera o PDF do relatório.
 * @returns {Promise<Buffer>}
 */
export async function gerarRelatorioFaturamentoPdf({ empresa, competencia, resumo, faturamentoAnterior = null }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', margin: 36,
      info: { Title: `Relatório de faturamento ${empresa.razao_social || ''} ${competencia || ''}`, Author: 'Buscador NFS-e' },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      desenhar(doc, empresa, competencia, resumo, faturamentoAnterior);
    } catch (e) { reject(e); return; }
    doc.end();
  });
}

function desenhar(doc, empresa, competencia, resumo, fatAnt) {
  const t = resumo.totais;
  const M = 36;
  const W = doc.page.width - M * 2;
  let y = M;

  // ---- Cabeçalho ----
  doc.save();
  doc.rect(M, y, W, 60).fill(AZUL);
  doc.rect(M + 14, y + 14, 32, 32).fill(LARANJA);
  doc.fillColor('white').font('Helvetica-Bold').fontSize(15).text('PD', M + 14, y + 22, { width: 32, align: 'center' });
  doc.fillColor('white').font('Helvetica-Bold').fontSize(16).text('Relatório de faturamento', M + 56, y + 13);
  doc.font('Helvetica').fontSize(9).fillColor('#bfdbfe').text('SAÍDAS · Notas de serviço prestadas (emitidas)', M + 56, y + 34);
  doc.font('Helvetica-Bold').fontSize(11).fillColor('white').text(cut(empresa.razao_social, 36), M, y + 12, { width: W - 12, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor('#bfdbfe').text('CNPJ ' + fmtCnpj(empresa.cnpj), M, y + 28, { width: W - 12, align: 'right' });
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#fdba74').text('Competência ' + fmtComp(competencia), M, y + 42, { width: W - 12, align: 'right' });
  doc.restore();
  y += 60 + 16;

  // ---- KPIs ----
  const gap = 10;
  const w1 = 205, w3 = 205, w2 = W - w1 - w3 - gap * 2;
  kpi(doc, M, y, w1, 'FATURAMENTO BRUTO', fmtMoeda(t.faturamento), AZUL, AZUL, BG);
  kpi(doc, M + w1 + gap, y, w2, 'NOTAS', String(t.notasPrestadas), null, ESCURO, BG);
  kpi(doc, M + w1 + gap + w2 + gap, y, w3, 'VALOR LÍQUIDO', fmtMoeda(t.valorLiquido), VERDE, VERDE, VERDEBG);
  y += 54 + 12;

  // ---- Comparativo + média ----
  const media = t.notasPrestadas ? t.faturamento / t.notasPrestadas : 0;
  if (fatAnt != null && fatAnt > 0) {
    const pct = ((t.faturamento - fatAnt) / fatAnt) * 100;
    const txt = `${pct >= 0 ? '+' : ''}${pct.toFixed(1).replace('.', ',')}% vs mês anterior (${fmtMoeda(fatAnt)})`;
    const cor = pct >= 0 ? VERDE : VERMELHO;
    const corBg = pct >= 0 ? VERDEBG : '#fef2f2';
    const wPill = doc.font('Helvetica').fontSize(10).widthOfString(txt) + 18;
    doc.roundedRect(M, y, wPill, 18, 9).fill(corBg);
    doc.fillColor(cor).font('Helvetica').fontSize(10).text(txt, M + 9, y + 5);
    doc.fillColor(CINZA).fontSize(9).text('média por nota: ' + fmtMoeda(media), M + wPill + 12, y + 6);
  } else {
    doc.fillColor(CINZA).font('Helvetica').fontSize(9).text('média por nota: ' + fmtMoeda(media), M, y + 6);
  }
  y += 30;

  // ---- Tributos e retenções ----
  rotulo(doc, M, y, 'TRIBUTOS E RETENÇÕES'); y += 14;
  const rc = (W - gap * 3) / 4;
  cell(doc, M, y, rc, 'ISS ' + (t.issRetido > 0 && t.issProprio === 0 ? '(retido)' : '(próprio)'), fmtMoeda(t.issProprio + t.issRetido));
  cell(doc, M + (rc + gap), y, rc, 'IRRF', fmtMoeda(t.irrf));
  cell(doc, M + (rc + gap) * 2, y, rc, 'CSRF (PIS+COF+CSLL)', fmtMoeda(t.csrf));
  cell(doc, M + (rc + gap) * 3, y, rc, 'INSS', fmtMoeda(t.inss));
  y += 40 + 16;

  // ---- Duas colunas: tomadores | LC116 ----
  const colGap = 18;
  const colW = (W - colGap) / 2;
  const xr = M + colW + colGap;

  rotulo(doc, M, y, 'MAIORES TOMADORES');
  rotulo(doc, xr, y, 'POR SERVIÇO (LC 116)');

  let yl = y + 16;
  if (resumo.tomadores.length === 0) {
    doc.fillColor(CINZA).font('Helvetica').fontSize(10).text('Sem notas prestadas nesta competência.', M, yl); yl += 16;
  }
  const wVal = 80, wCount = 18, wNome = colW - wVal - wCount - 6;
  for (const tm of resumo.tomadores) {
    doc.fillColor(ESCURO).font('Helvetica').fontSize(10);
    doc.text(truncW(doc, tm.nome, 'Helvetica', 10, wNome), M, yl, { lineBreak: false });
    doc.fillColor(CINZA).font('Helvetica').fontSize(9).text(String(tm.count), M + wNome, yl + 1, { width: wCount, align: 'center' });
    doc.fillColor(ESCURO).font('Helvetica-Bold').fontSize(10).text(fmtMoeda(tm.valor), M + wNome + wCount + 6, yl, { width: wVal, align: 'right' });
    yl += 17;
    doc.moveTo(M, yl - 4).lineTo(M + colW, yl - 4).lineWidth(0.5).strokeColor(BORDA).stroke();
  }

  let yr = y + 18;
  const totalFat = t.faturamento || 1;
  const cores = [AZUL, '#3b82f6', LARANJA, '#94a3b8', '#a855f7', '#10b981'];
  resumo.porLC116.forEach((s, i) => {
    const pct = (s.valor / totalFat) * 100;
    const rotuloLC = (s.codigo || '') + (s.descricao ? ' — ' + s.descricao : '');
    doc.fillColor(ESCURO).font('Helvetica').fontSize(10);
    doc.text(truncW(doc, rotuloLC, 'Helvetica', 10, colW - 42), xr, yr, { lineBreak: false });
    doc.fillColor(ESCURO).font('Helvetica-Bold').fontSize(10).text(pct.toFixed(0) + '%', xr + colW - 36, yr, { width: 36, align: 'right' });
    yr += 14;
    doc.roundedRect(xr, yr, colW, 6, 3).fill('#eef2f7');
    doc.roundedRect(xr, yr, Math.max(2, colW * Math.min(pct, 100) / 100), 6, 3).fill(cores[i % cores.length]);
    yr += 14;
  });

  y = Math.max(yl, yr) + 12;

  // ---- Aviso: entradas na página seguinte ----
  doc.roundedRect(M, y, W, 24, 4).fill('#fff7ed');
  doc.fillColor('#9a3412').font('Helvetica').fontSize(9)
    .text(`As ENTRADAS (notas tomadas) estão detalhadas na página seguinte — ${t.tomadosCount} nota(s), ${fmtMoeda(t.tomadosValor)}.`, M + 10, y + 8);
  y += 24;

  // ---- Rodapé (página 1 = SAÍDAS) ----
  const yF = doc.page.height - M;
  doc.fillColor(CINZA).font('Helvetica').fontSize(8).text(
    `Saídas (notas prestadas) · competência ${fmtComp(competencia)} · valores extraídos dos XMLs (uso para conferência/apuração)`,
    M, yF - 14, { width: W, align: 'center' },
  );

  // ===== PÁGINA 2: ENTRADAS (notas tomadas) =====
  desenharEntradas(doc, empresa, competencia, resumo);
}

/** Página 2 do relatório: ENTRADAS (notas tomadas / serviços recebidos). */
function desenharEntradas(doc, empresa, competencia, resumo) {
  const t = resumo.totais;
  const M = 36;
  const W = doc.page.width - M * 2;
  const TERRA = '#9a3412', TERRABG = '#fff7ed';
  doc.addPage();
  let y = M;

  // ---- Cabeçalho ----
  doc.save();
  doc.rect(M, y, W, 60).fill(TERRA);
  doc.rect(M + 14, y + 14, 32, 32).fill('#fdba74');
  doc.fillColor(TERRA).font('Helvetica-Bold').fontSize(15).text('PD', M + 14, y + 22, { width: 32, align: 'center' });
  doc.fillColor('white').font('Helvetica-Bold').fontSize(16).text('Entradas — Notas Tomadas', M + 56, y + 13);
  doc.font('Helvetica').fontSize(9).fillColor('#fed7aa').text('Serviços recebidos de terceiros (esta empresa é o tomador)', M + 56, y + 34);
  doc.font('Helvetica-Bold').fontSize(11).fillColor('white').text(cut(empresa.razao_social, 36), M, y + 12, { width: W - 12, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor('#fed7aa').text('CNPJ ' + fmtCnpj(empresa.cnpj), M, y + 28, { width: W - 12, align: 'right' });
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#fde68a').text('Competência ' + fmtComp(competencia), M, y + 42, { width: W - 12, align: 'right' });
  doc.restore();
  y += 60 + 16;

  if (!t.tomadosCount) {
    doc.fillColor(CINZA).font('Helvetica').fontSize(11).text('Sem notas tomadas nesta competência.', M, y + 6);
    rodapeEntradas(doc, competencia);
    return;
  }

  // ---- KPIs ----
  const gap = 10;
  const totalRetido = (t.tomadosIrrf || 0) + (t.tomadosIssRetido || 0) + (t.tomadosCsrf || 0) + (t.tomadosInss || 0);
  const w1 = 205, w3 = 205, w2 = W - w1 - w3 - gap * 2;
  kpi(doc, M, y, w1, 'TOTAL TOMADO', fmtMoeda(t.tomadosValor), TERRA, TERRA, TERRABG);
  kpi(doc, M + w1 + gap, y, w2, 'NOTAS', String(t.notasTomadas), null, ESCURO, BG);
  kpi(doc, M + w1 + gap + w2 + gap, y, w3, 'RETIDO A RECOLHER', fmtMoeda(totalRetido), LARANJA, LARANJA, TERRABG);
  y += 54 + 16;

  // ---- Retenções como tomador ----
  rotulo(doc, M, y, 'RETENÇÕES QUE VOCÊ RECOLHE (como tomador)'); y += 14;
  const rc = (W - gap * 3) / 4;
  cell(doc, M, y, rc, 'IRRF', fmtMoeda(t.tomadosIrrf));
  cell(doc, M + (rc + gap), y, rc, 'ISS retido', fmtMoeda(t.tomadosIssRetido));
  cell(doc, M + (rc + gap) * 2, y, rc, 'CSRF (PIS+COF+CSLL)', fmtMoeda(t.tomadosCsrf));
  cell(doc, M + (rc + gap) * 3, y, rc, 'INSS', fmtMoeda(t.tomadosInss));
  y += 40 + 18;

  // ---- Maiores fornecedores ----
  rotulo(doc, M, y, 'MAIORES FORNECEDORES (prestadores)'); y += 16;
  const wVal = 90, wCount = 28, wNome = W - wVal - wCount - 8;
  doc.fillColor(CINZA).font('Helvetica-Bold').fontSize(8)
    .text('PRESTADOR', M, y, { width: wNome, lineBreak: false })
    .text('NOTAS', M + wNome, y, { width: wCount, align: 'center' })
    .text('VALOR', M + wNome + wCount + 8, y, { width: wVal, align: 'right' });
  y += 13;
  doc.moveTo(M, y - 2).lineTo(M + W, y - 2).lineWidth(0.5).strokeColor(BORDA).stroke();
  for (const f of (resumo.fornecedores || [])) {
    doc.fillColor(ESCURO).font('Helvetica').fontSize(10).text(truncW(doc, f.nome, 'Helvetica', 10, wNome), M, y + 4, { lineBreak: false });
    doc.fillColor(CINZA).font('Helvetica').fontSize(9).text(String(f.count), M + wNome, y + 5, { width: wCount, align: 'center' });
    doc.fillColor(ESCURO).font('Helvetica-Bold').fontSize(10).text(fmtMoeda(f.valor), M + wNome + wCount + 8, y + 4, { width: wVal, align: 'right' });
    y += 19;
    doc.moveTo(M, y - 3).lineTo(M + W, y - 3).lineWidth(0.5).strokeColor(BORDA).stroke();
  }

  rodapeEntradas(doc, competencia);
}

function rodapeEntradas(doc, competencia) {
  const M = 36;
  const W = doc.page.width - M * 2;
  const yF = doc.page.height - M;
  doc.fillColor(CINZA).font('Helvetica').fontSize(8).text(
    `Entradas (notas tomadas) · competência ${fmtComp(competencia)} · valores extraídos dos XMLs (uso para conferência/apuração)`,
    M, yF - 14, { width: W, align: 'center' },
  );
}

// ---- componentes ----
function kpi(doc, x, y, w, label, valor, accent, valorCor, bg) {
  const h = 54;
  doc.roundedRect(x, y, w, h, 6).fill(bg || BG);
  doc.roundedRect(x, y, w, h, 6).lineWidth(0.5).strokeColor(BORDA).stroke();
  if (accent) doc.rect(x, y, 4, h).fill(accent);
  doc.fillColor(CINZA).font('Helvetica').fontSize(8).text(label, x + 12, y + 10, { width: w - 18 });
  doc.fillColor(valorCor || ESCURO).font('Helvetica-Bold').fontSize(19).text(valor, x + 12, y + 24, { width: w - 18, ellipsis: true, lineBreak: false });
}
function cell(doc, x, y, w, label, valor) {
  const h = 40;
  doc.roundedRect(x, y, w, h, 5).lineWidth(0.5).strokeColor(BORDA).stroke();
  doc.fillColor('#94a3b8').font('Helvetica').fontSize(8).text(label, x + 8, y + 8, { width: w - 14 });
  doc.fillColor(ESCURO).font('Helvetica-Bold').fontSize(12).text(valor, x + 8, y + 21, { width: w - 14, ellipsis: true, lineBreak: false });
}
function rotulo(doc, x, y, txt) {
  doc.fillColor(CINZA).font('Helvetica-Bold').fontSize(8).text(txt, x, y, { characterSpacing: 0.5 });
}

// ---- helpers ----
function cut(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
// Trunca medindo a LARGURA real renderizada (garante 1 linha dentro de w px).
function truncW(doc, s, fonte, size, w) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  doc.font(fonte).fontSize(size);
  if (doc.widthOfString(s) <= w) return s;
  while (s.length > 1 && doc.widthOfString(s + '…') > w) s = s.slice(0, -1);
  return s.trim() + '…';
}
function fmtMoeda(v) { return (v == null || !Number.isFinite(v)) ? 'R$ 0,00' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
function fmtCnpj(s) { const d = String(s || '').replace(/\D/g, ''); return d.length !== 14 ? (s || '—') : `${d.slice(0,2)}.${d.slice(2,5)}.${d.slice(5,8)}/${d.slice(8,12)}-${d.slice(12)}`; }
function fmtComp(c) { if (!/^\d{4}-\d{2}$/.test(c || '')) return c || 'todas'; const [y, m] = c.split('-'); return `${m}/${y}`; }
