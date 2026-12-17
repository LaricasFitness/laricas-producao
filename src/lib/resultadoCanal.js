import { montar, calcular, pelaPlanilha } from './dreLaricas'
import { pctCustoDe } from './margemCanal'

// Resultado por canal e por loja (Financeiro › Resultado por canal), a partir da DRE de competência do mês
// (montar de dreLaricas.js): cada lançamento da DRE vai para o canal/loja que o causou ou fica no "comum".
// Canal + comum = lucro da DRE, sem sobra (a tela mostra a conferência).
//
// Regras (todas aqui, nada escondido na tela):
// - Receita, descontos e comissões: o canal do faturamento (dre_receitas).
// - Anúncios da plataforma (iFood Ads): a loja do anúncio.
// - DAS: pela receita bruta de todos os canais.
// - CMV (matéria-prima, embalagem do produto, revenda, insumos, menos produtos que saíram sem venda): o CMV do
//   mês inteiro dividido pelo peso "% de custo do canal × receita bruta" (% editável na tela). O total é o da DRE.
// - Embalagem de envio (R$ por pedido): pedidos de cada loja de delivery; o resto (pedidos do Bling) vai para
//   Site, Clube e Mercado Livre pela receita. Sacola da ativação: Ativação.
// - Frete: Correios para CEP de Maringá (870xx) e motoboy (GoBoy) → iFood PR; Lalamove 90% e-commerce
//   (Site e Clube) e 10% reposição das lojas de delivery de SP; Correios, Melhor Envio e o resto → Site e Clube.
// - Lojas: Oakberry → lojas BV; Darkstore BK (aluguel e comissão) → lojas BK; Dinoberry → iFood ZN; Saipos → delivery.
// - Site: Shopify (sistema, apps, taxa por transação), Frenet, taxas do Pix do site; Pagar.me → Site e Clube.
// - Ativação: degustação e premiação.
// - Marketing de marca (mídia paga, influenciadores, agência, equipe de marketing), produção, fixos: comum,
//   sem rateio (influenciador e mídia levam gente para o site e para o delivery).

export const GRUPOS_CANAL = [
  { id: 'delivery', nome: 'Delivery', canais: ['iFood BV', 'iFood BK', 'iFood ZN', 'iFood PR', '99 Food BV', '99 Food BK', 'Keeta', 'Anota.AI BV'] },
  { id: 'ecom', nome: 'E-commerce', canais: ['Site', 'Clube de assinatura', 'Mercado Livre'] },
  { id: 'b2b', nome: 'Revenda e venda direta', canais: ['Revenda', 'Venda direta'] },
  { id: 'pres', nome: 'Presencial', canais: ['Balcão', 'Ativação'] },
  { id: 'outras', nome: 'Outras receitas', canais: ['Licenciamento e royalties', 'Multas e reembolsos recebidos'] },
]
const DELIVERY = GRUPOS_CANAL[0].canais
const LOJAS = {
  bv: ['iFood BV', '99 Food BV', 'Keeta', 'Anota.AI BV'],
  bk: ['iFood BK', '99 Food BK'],
  zn: ['iFood ZN'],
  pr: ['iFood PR'],
  sp: DELIVERY.filter(c => c !== 'iFood PR'),
  delivery: DELIVERY,
  site: ['Site'],
  ecom: ['Site', 'Clube de assinatura'],
  envio: ['Site', 'Clube de assinatura', 'Mercado Livre'],
  cartao: ['Site', 'Clube de assinatura', 'Balcão', 'Ativação'],
  ativ: ['Ativação'],
}
// nome do canal na tabela de % de custo (dre_cmv_canal / margemCanal.js)
const CANAL_CMV = c => /^iFood/.test(c) ? 'iFood' : /^99 Food/.test(c) ? '99 Food' : /^Anota/.test(c) ? 'Anota.AI'
  : c === 'Clube de assinatura' ? 'Clube' : c === 'Venda direta' ? 'Venda Direta' : c
const SEM_CMV = new Set(['Licenciamento e royalties', 'Multas e reembolsos recebidos'])

