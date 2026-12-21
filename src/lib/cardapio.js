import { lerXlsx } from './lerXlsx'
import { skuSaipos } from './saipos'
import { custoCanal, marketingCanal } from './dre'

// Engenharia de cardápio (matriz de Smith & Kasavana) por canal.
//   Popularidade = participação do item nas unidades vendidas do canal (mix %). Alta quando passa de
//                  70% da participação média (0,7 ÷ nº de itens), a régua do método.
//   Margem       = margem de contribuição por unidade: preço de cardápio × (1 − custo do canal − imposto) − CMV.
//                  Alta quando passa da margem média ponderada pelas vendas do canal.
// Vendas por item (tabela cardapio_vendas, uma linha por mês × canal × item):
//   iFood, 99 Food, Keeta  relatório "Itens vendidos" da Saipos filtrado pelo canal (só a Bela Vista)
//   Site                   pedidos da Shopify (api/shopify-faturamento?detalhe=1)
//   Clube, Mercado Livre e Revenda  pedidos do Bling com os itens (api/financeiro, ações pedidos + itens)
// O valor gravado é sempre o preço cheio × quantidade (antes de cupons e promoções): o desconto entra no
// custo do canal, que sai da DRE por canal (promoções + taxas + marketing da plataforma ÷ vendas).

export const CANAIS_CARDAPIO = ['Revenda', 'iFood', '99 Food', 'Keeta', 'Site', 'Clube', 'Mercado Livre', 'Venda Direta', 'Balcão', 'Ativação']
// Grupos de canais com preço e custo parecidos: a régua da matriz é calculada dentro de cada grupo
export const GRUPOS_CARDAPIO = [
  { id: 'Revenda',  canais: ['Revenda'] },
  { id: 'Delivery', canais: ['iFood', '99 Food', 'Keeta'] },
  { id: 'Varejo',   canais: ['Site', 'Clube', 'Mercado Livre'] },
  { id: 'Direto',   canais: ['Venda Direta', 'Balcão', 'Ativação'] },
]
export const grupoDoCanal = c => GRUPOS_CARDAPIO.find(g => g.canais.includes(c))?.id || null
export const CANAIS_SAIPOS = ['iFood', '99 Food', 'Keeta']

export const QUADRANTES = {
  estrela:  { nome: 'Estrela',        acao: 'Vende muito e deixa muito. Manter preço e qualidade, dar destaque e foto boa.' },
  burro:    { nome: 'Burro de carga', acao: 'Vende muito e deixa pouco. Rever preço, porção ou custo; usar em combo com item de margem alta.' },
  enigma:   { nome: 'Quebra-cabeça',  acao: 'Deixa muito e vende pouco. Divulgar: posição no cardápio, foto, descrição, promoção pontual.' },
  cao:      { nome: 'Cão',            acao: 'Vende pouco e deixa pouco. Tirar do cardápio ou refazer (preço, receita, nome).' },
}

const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const r2 = v => Math.round(v * 100) / 100 + 0

// Nome do item como o cliente vê (sem o "Diversos - " da categoria da Saipos)
export const limparNome = nome => String(nome || '').replace(/^\s*-\s*/, '').replace(/^Diversos - /, '').replace(/\s+/g, ' ').trim()

// ── Leitura do relatório da Saipos ──────────────────────────────────────────────
const dataBR = v => {
  const m = String(v || '').match(/(\d{2})\/(\d{2})\/(\d{4})/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

// Itens vendidos (tabela "Itens": o que o cliente escolheu no cardápio, com quantidade e valor).
// O arquivo não diz qual canal foi filtrado: quem envia escolhe.
export async function lerItensCardapio(dados) {
  let abas
  try { abas = await lerXlsx(dados) } catch { throw new Error('Não consegui abrir o arquivo. Exporte de novo da Saipos em Excel (.xlsx).') }
  const linhas = abas[0]?.linhas || []
  let inicio = null, fim = null, parte = null
  const porItem = {}
  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i] || []
    const a = String(l[0] ?? '').trim()
    if (/^data inicial/i.test(a)) { inicio = dataBR(linhas[i + 1]?.[0]); fim = dataBR(linhas[i + 1]?.[1]); continue }
    if (/^itens$/i.test(a)) { parte = 'item'; continue }
    if (/^op[cç][oõ]es$/i.test(a)) { parte = 'opc'; continue }
    if (parte !== 'item' || !a) continue
    const q = Number(l[1]), v = Number(l[2])
    if (!Number.isFinite(q) || q <= 0) continue
    const item = limparNome(a)
    const x = porItem[item] ||= { item, qtd: 0, valor: 0 }
    x.qtd += q; x.valor += Number.isFinite(v) ? v : 0
  }
  if (!inicio || !fim) throw new Error('Este arquivo não parece o relatório "Itens vendidos" da Saipos (não achei a Data Inicial e a Data Final).')
  if (inicio.slice(0, 7) !== fim.slice(0, 7)) throw new Error(`O relatório vai de ${inicio.split('-').reverse().join('/')} a ${fim.split('-').reverse().join('/')}. Exporte um mês por vez (Data inicial e final no mesmo mês).`)
  const itens = Object.values(porItem).map(x => ({ ...x, valor: r2(x.valor) }))
  if (!itens.length) throw new Error('O relatório não tem itens vendidos nesse período.')
  return { inicio, fim, mes: inicio.slice(0, 7), itens }
}

