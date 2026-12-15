// Vercel Function — faturamento do site (Shopify) no mês, por competência, para a DRE.
// GET /api/shopify-faturamento?mes=2026-10
// Variáveis de ambiente (Vercel › Settings › Environment Variables), app do Dev Dashboard da Shopify
// com escopo de leitura de pedidos instalado na loja:
//   SHOPIFY_LOJA           05befe-5.myshopify.com
//   SHOPIFY_CLIENT_ID      Client ID do app
//   SHOPIFY_CLIENT_SECRET  Client secret do app
// O token de acesso (vale 24 h) é pedido a cada chamada pelo client credentials grant.
//
// GET /api/shopify-faturamento?mes=2026-11&taxa=1&data=2026-12-01  base da taxa por transação da fatura da Shopify:
//   vendas pagas por gateway externo (Pagar.me etc.; "manual" não paga taxa), o plano da loja e a PTAX de venda do
//   dólar no dia da fatura (Banco Central; volta até 7 dias se não houver cotação). Usado em src/lib/shopifyFatura.js.

import { resumirPedidos } from '../src/lib/shopifyFaturamento.js'
import { exigirSessao } from './_sessao.mjs'

export const config = { maxDuration: 60 }

const ORIGENS = [/^https:\/\/laricas-producao[\w-]*\.vercel\.app$/, /^http:\/\/localhost(:\d+)?$/]
const VERSAO = '2026-07'

const CONSULTA = `query Pedidos($q: String!, $depois: String) {
  orders(first: 15, after: $depois, query: $q, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      name createdAt cancelledAt test displayFinancialStatus
      totalPriceSet { shopMoney { amount } }
      refunds { totalRefundedSet { shopMoney { amount } } }
      shippingLines(first: 3) { nodes {
        originalPriceSet { shopMoney { amount } }
        discountAllocations {
          allocatedAmountSet { shopMoney { amount } }
          discountApplication { ... on DiscountCodeApplication { code } }
        }
      } }
      lineItems(first: 40) {
        pageInfo { hasNextPage }
        nodes {
          quantity
          originalTotalSet { shopMoney { amount } }
          customAttributes { key value }
          discountAllocations {
            allocatedAmountSet { shopMoney { amount } }
            discountApplication {
              ... on DiscountCodeApplication { code }
              ... on AutomaticDiscountApplication { title }
              ... on ManualDiscountApplication { title }
              ... on ScriptDiscountApplication { title }
            }
          }
        }
      }
    }
  }
}`

