import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { decodeDocumento } from '../src/adn/decode.js';

/** Helper: codifica string XML como base64+gzip (igual a API faria). */
function encodar(xml) {
  return gzipSync(Buffer.from(xml, 'utf8')).toString('base64');
}

test('decodeDocumento: round-trip XML pequeno', () => {
  const xml = '<?xml version="1.0"?><NFSe><chNFSe>123</chNFSe></NFSe>';
  const enc = encodar(xml);
  assert.equal(decodeDocumento(enc), xml);
});

test('decodeDocumento: round-trip XML maior (~5KB) com namespaces', () => {
  const lote = '<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFSe123">' +
               '<chNFSe>1100000000000000000000000000000000000000123</chNFSe>' +
               '<nNFSe>42</nNFSe>' +
               '<dhEmi>2025-04-15T10:30:00-03:00</dhEmi>'.repeat(50) +
               '</infNFSe></NFSe>';
  const enc = encodar(lote);
  const out = decodeDocumento(enc);
  assert.equal(out, lote);
  assert.ok(out.startsWith('<NFSe'));
});

test('decodeDocumento: preserva BOM se presente', () => {
  const xml = '﻿<?xml version="1.0" encoding="UTF-8"?><NFSe/>';
  const enc = encodar(xml);
  assert.equal(decodeDocumento(enc), xml);
});

test('decodeDocumento: rejeita string vazia', () => {
  assert.throws(() => decodeDocumento(''), /não-vazia/);
});

test('decodeDocumento: rejeita não-string', () => {
  assert.throws(() => decodeDocumento(null), /não-vazia/);
  assert.throws(() => decodeDocumento(undefined), /não-vazia/);
  assert.throws(() => decodeDocumento(123), /não-vazia/);
  assert.throws(() => decodeDocumento(Buffer.from('x')), /não-vazia/);
});

test('decodeDocumento: rejeita base64 com caracteres inválidos', () => {
  assert.throws(() => decodeDocumento('não é base64 válido!'), /base64/);
});

test('decodeDocumento: rejeita payload sem magic number GZip', () => {
  // Texto válido em base64 mas SEM ser GZip
  const naoEhGzip = Buffer.from('Isso aqui não é GZip, é só texto puro').toString('base64');
  assert.throws(() => decodeDocumento(naoEhGzip), /GZip/);
});

test('decodeDocumento: rejeita GZip corrompido (magic OK mas corpo inválido)', () => {
  // Magic 1f 8b correto mas resto é lixo — gunzip deve estourar
  const corrompido = Buffer.from([0x1f, 0x8b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00]).toString('base64');
  assert.throws(() => decodeDocumento(corrompido), /descompressão|GZip/);
});

test('decodeDocumento: aceita base64 com whitespace (linhas quebradas)', () => {
  const xml = '<NFSe/>';
  const enc = encodar(xml);
  // Simula payload com quebras (algumas APIs JSON entregam assim)
  const comQuebras = enc.match(/.{1,40}/g).join('\n');
  assert.equal(decodeDocumento(comQuebras), xml);
});