// ── Pedidos da Shopify e do Bling → itens do mês ────────────────────────────────
// pedidos: [{ itens: [{ sku, nome, qtd, unit }] }] (api/shopify-faturamento?detalhe=1, sem cancelados e testes)
export function itensDaShopify(pedidos) {
  const porItem = {}
  for (const p of pedidos || []) {
    if (p.cancelado || p.teste) continue
    for (const i of p.itens || []) {
      const q = Number(i.qtd) || 0
      if (q <= 0) continue
      const item = limparNome(i.nome)
      const x = porItem[item] ||= { item, sku: i.sku || null, qtd: 0, valor: 0 }
      x.qtd += q; x.valor += q * (Number(i.unit) || 0)
    }
  }
  return Object.values(porItem).map(x => ({ ...x, valor: r2(x.valor) }))
}

// Loja do Bling → canal da matriz (as de marketing e o site, que vem da Shopify, ficam de fora)
export const LOJAS_BLING = [[/clube/i, 'Clube'], [/mercado ?livre/i, 'Mercado Livre'], [/^revenda|laricas experience/i, 'Revenda'], [/^venda direta/i, 'Venda Direta']]
export const canalDaLoja = nome => LOJAS_BLING.find(([re]) => re.test(nome || ''))?.[1] || null

// lojas: 'lojas' da ação 'pedidos' (com ids); det: { id: { itens: [{ codigo, descricao, quantidade, valor }] } }
// → { canal: [{ item, sku, qtd, valor }] }
export function itensDoBling(lojas, det) {
  const out = {}
  for (const l of lojas || []) {
    const canal = canalDaLoja(l.nome)
    if (!canal) continue
    const porItem = out[canal] ||= {}
    for (const id of l.ids || []) {
      for (const i of det[String(id)]?.itens || []) {
        const q = Number(i.quantidade) || 0
        if (q <= 0) continue
        const item = limparNome(i.descricao || i.codigo)
        const x = porItem[item] ||= { item, sku: i.codigo || null, qtd: 0, valor: 0 }
        x.qtd += q; x.valor += q * (Number(i.valor) || 0)
      }
    }
  }
  return Object.fromEntries(Object.entries(out).map(([c, m]) => [c, Object.values(m).map(x => ({ ...x, valor: r2(x.valor) }))]))
}

// ── Composição: quantas unidades de cada produto saem num item do cardápio ──────
// Kits, duplas e trios têm sabores à escolha do cliente: o custo usa a média dos sabores da família.
export const FAMILIAS = {
  PM100:  { nome: 'Pão de Mel 100g', re: /^PM_(?!CHOCO_).*_100$/ },
  PM60:   { nome: 'Pão de Mel 60g',  re: /^M_PM_.*_60$/ },
  CHOCO:  { nome: 'Chocotone',       re: /^PM_CHOCO_/ },
  BARRA:  { nome: 'Barra Recheada',  re: /^BARRA_.*_180$/ },
  POTE:   { nome: 'No Pote 60g',     re: /^(?!M_)[A-Z_]+_60$/ },
}
const familiaDe = s => /chocoton/.test(s) ? 'CHOCO' : /barra/.test(s) ? 'BARRA' : /no pote/.test(s) ? 'POTE'
  : /pao de mel|paes de mel/.test(s) ? (/60g/.test(s) ? 'PM60' : 'PM100') : null
const qtdKit = s => {
  if (/\bdupla\b/.test(s)) return 2
  if (/\btrio\b/.test(s)) return 3
  const m = s.match(/\bkit (\d+)/) || s.match(/\b(\d+) ?x\b/) || s.match(/\bcombo (\d+)/)
  return m ? +m[1] : null
}

