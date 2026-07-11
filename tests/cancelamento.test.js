import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectarSituacao } from '../src/portal/cancelamento.js';

test('detectarSituacao: HTML normal (sem evento) → não cancelada', () => {
  const html = `<html><body><h1>NFS-e 123</h1><p>Valor: R$ 100,00</p></body></html>`;
  const r = detectarSituacao(html);
  assert.equal(r.isCancelada, false);
  assert.equal(r.isSubstituida, false);
  assert.equal(r.chaveSubstituta, null);
});

test('detectarSituacao: "Evento de Cancelamento" simples → cancelada, não substituída', () => {
  const html = `<html><body>
    <h2>Eventos vinculados</h2>
    <div>Evento de Cancelamento</div>
    <div>Motivo: erro na emissão</div>
  </body></html>`;
  const r = detectarSituacao(html);
  assert.equal(r.isCancelada, true);
  assert.equal(r.isSubstituida, false);
  assert.equal(r.chaveSubstituta, null);
});

test('detectarSituacao: substituição extrai chave e data do evento', () => {
  const html = `
    <div>Evento de Cancelamento de NFS-e por Substituição</div>
    <label>NFS-e Substituta</label>
    <div class="form-control-static texto">ABCD1234567890123456789012345678901234567890XYZ</div>
    <p>Data do Evento: 15/04/2026 às 10:30</p>`;
  const r = detectarSituacao(html);
  assert.equal(r.isCancelada, true);
  assert.equal(r.isSubstituida, true);
  assert.equal(r.chaveSubstituta, 'ABCD1234567890123456789012345678901234567890XYZ');
  assert.equal(r.dataEvento, '15/04/2026');
});

test('detectarSituacao: substituição sem chave reconhecível devolve null em chaveSubstituta', () => {
  const html = `
    <div>Evento de Cancelamento de NFS-e por Substituição</div>
    <p>Conteúdo sem div.form-control-static.texto</p>`;
  const r = detectarSituacao(html);
  assert.equal(r.isCancelada, true);
  assert.equal(r.isSubstituida, true);
  assert.equal(r.chaveSubstituta, null);
});

test('detectarSituacao: input vazio/null não crasha', () => {
  assert.deepEqual(detectarSituacao(''), {
    isCancelada: false, isSubstituida: false, chaveSubstituta: null, dataEvento: null,
  });
  assert.deepEqual(detectarSituacao(null), {
    isCancelada: false, isSubstituida: false, chaveSubstituta: null, dataEvento: null,
  });
});
