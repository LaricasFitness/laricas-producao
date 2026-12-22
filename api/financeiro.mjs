// Vercel Function — Financeiro: lê no Bling os lançamentos que alimentam o DRE. Só leitura no Bling:
// nada de baixa, lançamento ou alteração lá. Quem grava nas tabelas do DRE é o navegador, com as mesmas
// regras da importação por arquivo (substitui o mês, respeita o cadeado). Só administradores.
//
// POST {acao:'bling', fonte, de, ate, cursor, completo}
//   fonte 'caixa'    lançamentos de Caixas e Bancos com data entre de e ate (AAAA-MM-DD)
//   fonte 'pagar'    contas a pagar com competência entre de e ate
//   fonte 'receber'  contas a receber com competência entre de e ate
// Cada chamada trabalha até ~40 s: enquanto não termina devolve {cursor, progresso} e o navegador chama
// de novo com o cursor. No fim devolve {pronto: true, itens}.
//
// Caixa: a lista não traz a categoria, mas filtra por ela; então busca a lista do período e depois a de
// cada categoria. Lançamento que não aparece em nenhuma categoria tem o detalhe lido um a um.
// Contas a pagar/receber: a lista não filtra por competência nem traz competência, categoria e histórico
// (só o detalhe de cada conta). A lista pega as contas com vencimento de 1 mês antes a 3 meses depois do
// período e as emitidas de 1 mês antes até o fim do período (parcelas distantes) e o detalhe fica em bling_contas
// (bling_contas.sql, só a função lê). O detalhe é lido de novo quando o valor ou o vencimento mudam, ou
// com `completo` (para pegar categoria/competência alteradas no Bling). A situação vem sempre da lista.
//
// POST {acao:'pedidos', mes:'AAAA-MM'}  pedidos de venda do mês no Bling (Em aberto + Atendido) por loja, sem os
//   sem loja ("nenhuma"): quantidade, total e total dos produtos. Base do nº de pedidos (embalagem de envio)
//   e da receita de Revenda e Venda direta pelas vendas do Bling. Também lista os pedidos de produto para
//   marketing (lojas Bonificação, Ativação - Premiação, Ativação - Degustação, Marketing e Shopify com voucher de metade ou mais).
// POST {acao:'itens', ids:[...]}  itens (código, quantidade, valor unitário) de até 40 pedidos; `faltam` se o Bling pediu pausa.
// POST {acao:'resumoCaixa', mes}  extrato do Bling do mês (id, data, valor, conta) para conferir o caixa do sistema.
// POST {acao:'pagas', tipo:'pagar'|'receber', de, ate}  contas pagas no período (prova da competência).
// POST {acao:'melhorenvio', mes}  etiquetas do mês no Melhor Envio (API, MELHORENVIO_TOKEN).
// POST {acao:'pagarme', mes}  taxas reais do mês no Pagar.me (recebíveis) e cobranças pagas (API, PAGARME_SECRET_KEY).
// POST {acao:'pagarmeLiquido', de, ate}  líquido (valor − taxas) dos recebíveis criados de `de` até antes de `ate`,
//   e os saques (transferências ao banco) do período.
// POST {acao:'lalamove', mes}  corridas da Lalamove chamadas pelo sistema no mês (lalamove_corridas).
//
// Escopos do app do Bling: Caixas e Bancos, Contas a Pagar, Contas a Receber,
// Categorias - Receitas e Despesas e Contatos (mudar escopo derruba o acesso: reconectar na Expedição).

import { exigirSessao } from './_sessao.mjs'
import { ErroConexao, ErroLimite, banco, tokenBling, bling } from './_bling.mjs'
import { lojas, situacoes } from './expedicao.mjs'
import { lalamove } from './lalamove.mjs'

export const config = { maxDuration: 60 }

const ORIGENS = [/^https:\/\/laricas-producao[\w-]*\.vercel\.app$/, /^http:\/\/localhost(:\d+)?$/]
const FOLGA_MS = 40000   // para de chamar o Bling depois disso e devolve o cursor
const DATA = /^\d{4}-\d{2}-\d{2}$/

const addMes = (ym, n) => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + n, 1)).toISOString().slice(0, 7)
const ultimoDia = ym => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).toISOString().slice(0, 10)
const digitos = s => String(s || '').replace(/\D/g, '') || null
const dataOk = s => (DATA.test(String(s || '')) && !String(s).startsWith('0000')) ? s : null

// Query string do Bling (arrays como chave[]=a&chave[]=b)
function qs(o) {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v)) for (const x of v) p.append(k, x)
    else p.append(k, v)
  }
  return p.toString()
}

// [de, ate] em pedaços de n dias (AAAA-MM-DD)
function janelas(de, ate, n) {
  const out = [], dia = 864e5
  for (let t = Date.parse(de + 'T00:00:00Z'), fim = Date.parse(ate + 'T00:00:00Z'); t <= fim; t += n * dia)
    out.push([new Date(t).toISOString().slice(0, 10), new Date(Math.min(t + (n - 1) * dia, fim)).toISOString().slice(0, 10)])
  return out
}

let CATS = null, CATS_EM = 0
async function categorias(tk) {
  if (CATS && Date.now() - CATS_EM < 600e3) return CATS
  const lista = []
  for (let pg = 1; pg < 50; pg++) {
    const d = (await bling(tk, `/categorias/receitas-despesas?${qs({ pagina: pg, limite: 100, tipo: 0, situacao: 0 })}`))?.data || []
    for (const c of d) lista.push({ id: c.id, pai: c.idCategoriaPai || 0, descricao: (c.descricao || '').trim() })
    if (d.length < 100) break
  }
  // ordem fixa: categoria pai antes das filhas, e por id. Na leitura do caixa por categoria, a última que lista o
  // lançamento é a que fica: assim vale sempre a mais específica, e o resultado não muda de uma busca para outra.
  const porId = Object.fromEntries(lista.map(c => [c.id, c]))
  const nivel = c => { let n = 0; for (let x = c; x?.pai && n < 10; x = porId[x.pai]) n++; return n }
  lista.sort((a, b) => nivel(a) - nivel(b) || a.id - b.id)
  CATS = lista; CATS_EM = Date.now()
  return lista
}

// ───────────── Caixas e Bancos ─────────────