// Colunas do canal
export const COLUNAS = [
  { id: 'bruta', nome: 'Receita bruta' },
  { id: 'desc', nome: 'Descontos' },
  { id: 'taxas', nome: 'Comissões e anúncios', dica: 'comissões e taxas das plataformas + anúncios da plataforma descontados do repasse' },
  { id: 'imp', nome: 'DAS' },
  { id: 'cmv', nome: 'CMV', dica: 'CMV do mês (fechamento de estoque) dividido pelo % de custo de cada canal × receita bruta' },
  { id: 'envio', nome: 'Embalagem de envio' },
  { id: 'frete', nome: 'Frete e entrega' },
  { id: 'ponto', nome: 'Aluguel e ponto de venda', dica: 'aluguel da loja de delivery (Oakberry, Darkstore, Dinoberry) e degustação e premiação das ativações' },
  { id: 'sist', nome: 'Sistemas e taxas de pagamento', dica: 'Shopify (plano, apps, taxa por transação), Frenet, Saipos, Pagar.me, Pix do site e cartão' },
]

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
const textoItem = it => norm([it.l?.nome, it.l?.historico, it.l?.observacoes, it.m?.descricao, it.r?.descricao, it.r?.nome].filter(Boolean).join(' '))

// Loja/canal pelo texto do lançamento (fornecedor, histórico, descrição)
function lojaPeloTexto(t) {
  if (/oakberry/.test(t)) return 'bv'
  if (/dark ?stores?/.test(t)) return 'bk'
  if (/dinoberry/.test(t)) return 'zn'
  if (/goboy|maringa/.test(t)) return 'pr'
  if (/saipos/.test(t)) return 'delivery'
  if (/pagar\.?me/.test(t)) return 'ecom'
  if (/shopify|frenet|pix do site/.test(t)) return 'site'
  return null
}

// Destino de um item da DRE: { lojas, col } (vai para canais) ou null (comum)
function destino(k, it, grupo) {
  if (it.tipo === 'receita') return { canal: it.r.canal, col: k === 'ded.desc' ? 'desc' : k === 'vc.taxas' ? 'taxas' : 'bruta' }
  if (it.tipo === 'anuncio') return { canal: [it.x.canal, it.x.unidade].filter(Boolean).join(' '), col: 'taxas' }
  if (k === 'ded.imp') return { peso: 'bruta', col: 'imp' }
  if (k === 'cmv.envio') return it.tipo === 'sacola' ? { lojas: LOJAS.ativ, col: 'envio' } : { envio: true, col: 'envio' }
  if (grupo === 'cmv') return { cmv: true, col: 'cmv' }
  if (it.tipo === 'frete') return { fretes: true, col: 'frete' }
  const t = textoItem(it), loja = lojaPeloTexto(t)
  if (k === 'vc.frete') return { lojas: LOJAS[loja === 'pr' ? 'pr' : 'ecom'], col: 'frete' }
  if (k === 'vc.cartao') return { lojas: LOJAS[loja === 'site' || /mercado ?pago/.test(t) ? 'site' : loja === 'ecom' ? 'ecom' : 'cartao'], col: 'sist' }
  if (k === 'vm.ativ') return { lojas: LOJAS.ativ, col: 'ponto' }
  // loja física (aluguel do ponto) × sistemas e meios de pagamento do canal
  if (loja) return { lojas: LOJAS[loja], col: k === 'vc.taxas' ? 'taxas' : ['bv', 'bk', 'zn', 'pr'].includes(loja) ? 'ponto' : 'sist' }
  return null
}

