import Database from 'better-sqlite3';
import { mkdirSync, existsSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
// import 'dotenv/config'; // removido — pkg embute .env do snapshot. Em dev use: node --env-file=.env
import { DB_PATH } from '../paths.js';
import { SCHEMA_SQL } from './schema.js';

const dbPath = DB_PATH;

// Garante que o diretório do DB existe (better-sqlite3 não cria pasta).
mkdirSync(dirname(dbPath), { recursive: true });

// Migração de DB legado: se existir ./data/nfse-robo.db E o novo path não existir,
// move o banco antigo pro novo lugar. Isso é silent — só roda 1x.
const dbLegado = './data/nfse-robo.db';
if (!existsSync(dbPath) && existsSync(dbLegado) && dbPath !== dbLegado) {
  try {
    renameSync(dbLegado, dbPath);
    console.log(`[db] migrado banco legado: ${dbLegado} → ${dbPath}`);
  } catch (e) {
    console.warn(`[db] não consegui migrar banco legado: ${e.message}`);
  }
}

export const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Aplica o schema (idempotente: usa CREATE TABLE IF NOT EXISTS) ANTES de
// preparar statements abaixo. Schema vem embarcado (compatível com bundle/pkg).
db.exec(SCHEMA_SQL);

/**
 * Migrations idempotentes para bancos legados (criados antes de novas colunas).
 */
function runMigrations() {
  const colsEmpresas = db.prepare(`PRAGMA table_info(empresas)`).all().map((c) => c.name);
  if (!colsEmpresas.includes('sync_em_andamento')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN sync_em_andamento INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colsEmpresas.includes('sync_iniciado_em')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN sync_iniciado_em TEXT`);
  }
  if (!colsEmpresas.includes('cert_validade')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN cert_validade TEXT`);
  }
  if (!colsEmpresas.includes('cert_emissor')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN cert_emissor TEXT`);
  }
  if (!colsEmpresas.includes('onboarding_status')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN onboarding_status TEXT DEFAULT 'concluido'`);
  }
  if (!colsEmpresas.includes('onboarding_em')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN onboarding_em TEXT`);
  }
  // NF-e (mercadoria): UF do autor (cUFAutor) + cursor NSU PRÓPRIO (separado do ADN).
  if (!colsEmpresas.includes('uf')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN uf TEXT`);
  }
  if (!colsEmpresas.includes('ultimo_nsu_nfe')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN ultimo_nsu_nfe INTEGER NOT NULL DEFAULT 0`);
  }
  // CT-e (frete): cursor NSU PRÓPRIO, separado do NF-e e do ADN.
  if (!colsEmpresas.includes('ultimo_nsu_cte')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN ultimo_nsu_cte INTEGER NOT NULL DEFAULT 0`);
  }
  // Auto-buscar ao iniciar (Premium): timestamp da última busca automática (trava de tempo).
  if (!colsEmpresas.includes('ultimo_auto_sync')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN ultimo_auto_sync TEXT`);
  }
  // Fator R (apuração assistida): folha de salários dos 12 meses, salva por empresa.
  if (!colsEmpresas.includes('fatorr_folha')) {
    db.exec(`ALTER TABLE empresas ADD COLUMN fatorr_folha REAL NOT NULL DEFAULT 0`);
  }

  const colsNotas = db.prepare(`PRAGMA table_info(notas)`).all().map((c) => c.name);
  if (colsNotas.length === 0) return; // tabela ainda não existe
  if (!colsNotas.includes('cancelada')) {
    db.exec(`ALTER TABLE notas ADD COLUMN cancelada INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colsNotas.includes('substituida')) {
    db.exec(`ALTER TABLE notas ADD COLUMN substituida INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colsNotas.includes('chave_substituta')) {
    db.exec(`ALTER TABLE notas ADD COLUMN chave_substituta TEXT`);
  }
}

runMigrations();

export function initDb() {
  // Schema/migrations já rodaram no topo do módulo — esse comando só confirma.
  console.log(`✓ Banco inicializado em ${dbPath}`);
}

// ============================================
// Empresas
// ============================================
export const empresasRepo = {
  insert: db.prepare(`
    INSERT INTO empresas (cnpj, razao_social, cert_path, cert_pass_enc, ambiente)
    VALUES (?, ?, ?, ?, ?)
  `),
  findAll: db.prepare(`SELECT * FROM empresas ORDER BY razao_social`),
  findAtivas: db.prepare(`SELECT * FROM empresas WHERE ativa = 1`),
  findByCnpj: db.prepare(`SELECT * FROM empresas WHERE cnpj = ?`),
  findById: db.prepare(`SELECT * FROM empresas WHERE id = ?`),
  updateUltimoNsu: db.prepare(`
    UPDATE empresas SET ultimo_nsu = ?, atualizada_em = datetime('now') WHERE id = ?
  `),
  desativar: db.prepare(`UPDATE empresas SET ativa = 0 WHERE id = ?`),
  // Lock atômico via UPDATE condicional. SQLite serializa writes, então não há race.
  // Retorna `changes === 1` se conseguiu adquirir, `0` se já estava em andamento.
  tryAcquireLock: db.prepare(`
    UPDATE empresas
       SET sync_em_andamento = 1,
           sync_iniciado_em  = datetime('now')
     WHERE id = ? AND sync_em_andamento = 0
  `),
  releaseLock: db.prepare(`
    UPDATE empresas
       SET sync_em_andamento = 0,
           sync_iniciado_em  = NULL
     WHERE id = ?
  `),
  setCertInfo: db.prepare(`
    UPDATE empresas SET cert_validade = ?, cert_emissor = ?, atualizada_em = datetime('now') WHERE id = ?
  `),
  // Troca/renovação do certificado: atualiza a senha cifrada do .pfx no cofre.
  setCertPass: db.prepare(`UPDATE empresas SET cert_pass_enc = ?, atualizada_em = datetime('now') WHERE id = ?`),
  // NF-e (mercadoria): cursor próprio + UF do autor.
  updateUltimoNsuNfe: db.prepare(`
    UPDATE empresas SET ultimo_nsu_nfe = ?, atualizada_em = datetime('now') WHERE id = ?
  `),
  // CT-e (frete): cursor próprio.
  updateUltimoNsuCte: db.prepare(`
    UPDATE empresas SET ultimo_nsu_cte = ?, atualizada_em = datetime('now') WHERE id = ?
  `),
  setUf: db.prepare(`UPDATE empresas SET uf = ? WHERE id = ?`),
  // Auto-buscar: marca o instante da última busca automática (pra trava de tempo).
  setUltimoAutoSync: db.prepare(`UPDATE empresas SET ultimo_auto_sync = datetime('now') WHERE id = ?`),
  // Fator R: guarda a folha 12m informada pelo contador (persiste por empresa).
  setFatorRFolha: db.prepare(`UPDATE empresas SET fatorr_folha = ? WHERE id = ?`),
};

// ============================================
// Notas
// ============================================
export const notasRepo = {
  insert: db.prepare(`
    INSERT OR IGNORE INTO notas
      (empresa_id, chave_acesso, nsu, ator, competencia, numero_nfse,
       cnpj_prestador, cnpj_tomador, valor_servico, xml_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  countByEmpresa: db.prepare(`SELECT COUNT(*) as total FROM notas WHERE empresa_id = ?`),
  findByCompetencia: db.prepare(`
    SELECT * FROM notas WHERE empresa_id = ? AND competencia = ?
  `),
  updateSituacao: db.prepare(`
    UPDATE notas
       SET cancelada = ?, substituida = ?, chave_substituta = ?
     WHERE chave_acesso = ?
  `),
  findByChave: db.prepare(`SELECT * FROM notas WHERE chave_acesso = ?`),
};

// ============================================
// Cursor NSU (ADN Contribuinte)
// ============================================
export const cursorRepo = {
  // upsert: cria se não existir; senão devolve o valor atual sem alterar
  ensure: db.prepare(`
    INSERT OR IGNORE INTO cursor_nsu (cnpj, ultimo_nsu) VALUES (?, 0)
  `),
  get: db.prepare(`SELECT * FROM cursor_nsu WHERE cnpj = ?`),
  setUltimo: db.prepare(`
    UPDATE cursor_nsu SET ultimo_nsu = ?, atualizado_em = datetime('now') WHERE cnpj = ?
  `),
  reset: db.prepare(`
    UPDATE cursor_nsu SET ultimo_nsu = ?, atualizado_em = datetime('now') WHERE cnpj = ?
  `),
  list: db.prepare(`SELECT * FROM cursor_nsu ORDER BY cnpj`),
};

// ============================================
// Documentos (ADN Contribuinte)
// ============================================
export const documentosRepo = {
  insert: db.prepare(`
    INSERT OR IGNORE INTO documentos
      (cnpj, nsu, chave_acesso, tipo_documento, tipo_evento, data_hora_geracao, xml_path, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),
  // Conserta data/xml de uma nota ISSnet já existente (re-import). Restrito a status='issnet'
  // pra NUNCA tocar nos documentos do ADN nacional. Idempotente.
  repairIssnet: db.prepare(`
    UPDATE documentos
       SET data_hora_geracao = ?, xml_path = ?
     WHERE chave_acesso = ? AND status = 'issnet'
  `),
  countByCnpj: db.prepare(`SELECT COUNT(*) as total FROM documentos WHERE cnpj = ?`),
  findByChave: db.prepare(`SELECT * FROM documentos WHERE chave_acesso = ?`),
  findByCnpjNsu: db.prepare(`SELECT * FROM documentos WHERE cnpj = ? AND nsu = ?`),
};

// ============================================
// Sync logs
// ============================================
export const logsRepo = {
  start: db.prepare(`
    INSERT INTO sync_logs (empresa_id, nsu_inicial) VALUES (?, ?)
  `),
  finish: db.prepare(`
    UPDATE sync_logs
       SET finalizado_em = datetime('now'),
           notas_baixadas = ?,
           nsu_final = ?,
           status = ?,
           erro = ?
     WHERE id = ?
  `),
  recent: db.prepare(`
    SELECT s.*, e.cnpj, e.razao_social
      FROM sync_logs s
      JOIN empresas e ON e.id = s.empresa_id
     ORDER BY s.iniciado_em DESC
     LIMIT ?
  `),
};

// ============================================
// NF-e (mercadoria) — documentos
// ============================================
export const nfeDocsRepo = {
  insert: db.prepare(`
    INSERT OR IGNORE INTO nfe_documentos
      (cnpj, nsu, chave_acesso, tipo, papel, cnpj_emitente, nome_emitente, valor, data_emissao, xml_path, manifestada)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  marcarManifestada: db.prepare(`UPDATE nfe_documentos SET manifestada = 1 WHERE chave_acesso = ?`),
  countByCnpj: db.prepare(`SELECT COUNT(*) AS total FROM nfe_documentos WHERE cnpj = ?`),
  // Mesma chave pode ter várias linhas (resumo + completa + EVENTO, todos com xml_path).
  // Preferir SEMPRE a NFE_COMPLETA (o documento real) — senão o evento (id maior) ganharia e o DANFE sairia vazio.
  findByChave: db.prepare(`SELECT * FROM nfe_documentos WHERE chave_acesso = ? ORDER BY (tipo = 'NFE_COMPLETA') DESC, (xml_path IS NOT NULL) DESC, id DESC LIMIT 1`),
  // Lista só as NOTAS (esconde EVENTO — ciência/manifestação/cancelamento, que poluem a tela sem dado útil).
  listByCnpj: db.prepare(`SELECT * FROM nfe_documentos WHERE cnpj = ? AND tipo <> 'EVENTO' ORDER BY nsu DESC LIMIT ?`),
  // Compras que vieram só como resumo, ainda não manifestadas e SEM versão completa ainda.
  resumosPendentes: db.prepare(`
    SELECT * FROM nfe_documentos r
     WHERE r.cnpj = ? AND r.tipo = 'RECEBIDA_RESUMO' AND r.manifestada = 0
       AND NOT EXISTS (
         SELECT 1 FROM nfe_documentos c
          WHERE c.cnpj = r.cnpj AND c.chave_acesso = r.chave_acesso AND c.tipo = 'NFE_COMPLETA'
       )
     ORDER BY r.data_emissao DESC
  `),
  temCompleta: db.prepare(`
    SELECT 1 FROM nfe_documentos WHERE cnpj = ? AND chave_acesso = ? AND tipo = 'NFE_COMPLETA' LIMIT 1
  `),
};

// ============================================
// CT-e (frete) — documentos. CT-e vem completo pro tomador (sem manifestação).
// ============================================
export const cteDocsRepo = {
  insert: db.prepare(`
    INSERT OR IGNORE INTO cte_documentos
      (cnpj, nsu, chave_acesso, tipo, papel, cnpj_emitente, nome_emitente, valor, data_emissao, xml_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  countByCnpj: db.prepare(`SELECT COUNT(*) AS total FROM cte_documentos WHERE cnpj = ?`),
  // Mesma chave pode ter várias linhas (resumo + completa + EVENTO, todos com xml_path).
  // Preferir SEMPRE a CTE_COMPLETA (o documento real) — senão o evento (id maior) ganharia e o DACTE sairia vazio.
  findByChave: db.prepare(`SELECT * FROM cte_documentos WHERE chave_acesso = ? ORDER BY (tipo = 'CTE_COMPLETA') DESC, (xml_path IS NOT NULL) DESC, id DESC LIMIT 1`),
  // Lista só os CT-e (esconde EVENTO, que poluem a tela sem dado útil).
  listByCnpj: db.prepare(`SELECT * FROM cte_documentos WHERE cnpj = ? AND tipo <> 'EVENTO' ORDER BY nsu DESC LIMIT ?`),
  temCompleta: db.prepare(`
    SELECT 1 FROM cte_documentos WHERE cnpj = ? AND chave_acesso = ? AND tipo = 'CTE_COMPLETA' LIMIT 1
  `),
};
