import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CookieJar } from '../src/portal/cookies.js';

test('CookieJar vazio retorna null em toHeader', () => {
  const jar = new CookieJar();
  assert.equal(jar.toHeader(), null);
  assert.equal(jar.size(), 0);
});

test('ingestSetCookies aceita array do Node (formato real de res.headers["set-cookie"])', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies([
    'ASPXAUTH=abc123; path=/; HttpOnly; Secure',
    '__RequestVerificationToken=tok456; path=/; HttpOnly',
  ]);
  assert.equal(jar.size(), 2);
  const header = jar.toHeader();
  assert.ok(header.includes('ASPXAUTH=abc123'));
  assert.ok(header.includes('__RequestVerificationToken=tok456'));
});

test('ingestSetCookies aceita string única (fallback)', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies('session=xyz; path=/');
  assert.equal(jar.toHeader(), 'session=xyz');
});

test('ingestSetCookies ignora undefined sem crashar', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies(undefined);
  jar.ingestSetCookies(null);
  assert.equal(jar.size(), 0);
});

test('ingestSetCookies sobrescreve valor anterior (rotação de sessão)', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies(['ASPXAUTH=v1; path=/']);
  jar.ingestSetCookies(['ASPXAUTH=v2; path=/']);
  assert.equal(jar.toHeader(), 'ASPXAUTH=v2');
});

test('cookie com valor vazio é tratado como remoção', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies(['ASPXAUTH=abc; path=/']);
  jar.ingestSetCookies(['ASPXAUTH=; path=/']);
  assert.equal(jar.size(), 0);
});

test('cookie com Expires=1970... é tratado como remoção', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies(['ASPXAUTH=abc; path=/']);
  jar.ingestSetCookies(['ASPXAUTH=tombstone; expires=Thu, 01-Jan-1970 00:00:00 GMT; path=/']);
  assert.equal(jar.size(), 0);
});

test('toHeader serializa "k=v; k=v" preservando ordem de inserção', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies(['a=1; path=/']);
  jar.ingestSetCookies(['b=2; path=/']);
  jar.ingestSetCookies(['c=3; path=/']);
  assert.equal(jar.toHeader(), 'a=1; b=2; c=3');
});

test('clear esvazia o jar', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies(['x=y; path=/']);
  jar.clear();
  assert.equal(jar.size(), 0);
  assert.equal(jar.toHeader(), null);
});

test('Set-Cookie sem "=" é ignorado em vez de crashar', () => {
  const jar = new CookieJar();
  jar.ingestSetCookies(['lixo-sem-igual']);
  assert.equal(jar.size(), 0);
});
