import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseListagem, listagemVazia } from '../src/portal/listagem.js';

// Fixture simulando a estrutura observada do portal:
// linhas com data, contraparte, situação (img tooltip), e .td-opcoes com 3 anchors.
const HTML_2_NOTAS = `
<!DOCTYPE html><html><body>
<table><tbody>
  <tr>
    <td class="td-datahora">03/04/26 14:23</td>
    <td class="td-texto-grande">12.345.678/0001-99 - Padaria Pão Quente Ltda</td>
    <td class="td-situacao"><img src="/img/tb-ok.svg" title="Autorizada"></td>
    <td class="td-opcoes">
      <a href="/EmissorNacional/Notas/Visualizar/1001">Visualizar</a>
      <a href="/EmissorNacional/Notas/XmlNFSe/1001">Download XML</a>
      <a href="/EmissorNacional/Notas/DANFSE/1001">Download DANFS-e</a>
    </td>
  </tr>
  <tr>
    <td class="td-datahora">04/04/26 09:10</td>
    <td class="td-texto-grande">98.765.432/0001-11 - Cliente Tomador SA</td>
    <td class="td-situacao"><img src="/img/tb-cancelada.svg" title="Cancelada por evento"></td>
    <td class="td-opcoes">
      <a href="/EmissorNacional/Notas/Visualizar/1002">Visualizar</a>
      <a href="/EmissorNacional/Notas/XmlNFSe/1002">Download XML</a>
      <a href="/EmissorNacional/Notas/DANFSE/1002">Download DANFS-e</a>
    </td>
  </tr>
</tbody></table>
</body></html>`;

test('parseListagem extrai 2 notas com campos básicos', () => {
  const notas = parseListagem(HTML_2_NOTAS);
  assert.equal(notas.length, 2);

  const [n1, n2] = notas;
  assert.equal(n1.dataHora, '03/04/26 14:23');
  assert.ok(n1.contraparte?.includes('Padaria'));
  assert.equal(n1.xmlUrl, 'https://www.nfse.gov.br/EmissorNacional/Notas/XmlNFSe/1001');
  assert.equal(n1.pdfUrl, 'https://www.nfse.gov.br/EmissorNacional/Notas/DANFSE/1001');
  assert.equal(n1.visualizarUrl, 'https://www.nfse.gov.br/EmissorNacional/Notas/Visualizar/1001');
  assert.equal(n1.isCancelada, false);
  assert.equal(n1.isSubstituida, false);
  assert.equal(n1.situacaoTexto, 'Autorizada');

  assert.equal(n2.isCancelada, true);
  assert.match(n2.situacaoTexto || '', /Cancelada/);
});

test('parseListagem detecta cancelada por src "tb-cancelada.svg" mesmo sem tooltip claro', () => {
  const html = `
    <table><tbody><tr>
      <td class="td-situacao"><img src="/img/tb-cancelada.svg" title=""></td>
      <td class="td-opcoes"><a href="/x">Download XML</a></td>
    </tr></tbody></table>`;
  const [n] = parseListagem(html);
  assert.equal(n.isCancelada, true);
});

test('parseListagem detecta substituída por tooltip', () => {
  const html = `
    <table><tbody><tr>
      <td class="td-situacao"><img src="/img/x.svg" title="Cancelada por Substituição"></td>
      <td class="td-opcoes">
        <a href="/v/1">Visualizar</a>
        <a href="/x/1">Download XML</a>
      </td>
    </tr></tbody></table>`;
  const [n] = parseListagem(html);
  assert.equal(n.isSubstituida, true);
  assert.equal(n.isCancelada, true); // 'cancelada' também aparece no tooltip
});

test('parseListagem trata td-situacao="-" como cancelada (heurística da extensão)', () => {
  const html = `
    <table><tbody><tr>
      <td class="td-situacao">-</td>
      <td class="td-opcoes"><a href="/x">Download XML</a></td>
    </tr></tbody></table>`;
  const [n] = parseListagem(html);
  assert.equal(n.isCancelada, true);
});

test('parseListagem ignora linhas sem .td-opcoes (cabeçalhos / rodapés)', () => {
  const html = `
    <tbody>
      <tr><td colspan="4">Nenhum registro encontrado</td></tr>
    </tbody>`;
  assert.deepEqual(parseListagem(html), []);
});

test('parseListagem resolve hrefs relativos contra baseUrl customizado', () => {
  const html = `
    <table><tbody><tr>
      <td class="td-opcoes"><a href="rel/path">Download XML</a></td>
    </tr></tbody></table>`;
  const [n] = parseListagem(html, 'https://homolog.nfse.gov.br/');
  assert.equal(n.xmlUrl, 'https://homolog.nfse.gov.br/rel/path');
});

test('parseListagem distingue label "Download XML" de "Download DANFS-e"', () => {
  const html = `
    <table><tbody><tr>
      <td class="td-opcoes">
        <a href="/xml">Download XML</a>
        <a href="/pdf">Download DANFSe</a>
      </td>
    </tr></tbody></table>`;
  const [n] = parseListagem(html);
  assert.equal(n.xmlUrl, 'https://www.nfse.gov.br/xml');
  assert.equal(n.pdfUrl, 'https://www.nfse.gov.br/pdf');
});

test('listagemVazia true quando tbody sem linhas', () => {
  const html = `<table><tbody></tbody></table>`;
  assert.equal(listagemVazia(html), true);
});

test('listagemVazia true quando "Nenhum registro encontrado" aparece', () => {
  const html = `<div>Nenhum registro encontrado</div><table><tbody><tr><td>cab</td></tr></tbody></table>`;
  assert.equal(listagemVazia(html), true);
});

test('listagemVazia false quando há pelo menos 1 nota real', () => {
  assert.equal(listagemVazia(HTML_2_NOTAS), false);
});