// Devolve { chave, rotulo, partes: [{ sku } | { familia }, n] } ou null (não reconhecido).
// embs: { CODIGO_MAIUSCULO: { codigo, nome, planejar_como, planejar_fator } }
export function composicaoItem(item, sku, embs = {}) {
  // 1) código do produto (Shopify, Bling) que existe no cadastro; "planejar como" (Lets Poke = 6 BITES)
  const cad = sku ? embs[String(sku).toUpperCase()] : null
  if (cad) {
    if (cad.planejar_como && embs[String(cad.planejar_como).toUpperCase()]) {
      const alvo = embs[String(cad.planejar_como).toUpperCase()]
      const n = Number(cad.planejar_fator) || 1
      return { chave: `sku:${cad.codigo}`, rotulo: cad.nome, partes: [{ sku: alvo.codigo, n }] }
    }
    return { chave: `sku:${cad.codigo}`, rotulo: cad.nome, partes: [{ sku: cad.codigo, n: 1 }] }
  }
  const s = norm(item).replace(/brigadeirao/g, 'brigadeiro')
  // 2) kit de Black Friday: 1 pão de mel 100g + 1 barra do mesmo sabor
  const bf = s.match(/kit ([^-]+?) - pao de mel \+ barra/)
  if (bf) {
    const pm = skuSaipos(`pao de mel 100g ${bf[1]}`), ba = skuSaipos(`barra ${bf[1]}`)
    const nomeKit = String(item).split(' - ').find(p => /^kit /i.test(p.trim())) || `Kit ${bf[1]}`
    if (pm && ba) return { chave: `bf:${pm}+${ba}`, rotulo: `${nomeKit.trim()} (Pão de Mel + Barra)`, partes: [{ sku: pm, n: 1 }, { sku: ba, n: 1 }] }
  }
  // 3) kit/dupla/trio de sabores à escolha
  const n = qtdKit(s)
  if (n && n > 1) {
    const fam = familiaDe(s)
    if (fam) return { chave: `kit:${fam}:${n}`, rotulo: `${n === 2 ? 'Dupla' : n === 3 ? 'Trio' : `Kit ${n}`} ${FAMILIAS[fam].nome}`, partes: [{ familia: fam, n }] }
    return null
  }
  // 4) produto avulso pelo nome
  const cod = skuSaipos(item)
  const e = cod ? embs[cod.toUpperCase()] : null
  if (cod) return { chave: `sku:${cod}`, rotulo: e?.nome || cod, partes: [{ sku: cod, n: 1 }] }
  return null
}

// CMV de um item: soma das partes. cmvSku: { CODIGO_MAIUSCULO: custo por unidade }.
// Família = média simples dos sabores com custo. Devolve null se alguma parte não tem custo.
// Sacolas e embalagens vendidas junto (presente) não são produto do cardápio: ficam fora da matriz
export const ehEmbalagem = v => /sacola|embalagem/i.test(`${v.item || ''} ${v.sku || ''}`)

// BITES sem ficha: custo = 1/4 do MINI Pão de Mel do mesmo sabor (pelo nome: "BITES Pão de Mel de Avelã" →
// "MINI Pão de Mel de Avelã Trufado"; havendo mais de um MINI, o de nome mais curto). Completa cmvSku.
export function custoDosBites(cmvSku, nomes) {
  const base = n => String(n || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim()
  const minis = Object.values(nomes).filter(e => /^MINI_PM_/i.test(e.codigo || '') && cmvSku[e.codigo.toUpperCase()] > 0)
  for (const e of Object.values(nomes)) {
    const k = String(e.codigo || '').toUpperCase()
    if (!/^BITES_/.test(k) || cmvSku[k] > 0) continue
    const sabor = base(e.nome).replace(/^bites\s+/, '')
    const m = minis.filter(x => base(x.nome).replace(/^mini\s+/, '').startsWith(sabor)).sort((a, b) => a.nome.length - b.nome.length)[0]
    if (m) cmvSku[k] = cmvSku[m.codigo.toUpperCase()] / 4
  }
  return cmvSku
}

// Mercadoria para revenda (Wafer): custo de compra do estoque (materias_primas, categoria de revenda) × unidades.
// Códigos do Bling pela configuração de revenda (revendaDoCodigo); nomes da maquininha: "Caixa Wafer" = 12, "Unidade Wafer" = 1.
// Devolve { chave, rotulo, cmv } ou null.
export function custoRevendaItem(rev, revendaDoCodigo, v) {
  if (!rev?.itens?.length) return null
  let r = revendaDoCodigo(rev, v.sku) || revendaDoCodigo(rev, v.item)
  if (!r && /wafer/i.test(v.item || '')) {
    const un = /caixa|\(12 ?un\)|display/i.test(v.item) ? 12 : 1
    r = { item: rev.itens[0], un, custoUnit: un * (+rev.itens[0].custo_unitario || 0) }
  }
  if (!r || !(r.custoUnit > 0)) return null
  return { chave: `revenda:${r.item.id}:${r.un}`, rotulo: r.un > 1 ? `${r.item.nome} (caixa com ${r.un})` : `${r.item.nome} (unidade)`, cmv: r.custoUnit }
}

export function cmvDaComposicao(comp, cmvSku) {
  if (!comp) return null
  let total = 0
  for (const p of comp.partes) {
    let c
    if (p.sku) c = cmvSku[String(p.sku).toUpperCase()]
    else {
      const re = FAMILIAS[p.familia].re
      const vs = Object.entries(cmvSku).filter(([k, v]) => re.test(k) && v > 0).map(([, v]) => v)
      c = vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null
    }
    if (!(c > 0)) return null
    total += c * p.n
  }
  return total
}

// ── Custo do canal (DRE por canal) ──────────────────────────────────────────────
const deslocar = (mes, k) => { const d = new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5, 7) - 1 + k, 1)); return d.toISOString().slice(0, 7) }

