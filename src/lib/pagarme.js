import { supabase } from '../supabase'

// Taxas do Pagar.me (site Shopify e clube Rits) na DRE de competência: "Cartão e meios de pagamento" (vc.cartao),
// um lançamento por mês (mês do pagamento), refeito a cada busca/importação: não duplica.
//   - API (FinanceiroDRE › Manuais › Taxas do Pagar.me, "Buscar na Pagar.me"): taxa REAL dos recebíveis do mês
//     (GET /core/v5/payables: fee + anticipation_fee + fraud_coverage_fee), em api/financeiro.mjs (PAGARME_SECRET_KEY).
//   - Relatório de cobranças (.csv do dashboard, reserva): taxa calculada pela tabela abaixo.
// Os dois mostram também a estimativa pela tabela, para conferir.

// Tabela "Taxas e prazos (e-Commerce)" do Pagar.me, emitida em 15/12/2026. MDR por parcelas (índice 0 = à vista).
const MDR_A = [2.25, 5.15, 6.55, 7.95, 9.35, 10.75, 13.6, 15, 16.4, 17.8, 19.2, 20.6, 22, 23.4, 24.8, 26.2, 27.6, 29]   // Visa, Mastercard
const MDR_B = [2.89, 5.4, 6.8, 8.2, 9.6, 11, 13.6, 15, 16.4, 17.8, 19.2, 20.6, 22, 23.4, 24.8, 26.2, 27.6, 29]          // Amex, Elo, Hipercard e outras
export const TAXAS_PAGARME = { processamento: 0.15, antifraude: 0.15, pix: 0.005, boleto: 3.19, emitida: '15/12/2026' }
const mdr = (bandeira, parcelas) => {
  const t = /visa|master/i.test(bandeira || '') ? MDR_A : MDR_B
  return t[Math.min(Math.max(1, parcelas || 1), t.length) - 1] / 100
}
const r2 = v => Math.round(v * 100) / 100

// Cobrança normalizada: { id, data (AAAA-MM-DD), metodo: credit_card|pix|boleto, bandeira, parcelas, valor, reembolsado }
export function taxaPelaTabela(c) {
  const base = Math.max(0, c.valor - (c.reembolsado || 0))
  const T = TAXAS_PAGARME
  if (c.metodo === 'credit_card') return base * mdr(c.bandeira, c.parcelas) + T.processamento + T.antifraude
  if (c.metodo === 'pix') return base * T.pix + T.processamento
  if (c.metodo === 'boleto') return T.boleto + T.processamento
  return T.processamento
}

// Resumo por mês: { 'AAAA-MM': { n, valor, taxa, porMetodo: { credit_card: { n, valor, taxa } } } }
export function resumirPorMes(cobrancas) {
  const out = {}
  for (const c of cobrancas) {
    const m = out[c.data.slice(0, 7)] ||= { n: 0, valor: 0, taxa: 0, porMetodo: {} }
    const t = taxaPelaTabela(c), pm = m.porMetodo[c.metodo] ||= { n: 0, valor: 0, taxa: 0 }
    m.n++; m.valor += c.valor; m.taxa += t; pm.n++; pm.valor += c.valor; pm.taxa += t
  }
  for (const m of Object.values(out)) { m.valor = r2(m.valor); m.taxa = r2(m.taxa); for (const p of Object.values(m.porMetodo)) { p.valor = r2(p.valor); p.taxa = r2(p.taxa) } }
  return out
}

function campos(linha) {
  const o = []; let x = '', q = false
  for (let i = 0; i < linha.length; i++) {
    const ch = linha[i]
    if (q) { if (ch === '"' && linha[i + 1] === '"') { x += '"'; i++ } else if (ch === '"') q = false; else x += ch }
    else if (ch === '"') q = true
    else if (ch === ';' || ch === ',') { o.push(x); x = '' }
    else x += ch
  }
  o.push(x)
  return o
}

// Relatório de cobranças do dashboard (Cobranças › exportar .csv): só as pagas entram
export async function lerRelatorioPagarme(arquivo) {
  const texto = new TextDecoder('utf-8').decode(await arquivo.arrayBuffer()).replace(/^﻿/, '')
  const ls = texto.split(/\r?\n/).filter(l => l.trim())
  const h = campos(ls[0] || ''), c = n => h.indexOf(n)
  if (c('Charge_Id') < 0 || c('Paid_Amount_In_Cents') < 0) throw new Error(`${arquivo.name}: não é o relatório de cobranças do Pagar.me (falta Charge_Id / Paid_Amount_In_Cents).`)
  const cobrancas = []
  for (const l of ls.slice(1)) {
    const r = campos(l)
    if (!/^paid$/i.test(r[c('Status')] || '')) continue
    const data = (r[c('Paid_Date')] || r[c('Created_Date')] || '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) continue
    cobrancas.push({ id: r[c('Charge_Id')], data, metodo: r[c('Payment_Method')], bandeira: r[c('Card_Brand')],
      parcelas: parseInt(r[c('Installments')]) || 1, valor: (+r[c('Paid_Amount_In_Cents')] || 0) / 100,
      reembolsado: (+String(r[c('Refunded_Amount')] || '0').replace(',', '.') || 0) / 100 })
  }
  return cobrancas
}

// Grava a taxa do mês na DRE (um lançamento só; apaga o anterior do Pagar.me no mês, com confirmação se for manual)
export const DESC_PAGARME = 'Pagar.me: taxas das vendas'
export async function lancarTaxaPagarme(mes, valor, fonte, por) {
  const { data: ja, error } = await supabase.from('dre_manuais').select('id, descricao, valor').eq('mes', mes).ilike('descricao', 'Pagar.me%')
  if (error) throw error
  const manuais = (ja || []).filter(m => !m.descricao.startsWith(DESC_PAGARME))
  if (manuais.length && !window.confirm(`Já há lançamento(s) do Pagar.me em ${mes.slice(5)}/${mes.slice(0, 4)}: ${manuais.map(m => `"${m.descricao}" (R$ ${(+m.valor).toFixed(2).replace('.', ',')})`).join(', ')}.\n\nApagar e lançar R$ ${valor.toFixed(2).replace('.', ',')} (${fonte}) no lugar?`)) return false
  if (ja?.length) { const { error: e1 } = await supabase.from('dre_manuais').delete().in('id', ja.map(m => m.id)); if (e1) throw e1 }
  const { error: e2 } = await supabase.from('dre_manuais').insert({ mes, descricao: `${DESC_PAGARME} (${fonte})`, conta: 'vc.cartao', valor: r2(valor), por: por || null })
  if (e2) throw e2
  return true
}
