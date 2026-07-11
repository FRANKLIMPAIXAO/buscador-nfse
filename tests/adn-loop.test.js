import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { loopDistribuicao, STATUS } from '../src/adn/distribuicao.js';

const CNPJ = '12345678000199';

/** Helper: empacota XML como ArquivoXml (gzip+b64), igual à API faria. */
function encArquivo(xml) {
  return gzipSync(Buffer.from(xml, 'utf8')).toString('base64');
}

/** Helper: monta um cliente mock a partir de uma fila de respostas. */
function mockCliente(filaRespostas) {
  const chamadas = [];
  let i = 0;
  return {
    chamadas,
    getDFe: async (nsu, cnpj, opts) => {
      chamadas.push({ nsu, cnpj, opts });
      if (i >= filaRespostas.length) {
        throw new Error(`mockCliente: fila esgotada na chamada ${i + 1} (NSU=${nsu})`);
      }
      const r = filaRespostas[i++];
      return r;
    },
  };
}

/** Helper: cria estado de cursor in-memory + persistência in-memory. */
function harness(cursorInicial = 0) {
  let cursor = cursorInicial;
  const documentosPersistidos = [];
  return {
    lerCursor: () => cursor,
    atualizarCursor: (v) => { cursor = v; },
    persistir: (item, xml) => { documentosPersistidos.push({ item, xml }); },
    getCursor: () => cursor,
    docs: documentosPersistidos,
  };
}

// ============================================
// STATUS 1: DOCUMENTOS_LOCALIZADOS — lote contíguo
// ============================================
test('loop: 1 lote com 3 NSUs contíguos → cursor avança para o maior; depois NENHUM_DOC para', async () => {
  const xml1 = '<NFSe nsu="1"/>'; const xml2 = '<NFSe nsu="2"/>'; const xml3 = '<NFSe nsu="3"/>';
  const cliente = mockCliente([
    {
      status: 200,
      json: {
        StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS,
        LoteDFe: [
          { NSU: 1, ChaveAcesso: 'A', TipoDocumento: 'NFSE', ArquivoXml: encArquivo(xml1) },
          { NSU: 2, ChaveAcesso: 'B', TipoDocumento: 'NFSE', ArquivoXml: encArquivo(xml2) },
          { NSU: 3, ChaveAcesso: 'C', TipoDocumento: 'NFSE', ArquivoXml: encArquivo(xml3) },
        ],
        Alertas: [], Erros: [],
      },
    },
    {
      status: 200,
      json: { StatusProcessamento: STATUS.NENHUM_DOCUMENTO_LOCALIZADO, LoteDFe: [], Alertas: [], Erros: [] },
    },
  ]);
  const h = harness(0);
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });

  assert.equal(r.lotes, 1);
  assert.equal(r.documentos, 3);
  assert.equal(r.cursorFinal, 3);
  assert.equal(r.motivoParada, 'fim_fila');
  assert.equal(h.docs.length, 3);
  assert.equal(h.docs[0].xml, xml1);
  assert.equal(h.docs[2].xml, xml3);
  // A primeira chamada pediu NSU=1; segunda pediu NSU=4 (cursor 3 + 1)
  assert.equal(cliente.chamadas[0].nsu, 1);
  assert.equal(cliente.chamadas[1].nsu, 4);
});

// ============================================
// STATUS 1: DOCUMENTOS_LOCALIZADOS — lote NÃO-contíguo
// ============================================
test('loop: lote não-contíguo (NSU 5, 7, 12) avança cursor para 12, não 8', async () => {
  const cliente = mockCliente([
    {
      status: 200,
      json: {
        StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS,
        LoteDFe: [
          { NSU: 5, ChaveAcesso: 'X', TipoDocumento: 'NFSE', ArquivoXml: encArquivo('<a/>') },
          { NSU: 7, ChaveAcesso: 'Y', TipoDocumento: 'NFSE', ArquivoXml: encArquivo('<b/>') },
          { NSU: 12, ChaveAcesso: 'Z', TipoDocumento: 'EVENTO', ArquivoXml: encArquivo('<c/>') },
        ],
      },
    },
    { status: 200, json: { StatusProcessamento: STATUS.NENHUM_DOCUMENTO_LOCALIZADO, LoteDFe: [] } },
  ]);
  const h = harness(4); // cursor começa em 4 → pede NSU 5
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });
  assert.equal(r.documentos, 3);
  assert.equal(r.cursorFinal, 12); // NÃO é 4+3=7
  assert.equal(cliente.chamadas[1].nsu, 13); // próxima chamada parte de 13
});

// ============================================
// STATUS 2: NENHUM_DOCUMENTO_LOCALIZADO no primeiro lote — cursor não move
// ============================================
test('loop: NENHUM_DOCUMENTO_LOCALIZADO no início → para sem mover cursor', async () => {
  const cliente = mockCliente([
    { status: 200, json: { StatusProcessamento: STATUS.NENHUM_DOCUMENTO_LOCALIZADO, LoteDFe: [] } },
  ]);
  const h = harness(42);
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });
  assert.equal(r.lotes, 0);
  assert.equal(r.documentos, 0);
  assert.equal(r.cursorFinal, 42);
  assert.equal(r.motivoParada, 'fim_fila');
  assert.equal(h.docs.length, 0);
});

// ============================================
// STATUS 3: REJEICAO — não avança cursor, expõe erros
// ============================================
test('loop: REJEICAO no início → não move cursor, expõe Erros', async () => {
  const cliente = mockCliente([
    {
      status: 200,
      json: {
        StatusProcessamento: STATUS.REJEICAO,
        LoteDFe: [],
        Erros: ['CNPJ não autorizado', 'Outro erro'],
        Alertas: ['atenção'],
      },
    },
  ]);
  const h = harness(10);
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });
  assert.equal(r.cursorFinal, 10);
  assert.equal(r.motivoParada, 'rejeicao');
  assert.deepEqual(r.erros, ['CNPJ não autorizado', 'Outro erro']);
  assert.ok(r.alertas.includes('atenção'));
});

