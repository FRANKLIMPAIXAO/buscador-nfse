import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir, platform } from 'node:os';

/**
 * Módulo centralizado de caminhos.
 *
 * Estratégia:
 *   DEV  (NFSE_DEV=1 OU ausência de LOCALAPPDATA) → usa ./data/ na raiz do projeto
 *   PROD (Windows, app instalado)                 → usa %LOCALAPPDATA%\Buscador NFS-e\
 *   PROD (Linux/Mac, mais raro)                   → usa ~/.config/Buscador NFS-e/
 *
 * Override sempre disponível via NFSE_DATA_DIR no .env.
 */

function calcularRaizDados() {
  // 1. Override explícito
  if (process.env.NFSE_DATA_DIR) return process.env.NFSE_DATA_DIR;

  // 2. Modo dev OU build de release com flag de dados locais — usa ./data
  // NFSE_DEV é dev puro (sem licença). NFSE_DATA_LOCAL é produto (com trial/licença).
  if (process.env.NFSE_DEV === '1' || process.env.NFSE_DATA_LOCAL === '1') return './data';

  // 3. Produção — pasta padrão do sistema
  if (platform() === 'win32') {
    const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(local, 'Buscador NFS-e');
  }

  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Buscador NFS-e');
  }

  // Linux e outros
  const xdg = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdg, 'Buscador NFS-e');
}

export const DATA_DIR = calcularRaizDados();

// Caminhos derivados
export const DB_PATH        = process.env.NFSE_DB_PATH || join(DATA_DIR, 'pacservice.db');
export const CERTS_DIR      = join(DATA_DIR, 'certs');
export const ADN_DIR        = join(DATA_DIR, 'adn');
export const NFE_DIR        = join(DATA_DIR, 'nfe');         // NF-e mercadoria (modelo 55)
export const CTE_DIR        = join(DATA_DIR, 'cte');         // CT-e frete (modelo 57)
export const DANFSE_DIR     = join(DATA_DIR, 'danfse');
export const SEFIN_DIR      = join(DATA_DIR, 'sefin');
export const XMLS_DIR       = join(DATA_DIR, 'xmls');         // portal (legado)
export const DEBUG_DIR      = join(DATA_DIR, 'debug');
export const CONFIG_PATH    = join(DATA_DIR, 'config.json');
export const LICENCA_PATH   = join(DATA_DIR, 'licenca.enc');

/**
 * Garante que toda a árvore de diretórios existe.
 * Chamado uma vez na inicialização.
 */
export function garantirEstrutura() {
  for (const d of [DATA_DIR, CERTS_DIR, ADN_DIR, NFE_DIR, CTE_DIR, DANFSE_DIR, SEFIN_DIR, XMLS_DIR]) {
    if (!existsSync(d)) mkdirSync(d, { recursive: true });
  }
}

/** Pra logs/diagnóstico — printar caminhos resolvidos. */
export function descrever() {
  return {
    modo: process.env.NFSE_DEV === '1' ? 'dev' : 'producao',
    plataforma: platform(),
    DATA_DIR, DB_PATH, CERTS_DIR, ADN_DIR, DANFSE_DIR, SEFIN_DIR, CONFIG_PATH, LICENCA_PATH,
  };
}

// Garante estrutura logo na importação
garantirEstrutura();

// ============================================
// Auto-geração da MASTER KEY na primeira execução
// ============================================
// O cliente final não tem o .env — geramos uma master key aleatória
// uma vez e salvamos em config.json. Sem essa key, o cofre AES-GCM
// não funciona (e os certs ficam impossíveis de descriptografar).
import { existsSync as _exists, readFileSync as _read, writeFileSync as _write } from 'node:fs';
import { randomBytes as _rb } from 'node:crypto';
if (!process.env.NFSE_MASTER_KEY) {
  try {
    let config = {};
    if (_exists(CONFIG_PATH)) {
      config = JSON.parse(_read(CONFIG_PATH, 'utf8'));
    }
    if (!config.NFSE_MASTER_KEY) {
      config.NFSE_MASTER_KEY = _rb(32).toString('base64');
      config.criado_em = new Date().toISOString();
      _write(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
    }
    process.env.NFSE_MASTER_KEY = config.NFSE_MASTER_KEY;
  } catch (e) {
    console.warn(`[paths] não consegui inicializar config.json: ${e.message}`);
  }
}