function baseCaixa(l) {
  return {
    id_bling: String(l.id), data: l.data, credito: String(l.debCred || '').toUpperCase() === 'C',
    valor: Math.abs(Number(l.valor) || 0), nome: (l.contato?.nome || '').trim(), cnpj: digitos(l.contato?.cnpj),
    // "Histórico" do extrato = observações; a "descricao" da API repete o nome da categoria
    historico: (l.observacoes || '').trim(), banco: (l.contaFinanceira?.descricao || '').trim(),
    categoria: null,
  }
}

async function passoCaixa(tk, c, de, ate, fim) {
  const base = { pagina: undefined, dataInicial: de, dataFinal: ate, situacao: 'R' }
  while (Date.now() < fim) {
    if (c.fase === 'lista') {
      // janelas de 7 dias: o Bling não ordena a lista de forma fixa e um lançamento novo no meio da leitura empurra
      // os outros de página; com poucas páginas por janela, nada escapa entre uma página e outra
      c.jan ||= janelas(de, ate, 7); c.j ||= 0
      const [jDe, jAte] = c.jan[c.j]
      const d = (await bling(tk, `/caixas?${qs({ ...base, dataInicial: jDe, dataFinal: jAte, pagina: c.pg })}`))?.data || []
      const novos = d.filter(l => !c.itens[l.id])
      for (const l of novos) if (l.data >= de && l.data <= ate) c.itens[l.id] = baseCaixa(l)
      c.tam = Math.max(c.tam, d.length)
      // página curta, vazia ou repetida (nenhum lançamento novo) = fim da janela
      if (novos.length && d.length >= c.tam) { c.pg++; continue }
      if (++c.j < c.jan.length) { c.pg = 1; continue }
      if (!Object.keys(c.itens).length) { c.fase = 'fim'; break }
      c.cats = (await categorias(tk)).map(x => [x.id, x.descricao]); c.ci = 0; c.pg = 1; c.fase = 'cats'
    } else if (c.fase === 'cats') {
      if (c.ci >= c.cats.length) { c.resto = Object.keys(c.itens).filter(id => c.itens[id].categoria === null); c.ri = 0; c.fase = 'resto'; continue }
      const [idCat, nomeCat] = c.cats[c.ci]
      const d = (await bling(tk, `/caixas?${qs({ ...base, pagina: c.pg, 'idsCategorias[]': [idCat] })}`))?.data || []
      for (const l of d) {
        if (!(l.data >= de && l.data <= ate)) continue
        if (!c.itens[l.id]) c.itens[l.id] = baseCaixa(l)
        c.itens[l.id].categoria = nomeCat
      }
      if (d.length < c.tam || c.pg >= 50) { c.ci++; c.pg = 1 } else c.pg++
    } else if (c.fase === 'resto') {
      if (c.ri >= c.resto.length) { c.fase = 'fim'; break }
      const id = c.resto[c.ri++]
      const j = await bling(tk, `/caixas/${id}`)
      const d = j?.data || j || {}
      if (d.situacao && d.situacao !== 'R') { delete c.itens[id]; continue }
      c.itens[id].categoria = (d.categoria?.descricao || '').trim()
        || (d.saldo === 'S' ? 'Ajuste de saldo' : d.transferencia === 'S' ? 'Transferências' : '')
    } else break
  }
  const feito = c.fase === 'lista' ? 0 : c.fase === 'cats' ? c.ci : c.fase === 'resto' ? c.ri : 1
  const total = c.fase === 'cats' ? c.cats.length : c.fase === 'resto' ? c.resto.length : 1
  const texto = c.fase === 'lista' ? `lendo o extrato (semana ${(c.j || 0) + 1} de ${c.jan?.length || '…'})`
    : c.fase === 'cats' ? `categorias ${c.ci} de ${c.cats.length}`
    : c.fase === 'resto' ? `lançamentos sem categoria ${c.ri} de ${c.resto.length}` : 'pronto'
  return { feito, total, texto }
}

// ───────────── Contas a pagar e a receber ─────────────

function linhaCache(fonte, d) {
  return {
    id_bling: String(d.id), tipo: fonte, situacao: Number(d.situacao) || null,
    vencimento: dataOk(d.vencimento), valor: Number(d.valor) || 0,
    competencia: dataOk(d.competencia) || dataOk(d.dataEmissao) || dataOk(d.vencimento),
    categoria_id: d.categoria?.id || null, contato_id: d.contato?.id || null,
    contato_nome: (d.contato?.nome || '').trim() || null, contato_doc: digitos(d.contato?.numeroDocumento),
    historico: (d.historico || '').trim(), origem_id: d.origem?.id ? String(d.origem.id) : null,
    detalhe_em: new Date().toISOString(),
  }
}