// Resultado de um mês. d = carregarMes(mes); pctCanal = % de custo editados (dre_cmv_canal)
export function resultadoMes(d, pctCanal = {}) {
  if (pelaPlanilha(d)) return { planilha: true }
  const v = montar(d, 'competencia')
  const planoDe = Object.fromEntries(d.plano.map(p => [p.id, p]))
  const c = {}
  const canal = nome => c[nome] || (c[nome] = { canal: nome, pedidos: 0, ...Object.fromEntries(COLUNAS.map(x => [x.id, 0])) })
  for (const r of d.receitas) if (+r.bruto || +r.descontos || +r.comissao) { canal(r.canal).pedidos += +r.pedidos || 0 }
  const presentes = () => Object.values(c).filter(x => x.bruta > 0)
  // 1ª passada: receitas (para ter os pesos)
  for (const [k, x] of Object.entries(v)) for (const it of x.itens) if (it.tipo === 'receita') {
    const dst = destino(k, it); canal(dst.canal)[dst.col] += it.valor
  }
  const dividir = (lista, valor, col, peso = x => x.bruta) => {
    const alvos = presentes().filter(x => !lista || lista.includes(x.canal))
    const base = alvos.reduce((s, x) => s + peso(x), 0)
    if (!alvos.length || !base) return false
    for (const x of alvos) x[col] += valor * peso(x) / base
    return true
  }
  const comum = {}, addComum = (k, valor) => { comum[k] = (comum[k] || 0) + valor }
  let cmvPool = 0
  for (const [k, x] of Object.entries(v)) {
    if (k === '_socaixa' || k === '_rateado') continue
    const grupo = k === '_sem' ? 'vo' : planoDe[k]?.grupo
    if (!grupo || grupo === 'fora') continue
    for (const it of x.itens) {
      if (it.tipo === 'receita') continue
      const sinal = grupo === 'rec' || k === 'fin.rec' ? -1 : 1   // custo positivo; receita fora do canal reduz o comum
      const dst = destino(k, it, grupo)
      if (!dst) { addComum(k, it.valor * sinal); continue }
      if (dst.cmv) { cmvPool += it.valor; continue }
      if (dst.fretes) continue   // fretes das transportadoras: abaixo, envio a envio
      let ok = false
      if (dst.canal) { canal(dst.canal)[dst.col] += it.valor; ok = true }
      else if (dst.peso) ok = dividir(null, it.valor, dst.col)
      else if (dst.envio) {
        let resto = it.valor
        for (const ch of presentes().filter(ch => DELIVERY.includes(ch.canal))) { const val = ch.pedidos * d.envioPorPedido; ch.envio += val; resto -= val }
        ok = dividir(LOJAS.envio, resto, 'envio') || (addComum(k, resto), true)
      } else ok = dividir(dst.lojas, it.valor, dst.col)
      if (!ok) addComum(k, it.valor * sinal)
    }
  }
  // fretes das transportadoras, envio a envio
  const fretes = { maringa: 0, lalamoveLojas: 0, ecom: 0 }
  for (const f of d.fretes || []) {
    const val = +f.valor || 0
    if (f.origem === 'correios' && /CEP\s*870/.test(f.descricao || '')) { if (dividir(LOJAS.pr, val, 'frete')) { fretes.maringa += val; continue } }
    if (f.origem === 'lalamove') { const lj = val * 0.1; if (dividir(LOJAS.sp, lj, 'frete')) { fretes.lalamoveLojas += lj; fretes.ecom += val - lj; dividir(LOJAS.ecom, val - lj, 'frete'); continue } }
    if (dividir(LOJAS.ecom, val, 'frete')) fretes.ecom += val; else addComum('vc.frete', val)
  }
  // CMV pelo peso % de custo × receita bruta
  const pesoCmv = x => SEM_CMV.has(x.canal) ? 0 : pctCustoDe(CANAL_CMV(x.canal), pctCanal) * x.bruta
  if (!dividir(null, cmvPool, 'cmv', pesoCmv)) addComum('cmv.mp', cmvPool)
  const linhas = Object.values(c).filter(x => Math.abs(x.bruta) > 0.5 || COLUNAS.some(col => Math.abs(x[col.id]) > 0.5)).map(x => ({
    ...x, contrib: x.bruta - COLUNAS.slice(1).reduce((s, col) => s + x[col.id], 0),
  }))
  const dre = calcular(v, d.plano)
  return { mes: d.mes, linhas, comum, cmvPool, fretes, dre, plano: d.plano, cmvProvisorio: d.cmvProvisorio, envioPorPedido: d.envioPorPedido }
}

// Soma de vários meses (meses da planilha ficam de fora: não têm o detalhe dos lançamentos)
export function somarMeses(res) {
  const ok = res.filter(r => !r.planilha)
  const c = {}, comum = {}
  for (const r of ok) {
    for (const x of r.linhas) {
      const y = c[x.canal] || (c[x.canal] = { canal: x.canal, pedidos: 0, contrib: 0, ...Object.fromEntries(COLUNAS.map(col => [col.id, 0])) })
      y.pedidos += x.pedidos; y.contrib += x.contrib
      for (const col of COLUNAS) y[col.id] += x[col.id]
    }
    for (const [k, val] of Object.entries(r.comum)) comum[k] = (comum[k] || 0) + val
  }
  const ll = ok.reduce((s, r) => s + r.dre.ll, 0), bruta = ok.reduce((s, r) => s + r.dre.bruta, 0)
  return { meses: ok.map(r => r.mes), fora: res.filter(r => r.planilha).map(r => r.mes), linhas: Object.values(c), comum, ll, bruta, plano: ok[0]?.plano || [] }
}

