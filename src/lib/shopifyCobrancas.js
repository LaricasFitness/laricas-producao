import { supabase } from '../supabase'

// Cobranças da Shopify por competência, pelo CSV de cobranças (Shopify › Configurações › Faturamento › Cobranças ›
// Exportar). Cada linha traz a data, o valor já em reais (câmbio da Shopify) e o tipo:
//   order_commission → taxa por transação (vc.cartao) · application_fee → apps (Frenet em Sistemas, o resto em
//   Ferramentas de marketing) · shopify_email → Ferramentas de marketing · assinatura do plano → fica de fora
//   (o plano é anual e entra pelo rateio).
// Até out/26 a Shopify cobrava em dólar: essas faturas são convertidas pela PTAX de venda do dia da fatura (última
// cobrança) + IOF do cartão (IOF_CARTAO). É estimativa: o banco usa o câmbio dele.
// Grava em dre_manuais, uma linha por fatura × mês × item: "Shopify: fatura <nº>: <item>". Importar de novo a
// mesma fatura substitui as linhas dela (cada cobrança pertence a uma só fatura, então nada conta duas vezes).
// Nos meses com cobranças importadas, a conta da Shopify do Bling fica só no caixa (montarDRE, dreLaricas.js).

export const PREFIXO = 'Shopify: fatura'
export const ehLinhaShopify = m => (m.descricao || '').startsWith(PREFIXO + ' ')
const r2 = v => Math.round(v * 100) / 100
export const IOF_CARTAO = 3.5

function separar(l) {
  const o = []; let x = '', q = false
  for (let i = 0; i < l.length; i++) {
    const c = l[i]
    if (q) { if (c === '"' && l[i + 1] === '"') { x += '"'; i++ } else if (c === '"') q = false; else x += c }
    else if (c === '"') q = true
    else if (c === ',') { o.push(x); x = '' }
    else x += c
  }
  o.push(x); return o
}

function classificar(cat, app, desc) {
  const nome = (app || desc || '').replace(/:\s*\d{4}-\d{2}-\d{2}.*$/, '').replace(/\s+/g, ' ').trim()   // sem o período da assinatura
  if (cat === 'order_commission') return { item: 'taxa por transação', conta: 'vc.cartao' }
  if (/subscription|plan/i.test(cat)) return null   // plano anual: rateio
  if (cat === 'shopify_email') return { item: 'Shopify Email', conta: 'vm.ferr' }
  if (cat === 'application_fee') return { item: nome || 'app', conta: /frenet/i.test(nome) ? 'fo.sist' : 'vm.ferr' }
  return { item: nome || cat, conta: 'fo.sist' }
}

// → [{ fatura, linhas: [{ mes, item, conta, valor }], total, n, de, ate, plano }]
export async function lerCobrancasShopify(arquivo) {
  const ls = (await arquivo.text()).replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim())
  const h = separar(ls[0]), c = n => h.indexOf(n)
  if (c('Bill #') < 0 || c('Charge category') < 0 || c('Amount') < 0) throw new Error(`${arquivo.name}: não parece o CSV de cobranças da Shopify (faltam Bill #, Charge category ou Amount).`)
  const faturas = {}
  for (const l of ls.slice(1)) {
    const r = separar(l)
    const bill = r[c('Bill #')], cat = r[c('Charge category')], valor = parseFloat(r[c('Amount')]) || 0
    const moeda = r[c('Currency')]
    const data = (r[c('Charge date')] || r[c('Date')] || '').slice(0, 10)
    if (!bill || !/^\d{4}-\d{2}-\d{2}$/.test(data)) continue
    const f = faturas[bill] ||= { fatura: bill, moeda: moeda || 'BRL', grupos: {}, total: 0, n: 0, de: data, ate: data, plano: 0 }
    if ((moeda || 'BRL') !== f.moeda) throw new Error(`${arquivo.name}: fatura ${bill} com duas moedas.`)
    f.total += valor; f.n++
    if (data < f.de) f.de = data
    if (data > f.ate) f.ate = data
    const k = classificar(cat, r[c('App')], r[c('Description')])
    if (!k) { f.plano += valor; continue }
    const mes = data.slice(0, 7), g = f.grupos[`${mes}|${k.item}`] ||= { mes, ...k, valor: 0 }
    g.valor += valor
  }
  return Object.values(faturas).map(({ grupos, ...f }) => ({
    ...f, total: r2(f.total), plano: r2(f.plano),
    linhas: Object.values(grupos).map(g => ({ ...g, valor: r2(g.valor) })).filter(g => g.valor).sort((a, b) => a.mes.localeCompare(b.mes) || a.item.localeCompare(b.item)),
  }))
}