async function passoContas(tk, db, fonte, c, de, ate, completo, fim) {
  // Duas listas: por vencimento (1 mês antes a 3 depois) e por emissão (1 mês antes até o fim do período).
  // A de emissão pega as parcelas de vencimento distante (venda parcelada: todas emitidas no mesmo dia).
  const ini = `${addMes(de.slice(0, 7), -1)}-01`
  // cada lista lida mês a mês: poucas páginas por consulta, para nada escapar se o Bling reordenar no meio da leitura
  const porMes = (a, b, tipo) => {
    const out = []
    for (let m = a.slice(0, 7); m <= b.slice(0, 7); m = addMes(m, 1)) {
      const i = `${m}-01` < a ? a : `${m}-01`, f = ultimoDia(m) > b ? b : ultimoDia(m)
      out.push([i, f, tipo])
    }
    return out
  }
  const filtros = [...porMes(ini, ultimoDia(addMes(ate.slice(0, 7), 3)), 'V'), ...porMes(ini, ate, 'E')]
  let novos = []
  const gravar = async () => {
    if (!novos.length) return
    const { error } = await db.from('bling_contas').upsert(novos, { onConflict: 'id_bling' })
    if (error) throw new Error('Não consegui guardar o detalhe das contas (aplicou o bling_contas.sql?): ' + error.message)
    novos = []
  }
  try {
    while (Date.now() < fim) {
      if (c.fase === 'lista') {
        const [fIni, fFim, tipo] = filtros[c.f || 0]
        const q = fonte === 'receber'
          ? { pagina: c.pg, limite: 100, tipoFiltroData: tipo, dataInicial: fIni, dataFinal: fFim }
          : tipo === 'V' ? { pagina: c.pg, limite: 100, dataVencimentoInicial: fIni, dataVencimentoFinal: fFim }
          : { pagina: c.pg, limite: 100, dataEmissaoInicial: fIni, dataEmissaoFinal: fFim }
        const d = (await bling(tk, `/contas/${fonte}?${qs(q)}`))?.data || []
        const vistos = new Set(c.lista.map(x => x[0]))
        for (const x of d) if (!vistos.has(String(x.id))) c.lista.push([String(x.id), Number(x.situacao) || null, dataOk(x.vencimento), Number(x.valor) || 0])
        // página curta ou igual à anterior = fim desta lista; depois da última, vai para o cache
        const repetida = d.length && String(d[0].id) === c.prim
        c.prim = d.length ? String(d[0].id) : null
        if (d.length < 100 || repetida) {
          c.f = (c.f || 0) + 1; c.pg = 1; c.prim = null
          if (c.f >= filtros.length) c.fase = 'cache'
        } else c.pg++
      } else if (c.fase === 'cache') {
        const ids = c.lista.map(x => x[0]), cache = {}
        for (let i = 0; i < ids.length; i += 300) {
          const { data, error } = await db.from('bling_contas').select('id_bling, vencimento, valor').in('id_bling', ids.slice(i, i + 300))
          if (error) throw new Error('Tabela bling_contas não encontrada: aplique o bling_contas.sql no Supabase. (' + error.message + ')')
          for (const r of data || []) cache[r.id_bling] = r
        }
        c.pend = c.lista.filter(([id, , venc, valor]) => completo || !cache[id] || cache[id].vencimento !== venc
          || Math.abs(Number(cache[id].valor) - valor) > 0.004).map(x => x[0])
        c.pi = 0; c.fase = 'detalhe'
      } else if (c.fase === 'detalhe') {
        if (c.pi >= c.pend.length) { await gravar(); c.fase = 'contatos'; continue }
        const id = c.pend[c.pi]
        try {
          const d = (await bling(tk, `/contas/${fonte}/${id}`))?.data
          if (d) novos.push(linhaCache(fonte, d))
        } catch (e) {
          if (e instanceof ErroConexao) throw e
          if (!/não encontrad|not found|404/i.test(e.message)) throw e   // conta apagada entre a lista e o detalhe
        }
        c.pi++
        if (novos.length >= 25) await gravar()
      } else if (c.fase === 'contatos') {
        // contas a pagar trazem só o id do fornecedor: busca os nomes em lote
        if (!c.contatos) {
          const ids = c.lista.map(x => x[0]), falta = new Set()
          for (let i = 0; i < ids.length; i += 300) {
            const { data } = await db.from('bling_contas').select('contato_id').in('id_bling', ids.slice(i, i + 300))
              .not('contato_id', 'is', null).is('contato_nome', null)
            for (const r of data || []) falta.add(String(r.contato_id))
          }
          c.contatos = [...falta]
        }
        if (!c.contatos.length) { c.fase = 'fim'; break }
        const lote = c.contatos.splice(0, 100)
        const d = (await bling(tk, `/contatos?${qs({ pagina: 1, limite: 100, 'idsContatos[]': lote })}`))?.data || []
        for (const x of d) {
          const { error } = await db.from('bling_contas')
            .update({ contato_nome: (x.nome || '').trim() || '(sem nome)', contato_doc: digitos(x.numeroDocumento) })
            .eq('contato_id', x.id).is('contato_nome', null)
          if (error) throw new Error(error.message)
        }
      } else break
    }
  } finally { await gravar() }

  const total = c.fase === 'detalhe' ? c.pend.length : 1
  const feito = c.fase === 'detalhe' ? c.pi : c.fase === 'fim' ? 1 : 0
  const texto = c.fase === 'lista' ? `lista de contas (${Math.min((c.f || 0) + 1, filtros.length)} de ${filtros.length})`
    : c.fase === 'detalhe' ? `detalhe das contas ${c.pi} de ${c.pend.length}`
    : c.fase === 'contatos' ? 'nomes dos fornecedores' : 'pronto'
  return { feito, total, texto }
}

// Contas do período, com a situação da lista e o detalhe guardado
async function itensContas(tk, db, fonte, c, de, ate) {
  const sit = Object.fromEntries(c.lista.map(([id, s, venc, valor]) => [id, { s, venc, valor }]))
  const ids = Object.keys(sit), cats = Object.fromEntries((await categorias(tk)).map(x => [String(x.id), x.descricao]))
  const itens = []
  for (let i = 0; i < ids.length; i += 300) {
    const { data, error } = await db.from('bling_contas').select('*').in('id_bling', ids.slice(i, i + 300))
      .gte('competencia', de).lte('competencia', ate)
    if (error) throw new Error(error.message)
    for (const r of data || []) {
      const l = sit[r.id_bling]
      itens.push({
        id_bling: r.id_bling, competencia: r.competencia, vencimento: l.venc, valor: l.valor, situacao: l.s,
        categoria: r.categoria_id ? (cats[String(r.categoria_id)] ?? '') : '',
        nome: r.contato_nome || '', cnpj: r.contato_doc || null, historico: r.historico || '', origem_id: r.origem_id,
      })
    }
  }
  return itens
}

// ───────────── Pedidos do mês ─────────────
async function pedidosDoMes(tk, mes, cardapio = false) {
  const sit = await situacoes(tk), nomes = await lojas(tk)
  const q0 = { limite: 100, dataInicial: mes + '-01', dataFinal: ultimoDia(mes), 'idsSituacoes[]': [sit.aberto, sit.atendido] }
  const porLoja = {}, vistos = new Set(), marketing = []
  for (let pg = 1; pg <= 80; pg++) {
    const d = (await bling(tk, `/pedidos/vendas?${qs({ ...q0, pagina: pg })}`))?.data || []
    let novos = 0
    for (const p of d) {
      if (vistos.has(p.id)) continue
      vistos.add(p.id); novos++
      const id = p.loja?.id || 0
      if (!id) continue                              // loja "nenhuma": fora da contagem
      const l = porLoja[id] ||= { lojaId: id, nome: nomes[id] || String(id), pedidos: 0, total: 0, totalProdutos: 0 }
      l.pedidos++; l.total += Number(p.total) || 0; l.totalProdutos += Number(p.totalProdutos) || 0
      // Clube e Mercado Livre: os números dos pedidos, para ler o detalhe (frete, desconto, comissão do ML) na ação 'itens'
      if (LOJAS_DETALHE.test(l.nome) || (cardapio && LOJAS_CARDAPIO.test(l.nome))) (l.ids ||= []).push(p.id)
      // produto que saiu sem venda: lojas de marketing e pedidos da Shopify pagos com voucher
      const tipo = LOJAS_MKT.find(([re]) => re.test(l.nome))?.[1]
        || ((/shopify/i.test(l.nome) || /^\d{10,}$/.test(p.numeroLoja || '')) && (Number(p.totalProdutos) || 0) > 0
          && (Number(p.total) || 0) <= VOUCHER_MIN * Number(p.totalProdutos) ? 'voucher' : null)
      if (tipo) marketing.push({ id: p.id, numero: p.numero, tipo, loja: l.nome })
    }
    if (d.length < 100 || !novos) break
  }
  const lista = Object.values(porLoja).map(l => ({ ...l, total: Math.round(l.total * 100) / 100, totalProdutos: Math.round(l.totalProdutos * 100) / 100 }))
    .sort((a, b) => b.pedidos - a.pedidos)
  return { mes, lojas: lista, pedidos: lista.reduce((t, l) => t + l.pedidos, 0), lidos: vistos.size, marketing }
}