async function token(loja) {
  const r = await fetch(`https://${loja}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: process.env.SHOPIFY_CLIENT_ID, client_secret: process.env.SHOPIFY_CLIENT_SECRET }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || !j.access_token) throw new Error(`A Shopify recusou o acesso (${r.status}${j.error ? ': ' + j.error : ''}). Confira o app e as variáveis no Vercel.`)
  return j.access_token
}

const CONSULTA_TAXA = `query Taxa($q: String!, $depois: String) {
  shop { plan { displayName } currencyCode }
  orders(first: 100, after: $depois, query: $q, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { test displayFinancialStatus paymentGatewayNames totalPriceSet { shopMoney { amount } } }
  }
}`

// PTAX de venda (Banco Central) do dia ou do último dia útil antes dele
async function ptax(data) {
  for (let i = 0; i < 8; i++) {
    const d = new Date(new Date(data + 'T12:00:00Z').getTime() - i * 864e5)
    const mdY = `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}-${d.getUTCFullYear()}`
    const r = await fetch(`https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/CotacaoDolarDia(dataCotacao=@dataCotacao)?@dataCotacao='${mdY}'&$format=json`)
    const j = await r.json().catch(() => ({}))
    const v = j.value?.[j.value.length - 1]?.cotacaoVenda
    if (v) return { cotacao: v, data: d.toISOString().slice(0, 10) }
  }
  return null
}

// Início do mês em Brasília (UTC−3) em ISO UTC
const inicioMes = (a, m) => new Date(Date.UTC(a, m - 1, 1, 3)).toISOString()

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ erro: 'Método não permitido' })
  const origem = req.headers.origin || (req.headers.referer ? new URL(req.headers.referer).origin : '')
  if (origem && !ORIGENS.some(r => r.test(origem))) return res.status(403).json({ erro: 'Origem não autorizada' })
  if (!(await exigirSessao(req, res))) return
  const mes = String(req.query.mes || '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) return res.status(400).json({ erro: 'Informe o mês (AAAA-MM).' })
  const loja = process.env.SHOPIFY_LOJA
  if (!loja || !process.env.SHOPIFY_CLIENT_ID || !process.env.SHOPIFY_CLIENT_SECRET)
    return res.status(500).json({ erro: 'Shopify não configurada no Vercel (SHOPIFY_LOJA, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET).' })

  try {
    const tk = await token(loja)
    const [a, m] = mes.split('-').map(Number)
    const q = `created_at:>='${inicioMes(a, m)}' AND created_at:<'${inicioMes(m === 12 ? a + 1 : a, m === 12 ? 1 : m + 1)}'`
    if (req.query.taxa) {
      const porGateway = {}
      let plano = '', moeda = '', depois = null
      for (let pagina = 0; pagina < 100; pagina++) {
        const r = await fetch(`https://${loja}/admin/api/${VERSAO}/graphql.json`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': tk },
          body: JSON.stringify({ query: CONSULTA_TAXA, variables: { q, depois } }),
        })
        const j = await r.json().catch(() => ({}))
        if ((j.errors || []).some(e => e.extensions?.code === 'THROTTLED')) { await new Promise(ok => setTimeout(ok, 1500)); pagina--; continue }
        if (!r.ok || j.errors) throw new Error(`Erro da Shopify: ${(j.errors || []).map(e => e.message).join('; ') || r.status}`)
        plano = j.data.shop?.plan?.displayName || plano; moeda = j.data.shop?.currencyCode || moeda
        for (const o of j.data.orders.nodes) {
          if (o.test || !/PAID|REFUNDED/.test(o.displayFinancialStatus || '')) continue
          const g = (o.paymentGatewayNames || []).join(' + ') || 'sem gateway'
          const t = porGateway[g] ||= { pedidos: 0, valor: 0 }
          t.pedidos++; t.valor += Number(o.totalPriceSet?.shopMoney?.amount) || 0
        }
        if (!j.data.orders.pageInfo.hasNextPage) break
        depois = j.data.orders.pageInfo.endCursor
      }
      for (const t of Object.values(porGateway)) t.valor = Math.round(t.valor * 100) / 100
      const data = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.data || '')) ? String(req.query.data) : null
      return res.status(200).json({ mes, plano, moeda, porGateway, ptax: data ? await ptax(data) : null })
    }
    const pedidos = []
    let depois = null
    for (let pagina = 0; pagina < 200; pagina++) {
      const r = await fetch(`https://${loja}/admin/api/${VERSAO}/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': tk },
        body: JSON.stringify({ query: CONSULTA, variables: { q, depois } }),
      })
      const j = await r.json().catch(() => ({}))
      const limitado = (j.errors || []).some(e => e.extensions?.code === 'THROTTLED')
      if (limitado) { await new Promise(ok => setTimeout(ok, 1500)); pagina--; continue }
      if (!r.ok || j.errors) throw new Error(`Erro da Shopify: ${(j.errors || []).map(e => e.message).join('; ') || r.status}`)
      const o = j.data.orders
      pedidos.push(...o.nodes)
      if (!o.pageInfo.hasNextPage) break
      depois = o.pageInfo.endCursor
      // respeita o limite de custo: espera se o balde estiver baixo
      const disp = j.extensions?.cost?.throttleStatus?.currentlyAvailable
      if (disp != null && disp < 400) await new Promise(ok => setTimeout(ok, 1000))
    }
    return res.status(200).json({ faturamento: { mes, ...resumirPedidos(pedidos) } })
  } catch (e) {
    return res.status(502).json({ erro: e.message || String(e) })
  }
}