// ============================================
// CINTO 1: lote vazio com status estranho
// ============================================
test('loop: lote vazio com status diferente de NENHUM_DOC → tenta N vezes e para', async () => {
  const cliente = mockCliente([
    { status: 200, json: { StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS, LoteDFe: [] } },
    { status: 200, json: { StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS, LoteDFe: [] } },
    { status: 200, json: { StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS, LoteDFe: [] } },
  ]);
  const h = harness(0);
  const r = await loopDistribuicao({
    cliente, cnpj: CNPJ, ...h,
    opts: { intervaloMs: 0, maxTentativasLoteVazio: 3 },
  });
  assert.equal(r.cursorFinal, 0);
  assert.equal(r.motivoParada, 'lote_vazio_persistente');
  assert.equal(cliente.chamadas.length, 3);
});

// ============================================
// CINTO 2: estagnação — lote retorna NSU ≤ cursor
// ============================================
test('loop: cinto de estagnação para quando maior NSU do lote ≤ cursor', async () => {
  const cliente = mockCliente([
    {
      status: 200,
      json: {
        StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS,
        LoteDFe: [
          { NSU: 5, ChaveAcesso: 'A', TipoDocumento: 'NFSE', ArquivoXml: encArquivo('<a/>') },
        ],
      },
    },
  ]);
  const h = harness(10); // cursor 10, mas lote tem NSU=5 (cenário improvável mas precisa parar)
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });
  assert.equal(r.motivoParada, 'estagnacao');
  assert.equal(r.cursorFinal, 10);
});

// ============================================
// HTTP 4xx idempotente
// ============================================
test('loop: HTTP 404 → para sem mover cursor, vai pra alertas', async () => {
  const cliente = mockCliente([{ status: 404, json: null, raw: 'Not Found' }]);
  const h = harness(7);
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });
  assert.equal(r.cursorFinal, 7);
  assert.equal(r.motivoParada, 'http_404');
  assert.ok(r.alertas.some((a) => a.includes('404')));
});

// ============================================
// HTTP 5xx → erros
// ============================================
test('loop: HTTP 503 → para, vai pra erros', async () => {
  const cliente = mockCliente([{ status: 503, json: null, raw: 'maintenance' }]);
  const h = harness(7);
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });
  assert.equal(r.cursorFinal, 7);
  assert.equal(r.motivoParada, 'http_503');
  assert.ok(r.erros.some((e) => e.includes('503')));
});

// ============================================
// Múltiplos lotes em sequência
// ============================================
test('loop: 3 lotes seguidos terminando em NENHUM_DOC → cursor avança lote a lote', async () => {
  const cliente = mockCliente([
    {
      status: 200,
      json: {
        StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS,
        LoteDFe: [{ NSU: 1, ArquivoXml: encArquivo('<a/>') }, { NSU: 2, ArquivoXml: encArquivo('<b/>') }],
      },
    },
    {
      status: 200,
      json: {
        StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS,
        LoteDFe: [{ NSU: 3, ArquivoXml: encArquivo('<c/>') }, { NSU: 4, ArquivoXml: encArquivo('<d/>') }],
      },
    },
    { status: 200, json: { StatusProcessamento: STATUS.NENHUM_DOCUMENTO_LOCALIZADO, LoteDFe: [] } },
  ]);
  const h = harness(0);
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });
  assert.equal(r.lotes, 2);
  assert.equal(r.documentos, 4);
  assert.equal(r.cursorFinal, 4);
  assert.equal(r.motivoParada, 'fim_fila');
  assert.equal(cliente.chamadas[0].nsu, 1);
  assert.equal(cliente.chamadas[1].nsu, 3);
  assert.equal(cliente.chamadas[2].nsu, 5);
});

// ============================================
// Erro de decode dentro do loop não interrompe outros itens
// ============================================
test('loop: item com ArquivoXml corrompido vira erro mas não para o lote', async () => {
  const cliente = mockCliente([
    {
      status: 200,
      json: {
        StatusProcessamento: STATUS.DOCUMENTOS_LOCALIZADOS,
        LoteDFe: [
          { NSU: 1, ChaveAcesso: 'A', ArquivoXml: encArquivo('<ok/>') },
          { NSU: 2, ChaveAcesso: 'B', ArquivoXml: 'nao_e_base64_valido!!!' },
          { NSU: 3, ChaveAcesso: 'C', ArquivoXml: encArquivo('<ok2/>') },
        ],
      },
    },
    { status: 200, json: { StatusProcessamento: STATUS.NENHUM_DOCUMENTO_LOCALIZADO, LoteDFe: [] } },
  ]);
  const h = harness(0);
  const r = await loopDistribuicao({ cliente, cnpj: CNPJ, ...h, opts: { intervaloMs: 0 } });
  assert.equal(r.cursorFinal, 3); // avança ainda assim — pra não travar a fila
  assert.equal(r.documentos, 2);  // só os que deram certo
  assert.equal(r.erros.length, 1);
  assert.match(r.erros[0], /NSU 2:/);
});

// ============================================
// Sanity check de validação de args
// ============================================
test('loop: args ausentes → erros claros', async () => {
  await assert.rejects(() => loopDistribuicao({}), /cliente\.getDFe/);
  await assert.rejects(
    () => loopDistribuicao({ cliente: mockCliente([]) }),
    /persistir/,
  );
});
