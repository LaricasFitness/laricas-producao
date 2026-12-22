import { lerCSV } from './dre'
import { lerXlsx } from './lerXlsx'

// Mercado Pago › Relatórios › Vendas (.csv) ou a planilha de Vendas (.xlsx, tela "Vendas" › Baixar)
// → faturamento por mês da compra, por loja do Mercado Pago:
//   loja "Ativação"                → canal 'Ativação' (Venda Ativação)
//   loja "Loja" a partir de jul/26 → canal 'Balcão'   (Venda Balcão); antes disso já está em Venda Direta (Bling)
//   o resto (Pix do e-commerce, links de pagamento de B2B, checkout) fica fora: já vem da Shopify e do Bling
// Receita = valor do produto; comissão e taxas = tarifa do Mercado Pago + custo de parcelamento + tarifa de
// plataforma; promoções = desconto dado ao cliente + valor devolvido. Conferência: soma do "Valor total recebido"
// menos o devolvido.
export const BALCAO_DESDE = '2026-07'
// dias em que a maquininha da Loja foi usada numa ativação: as vendas da Loja nesses dias são Ativação
export const ATIVACAO_NA_LOJA = ['2026-11-07']

const num = v => { const n = parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : 0 }
const mesDe = s => { const m = String(s || '').match(/^(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[2]}` : null }
const r2 = v => Math.round(v * 100) / 100 + 0

export function lerRelatorioMercadoPago(texto) {
  const linhas = lerCSV(texto)
  const cab = (linhas.shift() || []).map(h => (String(h).match(/\(([^)]+)\)\s*$/) || [])[1] || String(h).trim())
  return agruparVendasMP(cab, linhas)
}

// Planilha de Vendas (.xlsx): título "Vendas de 1 nov 2026 a 30 nov 2026", cabeçalho com "Número da transação"
// e uma linha por venda (as linhas seguintes sem número são os itens dela). Devolve null se não for essa planilha.
// Colunas usadas: Data da transação ("28 nov 16:49 hs", sem ano: o ano vem do título), Estado, Recebimento (valor
// da venda), Tarifas e impostos, Cancelamentos e reembolsos, Canal de venda, Ferramenta de pagamento (Point ou
// Código QR = maquininha do caixa), Loja e Caixa. Recebimento é o preço cheio dos itens; "Total a receber" já vem
// com o desconto dado na maquininha (pacote ou item): a diferença vira desconto ao cliente (Promoções).
const MESES_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']
const mesPt = s => MESES_PT.indexOf(String(s || '').slice(0, 3).toLowerCase()) + 1
export async function lerVendasMercadoPagoXlsx(dados) {
  const [aba] = await lerXlsx(dados)
  const linhas = aba?.linhas || []
  const txt = v => String(v ?? '').replace(/\s+/g, ' ').trim()
  const h = linhas.findIndex(l => (l || []).some(c => /^n[uú]mero da transa[cç][aã]o$/i.test(txt(c))))
  if (h < 0) return null
  const cabX = linhas[h].map(txt)
  const c = re => cabX.findIndex(x => re.test(x))
  const ix = { id: c(/^n[uú]mero da transa/i), data: c(/^data da transa/i), estado: c(/^estado$/i), valor: c(/^recebimento$/i),
    tarifas: c(/^tarifas/i), cancel: c(/^cancelamentos/i), aReceber: c(/^total a receber$/i), canalVenda: c(/^canal de venda$/i), ferramenta: c(/^ferramenta de pagamento$/i),
    loja: c(/^loja$/i), caixa: c(/^caixa$/i) }
  if ([ix.id, ix.data, ix.valor, ix.loja, ix.caixa, ix.ferramenta].some(i => i < 0)) {
    throw new Error('Planilha de Vendas do Mercado Pago sem as colunas esperadas (Data da transação, Recebimento, Ferramenta de pagamento, Loja, Caixa).')
  }
  // ano de cada mês: pelo período do título (ex.: "Vendas de 1 dez 2026 a 31 jan 2027")
  const titulo = linhas.slice(0, h).flat().map(txt).join(' ')
  const per = titulo.match(/de \d{1,2} (\w{3})\w* (\d{4}) a \d{1,2} (\w{3})\w* (\d{4})/i)
  if (!per) throw new Error('Planilha de Vendas do Mercado Pago: não achei o período no título (ex.: "Vendas de 1 nov 2026 a 30 nov 2026").')
  const [mIni, aIni, aFim] = [mesPt(per[1]), +per[2], +per[4]]
  const anoDo = m => (aIni === aFim || m >= mIni ? aIni : aFim)
  // planilhas antigas trazem "Nota fiscal emitida com sucesso" ou "Processando" em vendas aprovadas (agosto e setembro/26)
  const status = e => /aprovad|nota fiscal emitida|processand/i.test(e) ? 'approved' : /parcial/i.test(e) ? 'partially_refunded' : /devolvid|reembols|estornad/i.test(e) ? 'refunded' : 'rejected'
  const num = v => (typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/\./g, '').replace(',', '.'))) || 0
  const cab = ['date_created', 'status', 'transaction_amount', 'mercadopago_fee', 'amount_refunded', 'net_received_amount',
    'marketplace', 'description', 'poi_type', 'pos_name', 'coupon_fee']
  const saida = [], vistas = new Set()
  for (const l of linhas.slice(h + 1)) {
    if (!l || !txt(l[ix.id])) continue   // linhas de item da venda de cima
    if (vistas.has(txt(l[ix.id]))) continue   // mesma venda duas vezes no arquivo: conta uma
    vistas.add(txt(l[ix.id]))
    const d = txt(l[ix.data]).match(/^(\d{1,2}) (\w{3})\w* (\d{1,2}):(\d{2})/)
    if (!d) continue
    const m = mesPt(d[2])
    if (!m) continue
    const valor = num(l[ix.valor]), tarifas = num(l[ix.tarifas]), cancel = num(l[ix.cancel])
    const ferr = txt(l[ix.ferramenta])
    const st = status(txt(l[ix.estado]))
    // desconto dado na maquininha: o que deveria cair (recebimento − tarifas − devolução) menos o Total a receber.
    // Só em venda aprovada e com a coluna preenchida; devoluções seguem em amount_refunded.
    const aRec = ix.aReceber >= 0 && txt(l[ix.aReceber]) !== '' ? num(l[ix.aReceber]) : null
    const desc = st === 'approved' && aRec != null ? Math.max(0, r2(valor + tarifas - Math.abs(cancel) - aRec)) : 0
    saida.push([
      `${d[1].padStart(2, '0')}/${String(m).padStart(2, '0')}/${anoDo(m)} ${d[3].padStart(2, '0')}:${d[4]}:00`,
      st, valor, tarifas, Math.abs(cancel), r2(valor + tarifas - desc),
      ix.canalVenda >= 0 ? txt(l[ix.canalVenda]) : '', txt(l[ix.loja]),
      /^point$/i.test(ferr) ? 'POINT' : /c[oó]digo qr/i.test(ferr) ? 'INSTORE' : ferr, txt(l[ix.caixa]), -desc,
    ])
  }
  return agruparVendasMP(cab, saida)
}

// cab: códigos das colunas do relatório (date_created, status, ...); linhas: valores na mesma ordem.
// Usado pelo .csv e pela planilha .xlsx (lerVendasMercadoPagoXlsx, que monta as mesmas colunas).
// Canal de uma venda do Mercado Pago: só maquininha (Point) e código QR do caixa contam (origem null = .csv, sem a coluna).
// Ativação: loja ou caixa "Ativação", ou a Loja num dia de ATIVACAO_NA_LOJA; Balcão: a Loja (caixa DECK 03) desde BALCAO_DESDE.
export function canalDaVendaMP({ loja, caixa = '', origem = null, dia, mes }) {
  if (origem != null && !['POINT', 'INSTORE'].includes(origem)) return null
  const ehLoja = /^loja$/i.test(loja)
  if (/^ativa[cç][aã]o$/i.test(loja) || /^ativa[cç][aã]o$/i.test(caixa) || (ehLoja && ATIVACAO_NA_LOJA.includes(dia))) return 'Ativação'
  if (ehLoja && mes >= BALCAO_DESDE) return 'Balcão'
  return null
}

export function agruparVendasMP(cab, linhas) {
  const col = k => cab.indexOf(k)
  const ix = { data: col('date_created'), status: col('status'), valor: col('transaction_amount'), tarifa: col('mercadopago_fee'),
    plataforma: col('marketplace_fee'), cupom: col('coupon_fee'), liquido: col('net_received_amount'), devolvido: col('amount_refunded'),
    parcelamento: col('financing_fee'), marketplace: col('marketplace'), loja: col('description'), pagamento: col('payment_type'), motivo: col('reason'),
    // só a planilha .xlsx traz: origem do pagamento (POINT = maquininha, INSTORE = código QR do caixa) e o caixa
    origem: col('poi_type'), caixa: col('pos_name') }
  if (ix.data < 0 || ix.valor < 0 || ix.loja < 0) {
    throw new Error('Não reconheci o arquivo: esperava o relatório de Vendas do Mercado Pago (.csv), com a coluna "Nome da loja".')
  }
  const grupos = {}, fora = {}, taxasFora = {}
  for (const r of linhas) {
    const mes = mesDe(r[ix.data])
    if (!mes) continue
    const status = String(r[ix.status] || '').trim()
    if (!['approved', 'refunded', 'partially_refunded'].includes(status)) continue
    const loja = String(r[ix.loja] || '').trim()
    let canal = null
    const dia = String(r[ix.data] || '').replace(/^(\d{2})\/(\d{2})\/(\d{4}).*/, '$3-$2-$1')
    // Na planilha .xlsx: só maquininha (Point) e código QR do caixa contam. A loja "Geral" tem o caixa "Ativação";
    // a loja "Loja" tem o caixa "DECK 03". No .csv a coluna de loja já traz "Ativação" ou "Loja".
    const caixa = ix.caixa >= 0 ? String(r[ix.caixa] || '').trim() : ''
    canal = canalDaVendaMP({ loja, caixa, origem: ix.origem < 0 ? null : String(r[ix.origem] || '').trim(), dia, mes })
    const valor = num(r[ix.valor])
    // tarifas e descontos vêm com sinal negativo no relatório: no lançamento ficam positivos
    const pos = i => i >= 0 ? Math.abs(num(r[i])) : 0
    if (!canal) {
      // vendas do Mercado Livre também aparecem aqui (com a tarifa do ML em marketplace_fee): receita e tarifas
      // já vêm da planilha do Mercado Livre, então ficam de fora inteiras
      const ehML = pos(ix.plataforma) > 0 || (ix.marketplace >= 0 && /MELI|mercado ?livre/i.test(r[ix.marketplace] || ''))
      if (ehML) { fora['Mercado Livre (já vem da planilha do ML)'] = (fora['Mercado Livre (já vem da planilha do ML)'] || 0) + valor; continue }
      const k = /^loja$/i.test(loja) ? 'Loja antes de jul/26 (já em Venda Direta)' : loja ? `Loja ${loja}` : 'Sem loja (Pix do site, links de pagamento)'
      fora[k] = (fora[k] || 0) + valor
      // taxas dessas vendas não entram na receita de nenhum canal: vão em Manuais (Mercado Pago: taxas)
      taxasFora[mes] = (taxasFora[mes] || 0) + pos(ix.tarifa) + pos(ix.parcelamento) + pos(ix.plataforma)
      continue
    }
    const g = grupos[`${canal}|${mes}`] || (grupos[`${canal}|${mes}`] = { canal, mes, vendas: 0, n: 0, tarifa: 0, parcelamento: 0, plataforma: 0, cupom: 0, devolvido: 0, liquido: 0 })
    g.n++
    g.vendas += valor
    g.tarifa += pos(ix.tarifa); g.parcelamento += pos(ix.parcelamento)
    g.plataforma += pos(ix.plataforma); g.cupom += pos(ix.cupom)
    g.devolvido += pos(ix.devolvido)
    g.liquido += ix.liquido >= 0 ? num(r[ix.liquido]) : 0
  }
  const meses = Object.values(grupos).sort((a, b) => (a.mes + a.canal).localeCompare(b.mes + b.canal)).map(g => {
    const taxas = r2(g.tarifa + g.parcelamento + g.plataforma), promocoes = r2(g.cupom + g.devolvido)
    return {
      canal: g.canal, unidade: '', mes: g.mes, vendas: r2(g.vendas), promocoes, taxas, servicos: 0, marketing: 0, ajustes: 0,
      total_faturamento: r2(g.liquido - g.devolvido), unidade_print: `Mercado Pago · loja ${g.canal === 'Balcão' ? 'Loja' : 'Ativação'}`, pedidos: g.n,
      detalhes: [
        { grupo: 'vendas', descricao: `Vendas (${g.n})`, valor: r2(g.vendas) },
        ...(g.cupom ? [{ grupo: 'promocoes', descricao: 'Desconto ao cliente', valor: -r2(g.cupom) }] : []),
        ...(g.devolvido ? [{ grupo: 'promocoes', descricao: 'Devoluções', valor: -r2(g.devolvido) }] : []),
        { grupo: 'taxas', descricao: 'Tarifa do Mercado Pago', valor: -r2(g.tarifa) },
        ...(g.parcelamento ? [{ grupo: 'taxas', descricao: 'Custo de parcelamento', valor: -r2(g.parcelamento) }] : []),
        ...(g.plataforma ? [{ grupo: 'taxas', descricao: 'Tarifa de plataforma', valor: -r2(g.plataforma) }] : []),
      ].filter(d => Math.abs(d.valor) >= 0.005),
    }
  })
  return { meses, fora: Object.fromEntries(Object.entries(fora).map(([k, v]) => [k, r2(v)])),
    taxasFora: Object.fromEntries(Object.entries(taxasFora).map(([k, v]) => [k, r2(v)])) }
}

// Itens vendidos na maquininha (Ativação e Balcão) para a engenharia de cardápio, a partir da mesma planilha de
// Vendas (.xlsx). Venda de um item: "Descrição do item" + "Variação" e o valor em Recebimento. "Pacote de N
// produtos": os itens vêm nas linhas de baixo (sem número da transação), cada uma com o valor já com o desconto do pacote.
// Só vendas aprovadas. Devolve { inicio, fim, meses: { 'AAAA-MM': { 'Ativação': [{ item, qtd, valor }], 'Balcão': [...] } } }.
export async function lerItensMercadoPago(dados) {
  const [aba] = await lerXlsx(dados)
  const linhas = aba?.linhas || []
  const txt = v => String(v ?? '').replace(/\s+/g, ' ').trim()
  const h = linhas.findIndex(l => (l || []).some(c => /^n[uú]mero da transa[cç][aã]o$/i.test(txt(c))))
  if (h < 0) throw new Error('Não reconheci o arquivo: esperava a planilha de Vendas do Mercado Pago (Vendas › Baixar, .xlsx).')
  const cabX = linhas[h].map(txt)
  const c = re => cabX.findIndex(x => re.test(x))
  const ix = { id: c(/^n[uú]mero da transa/i), data: c(/^data da transa/i), estado: c(/^estado$/i), valor: c(/^recebimento$/i),
    ferramenta: c(/^ferramenta de pagamento$/i), desc: c(/^descri[cç][aã]o do item$/i), variacao: c(/^varia[cç][aã]o$/i),
    qtd: c(/^quantidade$/i), loja: c(/^loja$/i), caixa: c(/^caixa$/i) }
  if (Object.values(ix).some(i => i < 0)) throw new Error('Planilha de Vendas do Mercado Pago sem as colunas dos itens (Descrição do item, Variação, Quantidade).')
  const titulo = linhas.slice(0, h).flat().map(txt).join(' ')
  const per = titulo.match(/de (\d{1,2}) (\w{3})\w* (\d{4}) a (\d{1,2}) (\w{3})\w* (\d{4})/i)
  if (!per) throw new Error('Planilha de Vendas do Mercado Pago: não achei o período no título (ex.: "Vendas de 1 dez 2026 a 31 dez 2026").')
  const iso = (d, m, a) => `${a}-${String(mesPt(m)).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  const inicio = iso(per[1], per[2], per[3]), fim = iso(per[4], per[5], per[6])
  const anoDo = m => (per[3] === per[6] || m >= mesPt(per[2]) ? +per[3] : +per[6])
  const num = v => (typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/\./g, '').replace(',', '.'))) || 0
  const meses = {}, vistas = new Set()
  const somar = (mes, canal, l) => {
    const desc = txt(l[ix.desc]), varia = txt(l[ix.variacao])
    if (!desc) return
    const item = varia ? `${desc} - ${varia}` : desc
    const lista = ((meses[mes] ||= {})[canal] ||= [])
    let x = lista.find(i => i.item === item)
    if (!x) lista.push(x = { item, qtd: 0, valor: 0 })
    x.qtd += num(l[ix.qtd]) || 1
    x.valor = r2(x.valor + num(l[ix.valor]))
  }
  let atual = null   // venda de cima (as linhas de item do pacote vêm logo abaixo dela)
  for (const l of linhas.slice(h + 1)) {
    if (!l) continue
    if (txt(l[ix.id])) {
      atual = null
      const id = txt(l[ix.id])
      if (vistas.has(id)) continue
      vistas.add(id)
      if (!/aprovad/i.test(txt(l[ix.estado]))) continue
      const d = txt(l[ix.data]).match(/^(\d{1,2}) (\w{3})/)
      const m = d && mesPt(d[2])
      if (!m) continue
      const mes = `${anoDo(m)}-${String(m).padStart(2, '0')}`, dia = `${mes}-${d[1].padStart(2, '0')}`
      const ferr = txt(l[ix.ferramenta])
      const origem = /^point$/i.test(ferr) ? 'POINT' : /c[oó]digo qr/i.test(ferr) ? 'INSTORE' : ferr
      const canal = canalDaVendaMP({ loja: txt(l[ix.loja]), caixa: txt(l[ix.caixa]), origem, dia, mes })
      if (!canal) continue
      if (/^pacote de/i.test(txt(l[ix.desc]))) atual = { mes, canal }
      else somar(mes, canal, l)
    } else if (atual) somar(atual.mes, atual.canal, l)
  }
  return { inicio, fim, meses }
}