// % da venda cheia que fica com o canal: promoções + taxas e serviços + marketing da plataforma.
// Usa os 3 meses antes do mês da matriz (o mês corrente ainda não tem os repasses); sem eles, os 3 últimos.
// rows: dre_canal_competencia ({ mes, canal, vendas, promocoes, taxas, servicos, ajustes, marketing })
export function custoDosCanais(rows, mes) {
  const out = {}
  const porCanal = {}
  for (const r of rows || []) (porCanal[r.canal] ||= []).push(r)
  for (const [canal, rs] of Object.entries(porCanal)) {
    const meses = [...new Set(rs.map(r => r.mes))].sort()
    let usar = meses.filter(m => m < mes && m >= deslocar(mes, -3))
    if (!usar.length) usar = meses.filter(m => m <= mes).slice(-3)
    if (!usar.length) continue
    const sel = rs.filter(r => usar.includes(r.mes))
    const vendas = sel.reduce((t, r) => t + (Number(r.vendas) || 0), 0)
    if (vendas <= 0) continue
    const custo = sel.reduce((t, r) => t + (Number(r.promocoes) || 0) + custoCanal(r) + marketingCanal(r), 0)
    out[canal] = { pct: Math.max(0, custo / vendas), meses: usar }
  }
  return out
}

// ── Matriz ─────────────────────────────────────────────────────────────────────
// itens: [{ chave, rotulo, item, canal, qtd, valor, cmv (unit.), pctCanal, imposto }]
// Calcula preço médio, margem unitária e classe. Itens sem custo ficam fora da régua (semCusto).
export function montarMatriz(itens) {
  const comCusto = [], semCusto = []
  for (const i of itens) {
    const preco = i.qtd > 0 ? i.valor / i.qtd : 0
    if (!(i.cmv > 0) || !(preco > 0)) { semCusto.push({ ...i, preco }); continue }
    const liquido = preco * (1 - (i.pctCanal || 0) - (i.imposto || 0))
    comCusto.push({ ...i, preco, liquido, mc: liquido - i.cmv })
  }
  const totalQtd = comCusto.reduce((t, i) => t + i.qtd, 0)
  const n = comCusto.length
  const mcMedia = totalQtd ? comCusto.reduce((t, i) => t + i.mc * i.qtd, 0) / totalQtd : 0
  const corteMix = n ? 0.7 / n : 0
  const linhas = comCusto.map(i => {
    const mix = totalQtd ? i.qtd / totalQtd : 0
    const pop = mix >= corteMix, alta = i.mc >= mcMedia
    return { ...i, mix, mcTotal: i.mc * i.qtd, classe: pop ? (alta ? 'estrela' : 'burro') : (alta ? 'enigma' : 'cao') }
  }).sort((a, b) => b.mcTotal - a.mcTotal)
  return {
    linhas, semCusto, corteMix, mcMedia, totalQtd,
    valor: linhas.reduce((t, i) => t + i.valor, 0),
    mcTotal: linhas.reduce((t, i) => t + i.mcTotal, 0),
  }
}

// Junta o mesmo produto de vários canais (consolidado): soma quantidade, valor, CMV e margem.
export function consolidar(itensCalc) {
  const g = {}
  for (const i of itensCalc) {
    const x = g[i.chave] ||= { chave: i.chave, rotulo: i.rotulo, item: i.rotulo, canal: 'Todos', canais: new Set(), qtd: 0, valor: 0, cmvTot: 0, mcTot: 0 }
    x.qtd += i.qtd; x.valor += i.valor; x.cmvTot += i.cmv * i.qtd; x.mcTot += i.mc * i.qtd; x.canais.add(i.canal)
  }
  return Object.values(g).map(x => {
    // devolve no formato de entrada da montarMatriz, com custo do canal implícito que reproduz a margem somada
    const preco = x.valor / x.qtd, cmv = x.cmvTot / x.qtd, mc = x.mcTot / x.qtd
    const pctCanal = preco > 0 ? 1 - (mc + cmv) / preco : 0
    return { chave: x.chave, rotulo: x.rotulo, item: x.rotulo, canal: [...x.canais].join(', '), qtd: x.qtd, valor: x.valor, cmv, pctCanal, imposto: 0 }
  })
}
