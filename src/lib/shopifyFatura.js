import { supabase } from '../supabase'

// Fatura mensal da Shopify (cobrada em dólar no cartão; no Bling é uma conta a pagar de "Sistema", que a DRE põe
// inteira em Sistemas). Aqui ela é dividida, por competência, em três partes, sem mudar o total:
//   - taxa por transação: vendas do mês pagas por gateway externo (Pagar.me) × % do plano, em BRL com o IOF
//     → Cartão e meios de pagamento (vc.cartao)
//   - plano: preço em USD × PTAX de venda do dia da fatura × (1 + IOF) → continua em Sistemas
//   - apps (recuperação de checkout etc.): o que sobra da fatura → Ferramentas de marketing (vm.ferr)
// Lança em dre_manuais: + taxa em vc.cartao, + apps em vm.ferr e − (taxa + apps) em fo.sist (a conta da fatura).
// Um conjunto por mês, refeito a cada vez (descrição começa com PREFIXO). A API da Shopify não expõe a fatura:
// a base vem dos pedidos (api/shopify-faturamento.mjs?taxa=1) e o valor em BRL, da conta a pagar do Bling.

export const PREFIXO = 'Shopify: fatura'
const CHAVE = 'shopify_fatura'
const r2 = v => Math.round(v * 100) / 100

// % da taxa por transação com gateway externo, pelo nome do plano (tabela pública da Shopify)
export function pctDoPlano(plano) {
  const p = String(plano || '').toLowerCase()
  if (/plus/.test(p)) return 0.2
  if (/advanced|avançado/.test(p)) return 0.6
  if (/grow|^shopify$/.test(p)) return 1
  if (/basic|básico/.test(p)) return 2
  return null
}
// Gateways que não pagam a taxa (pagamento manual, cartão-presente)
export const semTaxaPadrao = g => /manual|dinheiro|cash|transfer|dep[oó]sito|gift|presente/i.test(g)

export async function lerConfig() {
  const { data } = await supabase.from('configuracoes').select('valor').eq('chave', CHAVE).maybeSingle()
  try { return JSON.parse(data?.valor || '{}') } catch { return {} }
}
export async function salvarConfig(cfg) {
  const { error } = await supabase.from('configuracoes').upsert({ chave: CHAVE, valor: JSON.stringify(cfg),
    descricao: 'Fatura da Shopify: % da taxa por transação, plano em USD, IOF e gateways sem taxa (DRE › Manuais)', atualizado_em: new Date().toISOString() }, { onConflict: 'chave' })
  if (error) throw error
}

// fatura: valor em BRL (conta a pagar do Bling); base: { porGateway, ptax }; cfg: { pct, planoUsd, iof, semTaxa: [] }
export function dividirFatura(fatura, base, cfg) {
  const semTaxa = new Set(cfg.semTaxa || [])
  const vendas = Object.entries(base.porGateway || {}).filter(([g]) => !semTaxa.has(g)).reduce((t, [, v]) => t + v.valor, 0)
  const iof = 1 + (Number(cfg.iof) || 0) / 100
  const taxa = r2(vendas * (Number(cfg.pct) || 0) / 100 * iof)
  const plano = base.ptax?.cotacao ? r2((Number(cfg.planoUsd) || 0) * base.ptax.cotacao * iof) : null
  const apps = plano == null ? null : r2(fatura - taxa - plano)
  return { vendas: r2(vendas), taxa, plano, apps }
}

// Fatura paga depois (valor do cartão, com o câmbio do dia, diferente da previsão do Bling): ao abrir a DRE do mês,
// se a conta da Shopify mudou de valor desde o lançamento, a divisão é refeita sozinha. Taxa e plano ficam (vêm das
// vendas e do preço do plano); a diferença de câmbio cai nos apps, que são o resto da fatura.
// Guardado em configuracoes.shopify_fatura.lancados[mes] = { fatura, taxa, plano }.
export function precisaReajustar(cfg, mes, faturaAtual) {
  const l = cfg?.lancados?.[mes]
  return !!l && Math.abs((+faturaAtual || 0) - l.fatura) >= 0.01
}
export async function reajustarDivisao(mes, faturaAtual, por) {
  const cfg = await lerConfig()
  const l = cfg.lancados?.[mes]
  if (!l) return null
  const div = { taxa: l.taxa, plano: l.plano, apps: r2(faturaAtual - l.taxa - l.plano) }
  await lancarDivisao(mes, div, por, faturaAtual, true)
  return { antes: l.fatura, depois: r2(faturaAtual), ...div }
}

export async function lancarDivisao(mes, { taxa, apps, plano }, por, faturaValor, semPerguntar = false) {
  const { data: ja, error } = await supabase.from('dre_manuais').select('id, descricao, valor').eq('mes', mes).ilike('descricao', 'Shopify%')
  if (error) throw error
  // reajuste automático: troca só o conjunto da divisão; lançamento manual de outra origem não é tocado sem perguntar
  const antigos = semPerguntar ? [] : (ja || []).filter(m => !m.descricao.startsWith(PREFIXO))
  if (antigos.length && !window.confirm(`Já há lançamento(s) manual(is) da Shopify no mês: ${antigos.map(m => `"${m.descricao}" (R$ ${(+m.valor).toFixed(2).replace('.', ',')})`).join(', ')}.\n\nEles viriam em dobro com a divisão da fatura. Apagar?`)) return false
  const apagar = [...(ja || []).filter(m => m.descricao.startsWith(PREFIXO)), ...antigos]
  if (apagar.length) { const { error: e1 } = await supabase.from('dre_manuais').delete().in('id', apagar.map(m => m.id)); if (e1) throw e1 }
  const ap = Math.max(0, apps || 0)
  const linhas = [
    { descricao: `${PREFIXO}: taxa por transação`, conta: 'vc.cartao', valor: taxa },
    { descricao: `${PREFIXO}: apps (recuperação de checkout e outros)`, conta: 'vm.ferr', valor: ap },
    { descricao: `${PREFIXO}: taxa e apps saem de Sistemas`, conta: 'fo.sist', valor: -r2(taxa + ap) },
  ].filter(l => l.valor).map(l => ({ ...l, mes, por: por || null }))
  if (linhas.length) { const { error: e2 } = await supabase.from('dre_manuais').insert(linhas); if (e2) throw e2 }
  // guarda a base, para refazer sozinho quando a fatura for paga com outro valor
  if (faturaValor != null && plano != null) {
    const cfg = await lerConfig()
    await salvarConfig({ ...cfg, lancados: { ...(cfg.lancados || {}), [mes]: { fatura: r2(+faturaValor), taxa: r2(taxa), plano: r2(plano) } } })
  }
  return true
}
