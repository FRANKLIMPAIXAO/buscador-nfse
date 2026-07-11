/**
 * Cookie jar mínimo, escopo único domínio (www.nfse.gov.br).
 * Sem dependências externas. Parseia Set-Cookie de respostas e monta
 * o header Cookie das próximas requisições.
 *
 * O portal nacional NFS-e usa cookies clássicos de sessão (ASPXAUTH etc).
 * Não precisamos de regras complexas de domain/path matching aqui — uma
 * instância do jar é por empresa (por cert), e só conversamos com nfse.gov.br.
 */
export class CookieJar {
  constructor() {
    /** @type {Map<string, { value: string }>} */
    this.cookies = new Map();
  }

  /**
   * Aceita Set-Cookie do `http.IncomingMessage.headers`.
   * Em Node, `headers['set-cookie']` é sempre um array (quando existe).
   */
  ingestSetCookies(setCookieHeader) {
    if (!setCookieHeader) return;
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    for (const raw of list) {
      const [first] = raw.split(';');
      const eqIdx = first.indexOf('=');
      if (eqIdx === -1) continue;
      const name = first.slice(0, eqIdx).trim();
      const value = first.slice(eqIdx + 1).trim();
      if (!name) continue;
      // Cookie com valor vazio = remoção
      if (value === '' || /expires=.*1970/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, { value });
      }
    }
  }

  /** Monta o header Cookie no formato "k1=v1; k2=v2". null se vazio. */
  toHeader() {
    if (this.cookies.size === 0) return null;
    return [...this.cookies.entries()].map(([k, { value }]) => `${k}=${value}`).join('; ');
  }

  clear() {
    this.cookies.clear();
  }

  size() {
    return this.cookies.size;
  }
}
