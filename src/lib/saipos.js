import { lerXlsx, dataExcel } from './lerXlsx'

// Relatório "Itens vendidos" da Saipos (Relatórios › Itens vendidos › Excel) → unidades por SKU.
// Junta iFood, 99, Keeta e retirada. O arquivo tem duas tabelas:
//   "Itens"  = o que o cliente pediu. Kit/dupla/trio/combo não é unidade: os sabores vêm nas Opções.
//   "Opções" = complementos (sabores dentro dos kits e adicionais).
// Saída do sabor = avulso (Itens) + complemento (Opções). Conferido com o portal do iFood em 20/12/2026.

const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const COMBO = /\b(dupla|trio|kit|combo|black friday|lata|embalagem|presente -)/
const IGNORAR = /wafer|embalagem/

// Nome do produto na Saipos → SKU (embalagens.codigo). null = não reconhecido.
export function skuSaipos(nome) {
  const s = norm(nome)
  if (/potao|280g/.test(s)) return /brigadeiro/.test(s) ? 'BRIGADEIRO_POTAO_280' : null
  if (/chocotone/.test(s)) return /doce de leite/.test(s) ? 'PM_CHOCO_DOCE_DE_LEITE_100' : /avela/.test(s) ? 'PM_CHOCO_AVE_100'
    : /pistache/.test(s) ? 'PM_CHOCO_PISTACHE_100' : /brigadeiro/.test(s) ? 'PM_CHOCO_BRI_100' : null
  if (/barra/.test(s)) {
    if (/pistache/.test(s)) return /branc/.test(s) ? 'BARRA_PISTACHE_180' : 'BARRA_PISTACHE_CHOC_180'
    if (/doce de leite/.test(s)) return 'BARRA_DOCE_DE_LEITE_180'
    if (/cookies/.test(s)) return 'BARRA_COOKIES_180'
    if (/avela/.test(s)) return 'BARRA_BRA_180'
    if (/brigadeiro/.test(s)) return 'BARRA_CHO_180'
    return null
  }
  if (/no pote/.test(s)) return /brigadeiro/.test(s) ? 'BRI_60' : /cookies/.test(s) ? 'COOKIES_60' : /pistache/.test(s) ? 'PISTACHE_60'
    : /doce de leite/.test(s) ? 'DOCE_DE_LEITE_60' : /beijinho/.test(s) ? 'BJ_60' : /avela/.test(s) ? 'AVELA_60' : null
  if (/cenoura/.test(s)) return /60g/.test(s) ? 'M_BOLO_CENOURA_60' : 'BOLO_CENOURA_100'
  if (/pao de mel/.test(s)) {
    const f = /doce de leite/.test(s) ? 'DOCE_DE_LEITE' : /amendoim/.test(s) ? 'AME' : /cookies/.test(s) ? 'COOKIES'
      : /avela/.test(s) ? 'AVE_T' : /beijinho/.test(s) ? (/branco/.test(s) ? 'BJ__BRA' : 'BJ') : /brigadeiro/.test(s) ? 'BRI' : null
    if (!f) return null
    return /60g/.test(s) ? `M_PM_${f}_60` : `PM_${f}_100`
  }
  return null
}

const dataBR = v => {
  if (typeof v === 'number') return dataExcel(v)
  const m = String(v || '').match(/(\d{2})\/(\d{2})\/(\d{4})/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

// Lê o arquivo (ArrayBuffer). Devolve { inicio, fim, itens: { sku: n }, naoReconhecidos: [nome], combos: n }
// ou lança erro com mensagem para mostrar ao usuário.
export async function lerItensVendidos(dados) {
  let abas
  try { abas = await lerXlsx(dados) } catch { throw new Error('Não consegui abrir o arquivo. Exporte de novo da Saipos em Excel (.xlsx).') }
  const linhas = abas[0]?.linhas || []
  let inicio = null, fim = null, parte = null, combos = 0
  const itens = {}, nao = new Set()
  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i] || []
    const a = String(l[0] ?? '').trim()
    if (/^data inicial/i.test(a)) { inicio = dataBR(linhas[i + 1]?.[0]); fim = dataBR(linhas[i + 1]?.[1]); continue }
    if (/^itens$/i.test(a)) { parte = 'item'; continue }
    if (/^op[cç][oõ]es$/i.test(a)) { parte = 'opc'; continue }
    const q = Number(l[1])
    if (!parte || !a || !Number.isFinite(q) || q <= 0) continue
    const nome = a.replace(/^\s*-\s*/, '').replace(/^Diversos - /, '').trim()
    if (parte === 'item' && COMBO.test(norm(nome))) { combos += q; continue }
    if (IGNORAR.test(norm(nome))) continue
    const sku = skuSaipos(nome)
    if (!sku) { nao.add(nome); continue }
    itens[sku] = (itens[sku] || 0) + q
  }
  if (!inicio || !fim) throw new Error('Este arquivo não parece o relatório "Itens vendidos" da Saipos (não achei a Data Inicial e a Data Final).')
  if (!parte) throw new Error('Não achei a tabela de Itens no arquivo. Confira se é o relatório "Itens vendidos".')
  return { inicio, fim, itens, naoReconhecidos: [...nao], combos }
}