// ───────────── Melhor Envio (só leitura): etiquetas do mês, para os fretes por competência ─────────────
async function enviosMelhorEnvio(mes) {
  const envios = []
  for (let pg = 1; pg <= 50; pg++) {
    const r = await fetch(`https://www.melhorenvio.com.br/api/v2/me/orders?page=${pg}`, {
      headers: { Authorization: `Bearer ${process.env.MELHORENVIO_TOKEN}`, Accept: 'application/json', 'User-Agent': 'Laricas Producao (financeiro)' } })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(`Melhor Envio: ${j.message || r.status}`)
    const d = j.data || []
    for (const o of d) {
      const data = String(o.created_at || '').slice(0, 10)
      if (data.slice(0, 7) !== mes) continue
      envios.push({ codigo: o.protocol || o.id, data, status: o.status, preco: Number(o.price) || 0,
        transportadora: o.service?.company?.name || '', servico: o.service?.name || '', cidade: o.to?.city || '' })
    }
    // a lista vem da mais nova para a mais antiga: parou de ter envio do mês ou acabou
    const maisAntigo = d.map(o => String(o.created_at || '').slice(0, 7)).sort()[0]
    if (!d.length || pg >= (j.last_page || 1) || (maisAntigo && maisAntigo < mes)) break
  }
  return { mes, envios }
}