// Faturas em USD → reais pela PTAX do dia da fatura + IOF. Devolve as faturas com valores em reais e f.cambio.
export async function converterParaReais(faturas) {
  const out = []
  for (const f of faturas) {
    if (f.moeda === 'BRL') { out.push(f); continue }
    if (f.moeda !== 'USD') throw new Error(`Fatura ${f.fatura} em ${f.moeda}: só sei converter dólar.`)
    const r = await fetch(`/api/shopify-faturamento?ptax=${f.ate}`)
    const j = await r.json().catch(() => ({}))
    if (!r.ok || !j.cotacao) throw new Error(`Sem PTAX para a fatura ${f.fatura} (${f.ate}): ${j.erro || r.status}`)
    const fator = j.cotacao * (1 + IOF_CARTAO / 100)
    out.push({ ...f, moeda: 'BRL', cambio: { usd: f.total, ptax: j.cotacao, data: j.data, iof: IOF_CARTAO },
      total: r2(f.total * fator), plano: r2(f.plano * fator), linhas: f.linhas.map(l => ({ ...l, valor: r2(l.valor * fator) })).filter(l => l.valor) })
  }
  return out
}

// Grava as faturas lidas (a mesma fatura em dois arquivos: fica a leitura com mais cobranças).
// Mês fechado e mês da planilha da DRE (jan a set/26: os lançamentos de lá ficam como estão) não são tocados (avisa). Lançamentos antigos à mão ("Shopify Payments: taxas", "Shopify: checkout
// abandonado") nos meses tocados: pergunta antes de apagar, senão viriam em dobro.
export async function gravarCobrancasShopify(lidas, por) {
  const porFatura = {}
  for (const f of lidas) if (!porFatura[f.fatura] || f.n > porFatura[f.fatura].n) porFatura[f.fatura] = f
  const faturas = Object.values(porFatura)
  const meses = [...new Set(faturas.flatMap(f => f.linhas.map(l => l.mes)))]
  const { data: dm } = await supabase.from('dre_mes').select('mes, fechado_em, extras').eq('visao', 'competencia').in('mes', meses.length ? meses : ['-'])
  const fechados = new Set((dm || []).filter(r => r.fechado_em).map(r => r.mes))
  const planilha = new Set((dm || []).filter(r => r.extras?.planilha?.linhas?.length).map(r => r.mes))
  for (const m of planilha) fechados.delete(m)
  const abertos = meses.filter(m => !fechados.has(m) && !planilha.has(m))
  const { data: ja, error } = await supabase.from('dre_manuais').select('id, mes, descricao, valor').ilike('descricao', 'Shopify%').in('mes', abertos.length ? abertos : ['-'])
  if (error) throw error
  // o plano (assinatura) não vem no CSV: lançamento dele fica
  const antigos = (ja || []).filter(m => !ehLinhaShopify(m) && !/assinatura|plano/i.test(m.descricao))
  if (antigos.length && !window.confirm(`Já há lançamento(s) à mão da Shopify nesses meses: ${antigos.map(m => `${m.mes} "${m.descricao}" (R$ ${(+m.valor).toFixed(2).replace('.', ',')})`).join(', ')}.\n\nEles viriam em dobro com as cobranças do CSV. Apagar?`)) return null
  const apagar = [...antigos, ...(ja || []).filter(m => faturas.some(f => m.descricao.startsWith(`${PREFIXO} ${f.fatura}:`)))]
  if (apagar.length) { const { error: e1 } = await supabase.from('dre_manuais').delete().in('id', apagar.map(m => m.id)); if (e1) throw e1 }
  const em = new Date().toISOString()
  const linhas = faturas.flatMap(f => f.linhas.filter(l => abertos.includes(l.mes)).map(l => ({
    mes: l.mes, descricao: `${PREFIXO} ${f.fatura}: ${l.item}`, conta: l.conta, valor: l.valor, por: por || null, em })))
  if (linhas.length) { const { error: e2 } = await supabase.from('dre_manuais').insert(linhas); if (e2) throw e2 }
  return { gravadas: linhas.length, fechados: [...fechados], planilha: [...planilha], meses: abertos }
}