// ───────────── Pagar.me (só leitura): taxas reais do mês ─────────────
// Recebíveis (GET /core/v5/payables) criados no mês: fee + anticipation_fee + fraud_coverage_fee (centavos).
// Cobranças pagas do mês (GET /core/v5/charges): bandeira e parcelas, para a estimativa pela tabela (src/lib/pagarme.js).
// Autenticação: Basic com a chave secreta (sk_...) como usuário e senha vazia. Variável PAGARME_SECRET_KEY na Vercel.
async function pagarme(caminho) {
  const r = await fetch(`https://api.pagar.me/core/v5/${caminho}`, {
    headers: { Authorization: 'Basic ' + Buffer.from(`${process.env.PAGARME_SECRET_KEY}:`).toString('base64'), Accept: 'application/json' } })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(`Pagar.me: ${j.message || r.status}${r.status === 401 ? ' (confira a PAGARME_SECRET_KEY na Vercel)' : ''}`)
  return j
}
async function mercadopago(caminho, { method = 'GET', body, texto = false } = {}) {
  const r = await fetch(`https://api.mercadopago.com/${caminho}`, { method,
    headers: { Authorization: `Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}`, Accept: texto ? 'text/csv' : 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined })
  if (texto && r.ok) return r.text()
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(`Mercado Pago: ${j.message || j.error || r.status}${r.status === 401 ? ' (confira o MERCADOPAGO_ACCESS_TOKEN na Vercel)' : ''}`)
  return j
}
// Relatório de liberações do Mercado Pago (o extrato do saldo disponível): cria, lista e lê. O relatório é gerado
// pelo Mercado Pago em segundo plano; quem chama cria, espera e lê. Só leitura de dinheiro: nada é movimentado.
async function liberacoesMP(passo, de, ate, arquivo) {
  if (passo === 'config') {
    try { return { config: await mercadopago('v1/account/release_report/config') } } catch (e) { return { erroConfig: e.message } }
  }
  if (passo === 'configurar') {
    const cfg = { file_name_prefix: 'larc-liberacoes', include_withdrawal_at_end: false, display_timezone: 'GMT-03', separator: ';', report_translation: 'en', frequency: { hour: 0, type: 'monthly', value: 1 },
      columns: ['DATE', 'SOURCE_ID', 'EXTERNAL_REFERENCE', 'RECORD_TYPE', 'DESCRIPTION', 'NET_CREDIT_AMOUNT', 'NET_DEBIT_AMOUNT', 'GROSS_AMOUNT', 'MP_FEE_AMOUNT', 'PAYMENT_METHOD_TYPE', 'TRANSACTION_TYPE', 'BALANCE_AMOUNT'].map(key => ({ key })) }
    try { return { config: await mercadopago('v1/account/release_report/config', { method: 'POST', body: cfg }) } }
    catch (e) { return { config: await mercadopago('v1/account/release_report/config', { method: 'PUT', body: cfg }) } }
  }
  if (passo === 'criar') return mercadopago('v1/account/release_report', { method: 'POST', body: { begin_date: `${de}T03:00:00Z`, end_date: `${ate}T02:59:59Z` } })
  if (passo === 'listar') {
    const j = await mercadopago('v1/account/release_report/list')
    return { lista: (Array.isArray(j) ? j : []).slice(0, 15).map(x => ({ arquivo: x.file_name, de: x.begin_date, ate: x.end_date, criado: x.date_created, status: x.status })) }
  }
  if (passo === 'ler') {
    if (!/^[\w.-]+\.csv$/.test(arquivo || '')) throw new Error('Arquivo inválido')
    const csv = await mercadopago(`v1/account/release_report/${arquivo}`, { texto: true })
    const linhas = csv.split(/\r?\n/).filter(l => l.trim())
    const sep = (linhas[0].match(/;/g) || []).length >= (linhas[0].match(/,/g) || []).length ? ';' : ','
    const cab = linhas[0].split(sep).map(s => s.replace(/"/g, '').trim())
    const idx = k => cab.indexOf(k), num = s => Number(String(s || '0').replace(/"/g, '')) || 0
    const grupos = {}, saldos = [], porAprovacao = {}
    for (const l of linhas.slice(1)) {
      const c = l.split(sep).map(s => s.replace(/"/g, '').trim())
      const tipo = c[idx('RECORD_TYPE')] || '?', desc = c[idx('DESCRIPTION')] || '?'
      const k = `${tipo}|${desc}`, g = grupos[k] = grupos[k] || { n: 0, credito: 0, debito: 0 }
      g.n++; g.credito += num(c[idx('NET_CREDIT_AMOUNT')]); g.debito += num(c[idx('NET_DEBIT_AMOUNT')])
      // vendas liberadas por mês de aprovação e origem: vendido num mês e liberado em outro = estava a liberar
      if (desc === 'payment') {
        const ka = `${(c[idx('TRANSACTION_APPROVAL_DATE')] || '').slice(0, 7) || '?'}|${c[idx('BUSINESS_UNIT')] || '?'}|${c[idx('SUB_UNIT')] || '?'}|${c[idx('PAYMENT_METHOD_TYPE')] || '?'}`
        const a = porAprovacao[ka] = porAprovacao[ka] || { n: 0, liquido: 0, bruto: 0 }
        a.n++; a.liquido += num(c[idx('NET_CREDIT_AMOUNT')]) - num(c[idx('NET_DEBIT_AMOUNT')]); a.bruto += num(c[idx('GROSS_AMOUNT')])
      }
      if (idx('BALANCE_AMOUNT') >= 0) saldos.push({ data: c[idx('DATE')], saldo: num(c[idx('BALANCE_AMOUNT')]), tipo, desc, valor: num(c[idx('NET_CREDIT_AMOUNT')]) - num(c[idx('NET_DEBIT_AMOUNT')]) })
    }
    for (const g of Object.values(grupos)) { g.credito = Math.round(g.credito * 100) / 100; g.debito = Math.round(g.debito * 100) / 100 }
    for (const a of Object.values(porAprovacao)) { a.liquido = Math.round(a.liquido * 100) / 100; a.bruto = Math.round(a.bruto * 100) / 100 }
    // 1ª linha sem descrição = saldo inicial; linha final sem descrição = total. Saldo final = inicial + movimentos
    const movs = saldos.filter(s => s.desc && s.desc !== '?')
    const inicial = saldos[0] && (!saldos[0].desc || saldos[0].desc === '?') ? saldos[0].valor : 0
    const final = Math.round((inicial + movs.reduce((t, s) => t + s.valor, 0)) * 100) / 100
    const saques = movs.filter(s => /^(payout|withdraw)/i.test(s.desc)).map(s => ({ data: s.data, valor: s.valor }))
    return { cabecalho: cab, linhas: linhas.length - 1, grupos, porAprovacao, inicial, final, saques }
  }
  throw new Error('Passo inválido')
}
// Diagnóstico do Mercado Pago num período [de, ate): conta, saldo de hoje, pagamentos (por status e meio, com
// o líquido recebido) e relatórios de liberação já existentes. Só contagens e totais, nada de dados de clientes.
async function diagMercadoPago(de, ate) {
  const out = {}
  const tenta = async (k, fn) => { try { out[k] = await fn() } catch (e) { out[k] = { erro: e.message } } }
  let uid = null
  await tenta('conta', async () => { const u = await mercadopago('users/me'); uid = u.id; return { id: u.id, site: u.site_id } })
  if (uid) await tenta('saldo', async () => {
    const b = await mercadopago(`users/${uid}/mercadopago_account/balance`)
    return { disponivel: b.available_balance, indisponivel: b.unavailable_balance, total: b.total_amount, campos: Object.keys(b) }
  })
  await tenta('pagamentos', async () => {
    const porGrupo = {}, vistos = new Set()
    let n = 0, total = null
    // a paginação por offset repete itens entre páginas: lê em janelas de 1 dia e descarta ids já vistos
    const dia = (s, k) => new Date(Date.parse(s + 'T12:00:00Z') + k * 864e5).toISOString().slice(0, 10)
    for (let d0 = de; d0 < ate; d0 = dia(d0, 1)) for (let off = 0; off < 2000; off += 50) {
      const q = new URLSearchParams({ range: 'date_created', begin_date: `${d0}T00:00:00.000-03:00`, end_date: `${dia(d0, 1)}T00:00:00.000-03:00`, sort: 'id', criteria: 'asc', limit: '50', offset: String(off) })
      const j = await mercadopago(`v1/payments/search?${q}`), r = j.results || []
      total = (total || 0) + (off === 0 ? (j.paging?.total || 0) : 0)
      for (const p of r) {
        if (vistos.has(p.id)) continue
        vistos.add(p.id)
        const k = `${p.status}|${p.payment_type_id}|${p.operation_type}`
        const g = porGrupo[k] = porGrupo[k] || { n: 0, bruto: 0, liquido: 0, liberado: 0 }
        g.n++; g.bruto += +p.transaction_amount || 0; g.liquido += +(p.transaction_details?.net_received_amount) || 0
        if (p.money_release_status === 'released') g.liberado += +(p.transaction_details?.net_received_amount) || 0
      }
      if (r.length < 50 || off + 50 >= (j.paging?.total || 0)) break
      
    }
    for (const g of Object.values(porGrupo)) for (const c of ['bruto', 'liquido', 'liberado']) g[c] = Math.round(g[c] * 100) / 100
    return { n: vistos.size, total, porGrupo }
  })
  await tenta('relatoriosLiberacao', async () => { const j = await mercadopago('v1/account/release_report/list'); return (Array.isArray(j) ? j : []).slice(0, 5).map(x => ({ arquivo: x.file_name, de: x.begin_date, ate: x.end_date })) })
  return out
}
async function taxasPagarme(mes) {
  const [a, m] = mes.split('-').map(Number)
  const de = `${mes}-01`, ate = new Date(Date.UTC(a, m, 1)).toISOString().slice(0, 10)
  const taxa = { fee: 0, anticipation_fee: 0, fraud_coverage_fee: 0 }, porTipo = {}
  const cobrancasComTaxa = new Set()
  // página seguinte pelo forward_cursor; sem cursor mas com paging.next, pela página (paginação antiga)
  let cursor = '', pagina = 1, paginas = 0, vistos = new Set()
  do {
    const q = new URLSearchParams({ created_since: de, created_until: ate, size: '1000' })
    if (cursor) q.set('forward_cursor', cursor); else if (pagina > 1) q.set('page', String(pagina))
    const j = await pagarme(`payables?${q}`)
    const novos = (j.data || []).filter(p => !vistos.has(String(p.id)))
    novos.forEach(p => vistos.add(String(p.id)))
    j.data = novos
    for (const p of j.data || []) {
      for (const k of Object.keys(taxa)) taxa[k] += Number(p[k]) || 0
      const t = porTipo[p.type || 'outro'] ||= { n: 0, valor: 0 }
      t.n++; t.valor += Number(p.amount) || 0
      if (p.charge_id) cobrancasComTaxa.add(p.charge_id)
    }
    const prox = j.paging?.forward_cursor || ''
    const temMais = novos.length && (prox ? prox !== cursor : !!j.paging?.next)
    if (prox) cursor = prox; else pagina++
    if (!temMais) break
  } while (++paginas < 50)
  const cobrancas = []
  for (let page = 1; page <= 50; page++) {
    const j = await pagarme(`charges?${new URLSearchParams({ status: 'paid', created_since: de, created_until: ate, page: String(page), size: '100' })}`)
    for (const c of j.data || []) {
      const data = String(c.paid_at || c.created_at || '').slice(0, 10)
      cobrancas.push({ id: c.id, data, metodo: c.payment_method, bandeira: c.last_transaction?.card?.brand || '',
        parcelas: Number(c.last_transaction?.installments) || 1, valor: (Number(c.paid_amount ?? c.amount) || 0) / 100,
        reembolsado: (Number(c.canceled_amount) || 0) / 100 })
    }
    // a Pagar.me pode devolver menos que o size pedido (máx. 30 por página): segue enquanto houver próxima
    if (!(j.data || []).length || !j.paging?.next) break
  }
  const centavos = v => Math.round(v) / 100
  return { mes, taxa: { fee: centavos(taxa.fee), anticipation_fee: centavos(taxa.anticipation_fee), fraud_coverage_fee: centavos(taxa.fraud_coverage_fee) },
    total: centavos(taxa.fee + taxa.anticipation_fee + taxa.fraud_coverage_fee), porTipo: Object.fromEntries(Object.entries(porTipo).map(([k, v]) => [k, { n: v.n, valor: centavos(v.valor) }])),
    cobrancasComTaxa: cobrancasComTaxa.size, cobrancas }
}

// Líquido dos recebíveis criados num período (de 00:00 até antes de `ate`): amount − taxas, em reais. Prova da
// competência: variação do a receber no Pagar.me = líquido criado no mês − o que caiu no banco no mês.
async function liquidoPagarme(de, ate) {
  let cursor = '', pagina = 1, paginas = 0, liquido = 0, n = 0
  const vistos = new Set(), recebedores = new Set()
  do {
    const q = new URLSearchParams({ created_since: de, created_until: ate, size: '1000' })
    if (cursor) q.set('forward_cursor', cursor); else if (pagina > 1) q.set('page', String(pagina))
    const j = await pagarme(`payables?${q}`)
    const novos = (j.data || []).filter(p => !vistos.has(String(p.id)))
    for (const p of novos) {
      vistos.add(String(p.id)); n++
      if (p.recipient_id) recebedores.add(String(p.recipient_id))
      liquido += (Number(p.amount) || 0) - (Number(p.fee) || 0) - (Number(p.anticipation_fee) || 0) - (Number(p.fraud_coverage_fee) || 0)
    }
    const prox = j.paging?.forward_cursor || ''
    const temMais = novos.length && (prox ? prox !== cursor : !!j.paging?.next)
    if (prox) cursor = prox; else pagina++
    if (!temMais) break
  } while (++paginas < 50)
  return { de, ate, recebiveis: n, liquido: Math.round(liquido) / 100, recebedores: [...recebedores] }
}

// Extrato do saldo do Pagar.me (balance/operations) num período: total por tipo de movimento. "transfer" = TED
// automática de segunda para o banco; "external_settlement" = crédito que não vem das nossas cobranças (o clube,
// cobrado pela Rits, que usa o Pagar.me); "payable" = recebível nosso que ficou disponível.
async function extratoPagarme(de, ate, recebedor) {
  const porTipo = {}, transferencias = []
  for (let pagina = 1; pagina <= 60; pagina++) {
    const q = new URLSearchParams({ page: String(pagina), size: '100' })
    if (recebedor) q.set('recipient_id', recebedor)
    const d = (await pagarme(`balance/operations?${q}`)).data || []
    for (const o of d) {
      const data = String(o.created_at || '').slice(0, 10)
      if (data < de || data >= ate) continue
      const t = o.type || '?', v = (Number(o.amount) || 0) / 100, f = (Number(o.fee) || 0) / 100
      porTipo[t] = porTipo[t] || { n: 0, valor: 0, taxa: 0 }
      porTipo[t].n++; porTipo[t].valor += v; porTipo[t].taxa += f
      if (t === 'transfer') transferencias.push({ data, valor: v, taxa: f })
    }
    if (d.length < 100 || d.every(o => String(o.created_at || '').slice(0, 10) < de)) break
  }
  for (const t of Object.values(porTipo)) { t.valor = Math.round(t.valor * 100) / 100; t.taxa = Math.round(t.taxa * 100) / 100 }
  return { porTipo, transferencias }
}

// Saques (transferências para o banco) criados num período, de todos os recebedores da conta. É o que sai do
// saldo do Pagar.me, independente de como a TED foi lançada no Bling.
async function saquesPagarme(de, ate, recebedores) {
  let ids = recebedores || []
  if (!ids.length) ids = ((await pagarme('recipients?size=100')).data || []).map(r => r.id)
  const lista = []
  for (const id of ids) {
    // saques ao banco ficam em /withdrawals (as /transfers são entre recebedores e voltam vazias). O filtro de
    // data não é confiável: lê as páginas e filtra aqui
    for (let pagina = 1; pagina <= 20; pagina++) {
      const q = new URLSearchParams({ page: String(pagina), size: '100' })
      const d = (await pagarme(`recipients/${id}/withdrawals?${q}`)).data || []
      for (const t of d) {
        const data = String(t.created_at || '').slice(0, 10)
        if (data >= de && data < ate) lista.push({ data, valor: (Number(t.amount) || 0) / 100, taxa: (Number(t.fee) || 0) / 100, status: t.status || null })
      }
      if (d.length < 100 || d.every(t => String(t.created_at || '').slice(0, 10) < de)) break
    }
  }
  const validos = lista.filter(t => !/fail|cancel/i.test(t.status || ''))
  return { saques: Math.round(validos.reduce((s, t) => s + t.valor, 0) * 100) / 100, lista }
}

// Lojas do Bling cujos pedidos são produto para marketing (o nome da loja decide)
const LOJAS_MKT = [[/bonifica/i, 'bonificacao'], [/premia/i, 'premiacao'], [/degusta/i, 'degustacao'], [/marketing/i, 'marketing']]
// Shopify: pedido em que o cliente pagou no máximo metade dos produtos (voucher de influenciador/presente).
// A parte paga pelo voucher sai do CMV; cupom comum (10%, 20%) continua desconto de venda.
const VOUCHER_MIN = 0.5
// Lojas cuja receita da DRE sai do detalhe de cada pedido (src/lib/canaisBling.js)
const LOJAS_DETALHE = /clube|mercado ?livre/i
// Com {cardapio:true} na ação 'pedidos', também os números dos pedidos de Revenda e Venda Direta (engenharia de cardápio)
const LOJAS_CARDAPIO = /^revenda|laricas experience|^venda direta/i

// Itens (código e quantidade) de até 40 pedidos. Limite do Bling no meio: devolve o que leu e os que faltam.
async function itensDosPedidos(tk, ids) {
  const pedidos = []
  for (let i = 0; i < ids.length; i++) {
    try {
      const d = (await bling(tk, `/pedidos/vendas/${ids[i]}`))?.data
      pedidos.push({ id: ids[i], itens: (d?.itens || []).map(it => ({ codigo: it.codigo || '', descricao: it.descricao || '', quantidade: Number(it.quantidade) || 0, valor: Number(it.valor) || 0 })),
        totalProdutos: Number(d?.totalProdutos) || 0, total: Number(d?.total) || 0, frete: Number(d?.transporte?.frete) || 0,
        data: d?.data || '', outras: Number(d?.outrasDespesas) || 0,
        // marketplace (Mercado Livre): comissão e frete que o ML cobra da loja
        comissao: Number(d?.taxas?.taxaComissao) || 0, custoFrete: Number(d?.taxas?.custoFrete) || 0 })
    } catch (e) {
      if (e instanceof ErroLimite) return { pedidos, faltam: ids.slice(i) }
      throw e
    }
  }
  return { pedidos, faltam: [] }
}

// ───────────── Rota ─────────────

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não permitido' })
    if (!(await exigirSessao(req, res, { admin: true }))) return
    const origem = req.headers.origin || (req.headers.referer ? new URL(req.headers.referer).origin : '')
    if (!ORIGENS.some(r => r.test(origem))) return res.status(403).json({ erro: 'Origem não autorizada' })

    const { acao, fonte, de, ate, completo } = req.body || {}
    if (acao === 'pedidos') {
      const mes = String(req.body.mes || '')
      if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ erro: 'Mês inválido' })
      const db = banco(), tk = await tokenBling(db)
      return res.status(200).json(await pedidosDoMes(tk, mes, !!req.body.cardapio))
    }
    if (acao === 'itens') {
      const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(String).filter(x => /^\d+$/.test(x)).slice(0, 40)
      const db = banco(), tk = await tokenBling(db)
      return res.status(200).json(await itensDosPedidos(tk, ids))
    }
    if (acao === 'resumoCaixa') {
      // extrato do Bling de um mês (só a lista: id, data, valor, entrada/saída, conta) para conferir com o sistema
      const mes = String(req.body.mes || '')
      if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ erro: 'Mês inválido' })
      const db = banco(), tk = await tokenBling(db)
      const de = `${mes}-01`, ate = ultimoDia(mes), itens = {}
      try {
        for (const [jDe, jAte] of janelas(de, ate, 7)) for (let pg = 1; pg <= 30; pg++) {
          const d = (await bling(tk, `/caixas?${qs({ pagina: pg, dataInicial: jDe, dataFinal: jAte, situacao: 'R' })}`))?.data || []
          const novos = d.filter(l => !itens[l.id])
          for (const l of novos) if (l.data >= de && l.data <= ate) { const b = baseCaixa(l); itens[b.id_bling] = { id: b.id_bling, data: b.data, valor: b.valor, credito: b.credito, banco: b.banco, nome: b.nome } }
          if (!novos.length) break
        }
      } catch (e) {
        if (e instanceof ErroLimite) return res.status(200).json({ mes, pausa: true })
        throw e
      }
      return res.status(200).json({ mes, lancamentos: Object.values(itens) })
    }
    if (acao === 'lalamove') {
      // corridas chamadas pelo sistema (Expedição › baixa), em produção, no mês (horário de Brasília)
      const mes = String(req.body.mes || '')
      if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ erro: 'Mês inválido' })
      const prox = new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5, 7), 1)).toISOString().slice(0, 7)
      const { data, error } = await banco().from('lalamove_corridas').select('order_id, status, preco, criado_em, rota_label')
        .eq('ambiente', 'producao').gte('criado_em', `${mes}-01T03:00:00Z`).lt('criado_em', `${prox}-01T03:00:00Z`)
      if (error) throw error
      // valor final cobrado (com ajustes e paradas extras) e situação de cada corrida, direto da Lalamove
      const corridas = data || [], db = banco()
      for (let i = 0; i < corridas.length; i += 5) {
        await Promise.all(corridas.slice(i, i + 5).map(async c => {
          if (!/^\d+$/.test(c.order_id || '')) return
          try {
            const o = await lalamove('GET', `/v3/orders/${c.order_id}`)
            const preco = Number(o.priceBreakdown?.total ?? 0) || null
            c.status = o.status || c.status; if (preco) { c.preco = preco; c.final = true }
            await db.from('lalamove_corridas').update({ status: c.status, ...(preco ? { preco } : {}) }).eq('order_id', c.order_id)
          } catch { /* fica o que está gravado */ }
        }))
      }
      return res.status(200).json({ mes, corridas })
    }
    if (acao === 'melhorenvio') {
      const mes = String(req.body.mes || '')
      if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ erro: 'Mês inválido' })
      if (!process.env.MELHORENVIO_TOKEN) return res.status(400).json({ erro: 'Falta configurar MELHORENVIO_TOKEN na Vercel (Melhor Envio › Integrações › Permissões de acesso › gerar token, com leitura de envios).' })
      return res.status(200).json(await enviosMelhorEnvio(mes))
    }
    if (acao === 'pagarme') {
      const mes = String(req.body.mes || '')
      if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ erro: 'Mês inválido' })
      if (!process.env.PAGARME_SECRET_KEY) return res.status(400).json({ erro: 'Falta configurar PAGARME_SECRET_KEY na Vercel (dashboard do Pagar.me › Desenvolvimento › Chaves › chave secreta sk_...).', semChave: true })
      return res.status(200).json(await taxasPagarme(mes))
    }
    if (acao === 'mercadopago') {
      // Mercado Pago (só leitura): diagnóstico do que a API devolve com o token da aplicação
      if (!process.env.MERCADOPAGO_ACCESS_TOKEN) return res.status(400).json({ erro: 'Falta configurar MERCADOPAGO_ACCESS_TOKEN na Vercel.', semChave: true })
      const de = String(req.body.de || ''), ate = String(req.body.ate || '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate)) return res.status(400).json({ erro: 'Datas inválidas' })
      if (req.body.passo) return res.status(200).json(await liberacoesMP(String(req.body.passo), de, ate, String(req.body.arquivo || '')))
      return res.status(200).json(await diagMercadoPago(de, ate))
    }
    if (acao === 'pagarmeLiquido') {
      const de = String(req.body.de || ''), ate = String(req.body.ate || '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate)) return res.status(400).json({ erro: 'Datas inválidas' })
      if (!process.env.PAGARME_SECRET_KEY) return res.status(400).json({ erro: 'Falta configurar PAGARME_SECRET_KEY na Vercel.', semChave: true })
      const liq = await liquidoPagarme(de, ate)
      if (req.body.extrato) return res.status(200).json({ ...liq, extrato: await extratoPagarme(de, ate, liq.recebedores[0]) })
      if (req.body.diag) {
        // diagnóstico: onde a API guarda as transferências automáticas (só contagem, datas, valores e campos)
        const id = liq.recebedores[0], out = {}
        for (const c of [`recipients/${id}/withdrawals?size=5`, `recipients/${id}/transfers?size=5`, `transfers?recipient_id=${id}&size=5`,
          `recipients/${id}/balance`, `balance/operations?recipient_id=${id}&size=5`, `recipients/${id}/balance/operations?size=5`]) {
          try {
            const j = await pagarme(c), d = Array.isArray(j.data) ? j.data : null
            out[c.split('?')[0].replace(id, '{id}')] = d ? { n: d.length, campos: d[0] ? Object.keys(d[0]) : [], amostra: d.slice(0, 5).map(x => ({ created_at: x.created_at, amount: x.amount, type: x.type, status: x.status })) }
              : { campos: Object.keys(j || {}) }
          } catch (e) { out[c.split('?')[0].replace(id, '{id}')] = { erro: e.message } }
        }
        return res.status(200).json({ recebedores: liq.recebedores, diag: out })
      }
      // saques pela API; se a API não deixar ler, a tela usa os repasses do caixa do Bling
      let saques = null
      try { saques = await saquesPagarme(de, ate, liq.recebedores) } catch (e) { saques = { erro: e.message } }
      return res.status(200).json({ ...liq, saques })
    }
    if (acao === 'pagas') {
      // contas a pagar (ou a receber) PAGAS entre duas datas: as que estavam em aberto no fim de um mês e foram
      // pagas depois. Junto com as que continuam em aberto, dá o saldo a pagar/receber de qualquer data passada.
      const tipo = req.body.tipo === 'receber' ? 'receber' : 'pagar'
      const de = String(req.body.de || ''), ate = String(req.body.ate || '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate)) return res.status(400).json({ erro: 'Datas inválidas' })
      const db = banco(), tk = await tokenBling(db)
      const contas = [], vistos = new Set()
      const dia = (s, n) => new Date(Date.parse(s + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10)
      // Em janelas de 7 dias, e só para quando a página vem vazia: com filtro de data o Bling devolve páginas com
      // menos de `limite` contas mesmo havendo mais (parar no "< 100" perdia contas: nov/26 inteiro voltava 98 e
      // deixava de fora salários, aluguel e DAS de outubro pagos em novembro).
      for (let ini = de; ini <= ate; ini = dia(ini, 7)) {
        const fimJ = dia(ini, 6) < ate ? dia(ini, 6) : ate
        for (let pg = 1; pg <= 40; pg++) {
          // contas a pagar filtram por dataPagamento*; contas a receber usam tipoFiltroData=R (data de recebimento) com
          // dataInicial/dataFinal. Mandar dataPagamento* no receber era ignorado e voltava todas as contas.
          const filtro = tipo === 'pagar' ? { dataPagamentoInicial: ini, dataPagamentoFinal: fimJ } : { tipoFiltroData: 'R', dataInicial: ini, dataFinal: fimJ }
          const d = (await bling(tk, `/contas/${tipo}?${qs({ pagina: pg, limite: 100, ...filtro })}`))?.data || []
          let novos = 0
          for (const c of d) if (!vistos.has(String(c.id))) { vistos.add(String(c.id)); novos++; contas.push({ id: String(c.id), valor: Number(c.valor) || 0, situacao: Number(c.situacao) || null }) }
          if (!d.length || !novos) break
        }
      }
      return res.status(200).json({ tipo, de, ate, contas })
    }
    if (acao !== 'bling') return res.status(400).json({ erro: 'Ação inválida' })
    if (!['caixa', 'pagar', 'receber'].includes(fonte)) return res.status(400).json({ erro: 'Fonte inválida' })
    if (!DATA.test(de || '') || !DATA.test(ate || '') || de > ate) return res.status(400).json({ erro: 'Período inválido' })

    const fim = Date.now() + FOLGA_MS
    const db = banco()
    const tk = await tokenBling(db)
    const c = req.body.cursor || (fonte === 'caixa' ? { fase: 'lista', pg: 1, tam: 0, itens: {} } : { fase: 'lista', pg: 1, lista: [] })
    let progresso
    try {
      progresso = fonte === 'caixa' ? await passoCaixa(tk, c, de, ate, fim) : await passoContas(tk, db, fonte, c, de, ate, !!completo, fim)
    } catch (e) {
      // o Bling segurou as requisições: devolve o que já foi lido e o navegador continua depois de uma pausa
      if (e instanceof ErroLimite) return res.status(200).json({ cursor: c, pausa: true, progresso: { texto: 'o Bling pediu uma pausa, continuando…' } })
      throw e
    }
    if (c.fase !== 'fim') return res.status(200).json({ cursor: c, progresso })
    if (fonte === 'caixa') return res.status(200).json({ pronto: true, itens: Object.values(c.itens) })
    return res.status(200).json({ pronto: true, itens: await itensContas(tk, db, fonte, c, de, ate) })
  } catch (e) {
    if (e instanceof ErroConexao) return res.status(401).json({ erro: e.message, reconectar: true })
    return res.status(502).json({ erro: e.message || String(e) })
  }
}
