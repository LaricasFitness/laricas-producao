import { useState, useEffect, useMemo, useRef } from 'react'
import { supabase } from '../supabase'
import { RefreshCw, Upload, ShoppingBag, Package } from 'lucide-react'
import {
  CANAIS_CARDAPIO, CANAIS_SAIPOS, GRUPOS_CARDAPIO, QUADRANTES, lerItensCardapio, itensDaShopify, itensDoBling, canalDaLoja,
  composicaoItem, cmvDaComposicao, custoDosCanais, montarMatriz, consolidar, ehEmbalagem, custoRevendaItem,
} from '../lib/cardapio'
import { lerDetalhesBling } from '../lib/canaisBling'
import { lerItensMercadoPago } from '../lib/relatorioMercadoPago'
import { carregarRevenda, revendaDoCodigo } from '../lib/dreLaricas'

// Custos › Engenharia de cardápio: matriz de Smith & Kasavana (popularidade × margem de contribuição)
// por canal e consolidada. Regras em src/lib/cardapio.js.

const fmt = (n, d = 0) => Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d })
const brl = (v, d = 2) => (v < -0.004 ? '−' : '') + 'R$ ' + fmt(Math.abs(v), d)
const pct = (v, d = 1) => fmt(v * 100, d) + '%'
const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']
const rotuloMes = m => `${MESES[+m.slice(5, 7) - 1]}/${m.slice(2, 4)}`
const mesHoje = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 7)
const dataCurta = iso => iso.slice(8, 10) + '/' + iso.slice(5, 7)

// canal da matriz → canal_custos (só para o imposto e, sem DRE do canal, as taxas estimadas)
const CANAL_CUSTOS = { 'iFood': 'ifood', '99 Food': '99food', 'Site': 'ecommerce', 'Clube': 'club', 'Revenda': 'b2b' }
const IMPOSTO_PADRAO = 0.10

const lista = xs => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' e ' + xs[xs.length - 1]

// Cor do quadrante: só no selo da tabela, sempre com o nome escrito (a posição no gráfico já diz o quadrante)
const SELO = {
  estrela: { bg: '#e8f5ee', fg: '#1c5a3a' },
  burro:   { bg: '#fdf3e7', fg: '#7a461b' },
  enigma:  { bg: '#eaf1fb', fg: '#1d4f86' },
  cao:     { bg: '#f3f3f3', fg: '#555555' },
}

async function chamarFin(corpo) {
  const r = await fetch('/api/financeiro', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.erro || (r.status === 404 ? 'Função do financeiro não encontrada (só funciona no site publicado).' : `Erro ${r.status}`))
  return j
}

// Grava as vendas de um mês × canal (substitui o que havia)
async function gravarVendas(mes, canal, itens, fonte, periodo) {
  const { error: e1 } = await supabase.from('cardapio_vendas').delete().eq('mes', mes).eq('canal', canal)
  if (e1) throw e1
  if (!itens.length) return
  const rows = itens.map(i => ({ mes, canal, item: i.item, sku: i.sku || null, qtd: i.qtd, valor: i.valor, fonte, periodo }))
  for (let k = 0; k < rows.length; k += 500) {
    const { error } = await supabase.from('cardapio_vendas').insert(rows.slice(k, k + 500))
    if (error) throw error
  }
}

export default function EngenhariaCardapio({ data, cmvDe, incluirOverhead }) {
  const [mes, setMes] = useState(null)
  const [grupo, setGrupo] = useState('Geral')
  const [sub, setSub] = useState('')   // canal dentro do grupo ('' = o grupo inteiro)
  const [vendas, setVendas] = useState([])
  const [mesesCom, setMesesCom] = useState([])
  const [dre, setDre] = useState([])
  const [embs, setEmbs] = useState({})
  const [rev, setRev] = useState(null)
  const [carregando, setCarregando] = useState(true)
  const [semTabela, setSemTabela] = useState(false)
  const [msg, setMsg] = useState(null)
  const [ocupado, setOcupado] = useState('')
  const [canalArquivo, setCanalArquivo] = useState('iFood')
  const input = useRef(), inputMP = useRef()

  // Meses com vendas e cadastro (uma vez)
  useEffect(() => {
    (async () => {
      const [{ data: ms, error }, { data: es }] = await Promise.all([
        supabase.from('cardapio_vendas').select('mes, canal').limit(5000),
        supabase.from('embalagens').select('codigo, nome, planejar_como, planejar_fator'),
      ])
      if (error) { setSemTabela(/cardapio_vendas|relation|schema cache/i.test(error.message || '')); setMesesCom([]) }
      const lista = [...new Set((ms || []).map(r => r.mes))].sort().reverse()
      setMesesCom(lista)
      setMes(m => m || lista[0] || mesHoje())
      setEmbs(Object.fromEntries((es || []).filter(e => e.codigo).map(e => [e.codigo.toUpperCase(), e])))
      setRev(await carregarRevenda().catch(() => null))
    })()
  }, [])

  async function carregar(m = mes) {
    if (!m) return
    setCarregando(true)
    const de = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 7, 1)).toISOString().slice(0, 7)
    const [{ data: vs, error }, { data: dr }] = await Promise.all([
      supabase.from('cardapio_vendas').select('*').eq('mes', m).limit(5000),
      supabase.from('dre_canal_competencia').select('mes, canal, vendas, promocoes, taxas, servicos, ajustes, marketing').gte('mes', de).lte('mes', m),
    ])
    if (error) setSemTabela(/cardapio_vendas|relation|schema cache/i.test(error.message || ''))
    setVendas(vs || []); setDre(dr || [])
    setCarregando(false)
  }
  useEffect(() => { carregar(mes) }, [mes])

  const atualizarMeses = async () => {
    const { data: ms } = await supabase.from('cardapio_vendas').select('mes').limit(5000)
    setMesesCom([...new Set((ms || []).map(r => r.mes))].sort().reverse())
  }

  // ── Envio do relatório da Saipos ──
  async function escolherArquivo(e) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    setMsg(null); setOcupado('Lendo o relatório…')
    try {
      const r = await lerItensCardapio(await f.arrayBuffer())
      const ja = vendas.some(v => v.canal === canalArquivo) && r.mes === mes
      if (ja && !window.confirm(`Já existem vendas do ${canalArquivo} em ${rotuloMes(r.mes)}. Substituir pelo relatório de ${dataCurta(r.inicio)} a ${dataCurta(r.fim)}?`)) { setOcupado(''); return }
      await gravarVendas(r.mes, canalArquivo, r.itens, 'saipos', `${dataCurta(r.inicio)} a ${dataCurta(r.fim)}`)
      const un = r.itens.reduce((t, i) => t + i.qtd, 0), val = r.itens.reduce((t, i) => t + i.valor, 0)
      setMsg({ tipo: 'ok', txt: `${canalArquivo} · ${rotuloMes(r.mes)} (${dataCurta(r.inicio)} a ${dataCurta(r.fim)}): ${r.itens.length} itens, ${fmt(un)} unidades, ${brl(val)}.` })
      await atualizarMeses()
      if (r.mes !== mes) setMes(r.mes); else await carregar(r.mes)
      setGrupo('Delivery'); setSub(canalArquivo)
    } catch (err) { setMsg({ tipo: 'danger', txt: err.message || String(err) }) }
    setOcupado('')
  }

  // ── Mercado Pago (maquininha): Ativação e Balcão ──
  async function escolherMP(e) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    setMsg(null); setOcupado('Lendo a planilha do Mercado Pago…')
    try {
      const r = await lerItensMercadoPago(await f.arrayBuffer())
      const ms = Object.keys(r.meses).sort()
      if (!ms.length) throw new Error('nenhuma venda aprovada da maquininha (Ativação ou Balcão) na planilha.')
      // grava só um mês: o da tela, se a planilha tiver; senão o último dela
      const alvo = ms.includes(mes) ? mes : ms[ms.length - 1]
      const ult = new Date(Date.UTC(+alvo.slice(0, 4), +alvo.slice(5, 7), 0)).toISOString().slice(0, 10)
      const de = r.inicio > alvo + '-01' ? r.inicio : alvo + '-01', ate = r.fim < ult ? r.fim : ult
      const periodo = `${dataCurta(de)} a ${dataCurta(ate)}`
      const partes = []
      for (const canal of ['Ativação', 'Balcão']) {
        const itens = r.meses[alvo][canal] || []
        await gravarVendas(alvo, canal, itens, 'mercadopago', periodo)
        if (itens.length) partes.push(`${canal}: ${itens.length} itens, ${fmt(itens.reduce((t, i) => t + i.qtd, 0))} un., ${brl(itens.reduce((t, i) => t + i.valor, 0))}`)
      }
      setMsg({ tipo: 'ok', txt: `Mercado Pago · ${rotuloMes(alvo)} (${periodo}): ${partes.join('; ') || 'sem vendas da maquininha'}.` })
      await atualizarMeses()
      if (alvo !== mes) setMes(alvo); else await carregar(alvo)
      setGrupo('Direto'); setSub('')
    } catch (err) { setMsg({ tipo: 'danger', txt: `Mercado Pago: ${err.message || err}` }) }
    setOcupado('')
  }

  // ── Site (Shopify) ──
  async function buscarSite() {
    setMsg(null); setOcupado('Lendo os pedidos do site na Shopify…')
    try {
      const r = await fetch(`/api/shopify-faturamento?mes=${mes}&detalhe=1`)
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.erro || (r.status === 404 ? 'Função da Shopify não encontrada (só funciona no site publicado).' : `Erro ${r.status}`))
      const itens = itensDaShopify(j.pedidos)
      await gravarVendas(mes, 'Site', itens, 'shopify', `${(j.pedidos || []).length} pedidos`)
      setMsg({ tipo: 'ok', txt: `Site · ${rotuloMes(mes)}: ${(j.pedidos || []).length} pedidos, ${itens.length} itens.` })
      await atualizarMeses(); await carregar(mes); setGrupo('Varejo'); setSub('Site')
    } catch (err) { setMsg({ tipo: 'danger', txt: `Site: ${err.message || err}` }) }
    setOcupado('')
  }

  // ── Clube, Mercado Livre, Revenda e Venda Direta (Bling) ──
  async function buscarBling() {
    setMsg(null); setOcupado('Lendo os pedidos do mês no Bling…')
    try {
      const { lojas = [] } = await chamarFin({ acao: 'pedidos', mes, cardapio: true })
      const nossas = lojas.filter(l => canalDaLoja(l.nome))
      const ids = nossas.flatMap(l => l.ids || [])
      if (!ids.length) throw new Error(`nenhum pedido do Clube, Mercado Livre, Revenda ou Venda Direta em ${rotuloMes(mes)}.`)
      const det = await lerDetalhesBling(chamarFin, ids, (lidos, total) => setOcupado(`Lendo os pedidos no Bling: ${lidos}/${total}`))
      const porCanal = itensDoBling(nossas, det)
      const partes = []
      for (const [c, itens] of Object.entries(porCanal)) {
        const n = nossas.filter(l => canalDaLoja(l.nome) === c).reduce((t, l) => t + (l.ids || []).length, 0)
        await gravarVendas(mes, c, itens, 'bling', `${n} pedidos`)
        partes.push(`${c}: ${n} pedidos, ${itens.length} itens`)
      }
      setMsg({ tipo: 'ok', txt: `Bling · ${rotuloMes(mes)}: ${partes.join('; ')}.` })
      await atualizarMeses(); await carregar(mes)
    } catch (err) { setMsg({ tipo: 'danger', txt: `Bling: ${err.message || err}` }) }
    setOcupado('')
  }

  // ── Cálculo ──
  const calc = useMemo(() => {
    if (!data) return null
    const cmvSku = {}
    // só produtos com ficha (preparações): sem ela o custo seria só o rótulo/embalagem
    for (const p of data.produtos || []) if (p.cmvTotal > 0 && !p.semFicha) cmvSku[p.emb.codigo.toUpperCase()] = cmvDe(p)
    const nomes = { ...embs }
    for (const p of data.produtos || []) nomes[p.emb.codigo.toUpperCase()] = { ...(nomes[p.emb.codigo.toUpperCase()] || {}), codigo: p.emb.codigo, nome: p.emb.nome }
    const custoDRE = custoDosCanais(dre, mes || mesHoje())
    const canaisCC = Object.fromEntries((data.canais || []).map(c => [c.id, c]))
    const regraCanal = c => {
      const cc = canaisCC[CANAL_CUSTOS[c]]
      const imposto = cc ? cc.imposto : IMPOSTO_PADRAO
      if (custoDRE[c]) return { pct: custoDRE[c].pct, imposto, origem: `DRE ${custoDRE[c].meses.map(rotuloMes).join(', ')}` }
      if (c === 'Revenda' || c === 'Venda Direta') return { pct: 0, imposto, origem: 'sem taxa de plataforma' }
      if (cc) return { pct: cc.taxa + cc.comissao + cc.desconto, imposto, origem: 'custos por canal (estimativa)' }
      return { pct: 0, imposto, origem: 'sem dado do canal' }
    }
    const porCanal = {}, regras = {}
    for (const v of vendas) {
      if (ehEmbalagem(v)) continue
      const regra = regras[v.canal] ||= regraCanal(v.canal)
      const comp = composicaoItem(v.item, v.sku, nomes)
      let cmv = cmvDaComposicao(comp, cmvSku), chave = comp?.chave || `item:${v.item}`, rotulo = comp?.rotulo || v.item
      if (!(cmv > 0)) {
        const r = custoRevendaItem(rev, revendaDoCodigo, v)
        if (r) ({ cmv, chave, rotulo } = r)
      }
      ;(porCanal[v.canal] ||= []).push({
        canal: v.canal, item: v.item, qtd: +v.qtd, valor: +v.valor,
        chave, rotulo, comp, cmv, pctCanal: regra.pct, imposto: regra.imposto,
      })
    }
    const matrizes = Object.fromEntries(Object.entries(porCanal).map(([c, its]) => [c, montarMatriz(its)]))
    // Cada grupo (Revenda, Delivery, Varejo, Direto) tem a sua matriz: o mesmo produto somado nos canais do grupo.
    // Grupo com um canal só usa a matriz do canal.
    const grupos = {}
    for (const g of GRUPOS_CARDAPIO) {
      const cs = g.canais.filter(c => matrizes[c])
      if (!cs.length) continue
      const mg = cs.length === 1 ? matrizes[cs[0]] : montarMatriz(consolidar(cs.flatMap(c => matrizes[c].linhas)))
      if (cs.length > 1) mg.semCusto = cs.flatMap(c => matrizes[c].semCusto)
      grupos[g.id] = { m: mg, canais: cs }
    }
    const periodo = Object.fromEntries(vendas.map(v => [v.canal, `${{ saipos: 'Saipos', shopify: 'Shopify', mercadopago: 'Mercado Pago' }[v.fonte] || 'Bling'} · ${v.periodo || ''}`]))
    return { matrizes, grupos, regras, periodo }
  }, [data, vendas, dre, embs, rev, mes, cmvDe])

  const canaisComDados = CANAIS_CARDAPIO.filter(c => calc?.matrizes[c])
  const gruposCom = GRUPOS_CARDAPIO.filter(g => calc?.grupos[g.id])
  const grupoVis = calc?.grupos[grupo] ? grupo : 'Geral'
  const gv = calc?.grupos[grupoVis]
  const subVis = gv && gv.canais.includes(sub) ? sub : ''
  const vazio = !vendas.length

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {semTabela && (
        <div className="alert-banner warning">Falta criar a tabela das vendas por item: rode <b>cardapio_vendas.sql</b> no editor SQL do Supabase e recarregue a página.</div>
      )}

      {/* Mês e fontes */}
      <div className="card card-pad" style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div>
          <label className="form-label">Mês</label>
          <input type="month" className="form-input" value={mes || ''} max={mesHoje()} onChange={e => e.target.value && setMes(e.target.value)} style={{ width: 160 }} />
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div>
            <label className="form-label">Delivery BV (Saipos › Itens vendidos, filtrado pelo canal)</label>
            <select className="form-input" value={canalArquivo} onChange={e => setCanalArquivo(e.target.value)} style={{ width: 120 }}>
              {CANAIS_SAIPOS.map(c => <option key={c}>{c}</option>)}
            </select>
          </div>
          <button className="btn btn-primary btn-sm" disabled={!!ocupado || semTabela} onClick={() => input.current?.click()}>
            <Upload size={13} /> Enviar Excel do {canalArquivo}
          </button>
          <input ref={input} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={escolherArquivo} style={{ display: 'none' }} />
        </div>
        <button className="btn btn-ghost btn-sm" disabled={!!ocupado || semTabela} onClick={() => inputMP.current?.click()} title="Mercado Pago › Vendas › Baixar (.xlsx): itens da maquininha da Ativação e do Balcão (DECK 03)">
          <Upload size={13} /> Enviar vendas do Mercado Pago (Ativação e Balcão)
        </button>
        <input ref={inputMP} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={escolherMP} style={{ display: 'none' }} />
        <button className="btn btn-ghost btn-sm" disabled={!!ocupado || semTabela} onClick={buscarSite}><ShoppingBag size={13} /> Buscar site (Shopify)</button>
        <button className="btn btn-ghost btn-sm" disabled={!!ocupado || semTabela} onClick={buscarBling}><Package size={13} /> Buscar Clube, Mercado Livre, Revenda e Venda Direta (Bling)</button>
        {ocupado && <span style={{ fontSize: 12, color: 'var(--gray-500)', display: 'flex', alignItems: 'center', gap: 6 }}><RefreshCw size={13} className="spin" /> {ocupado}</span>}
      </div>
      {msg && <div className={`alert-banner ${msg.tipo}`}>{msg.txt}</div>}

      {carregando || !calc ? (
        <div className="card card-pad" style={{ textAlign: 'center', color: 'var(--gray-400)' }}><RefreshCw size={18} className="spin" /></div>
      ) : vazio ? (
        <div className="card card-pad" style={{ color: 'var(--gray-500)', fontSize: 13, lineHeight: 1.6 }}>
          Nenhuma venda por item em {rotuloMes(mes)}. Na Saipos, abra <b>Relatórios › Itens vendidos</b>, escolha o mês,
          filtre <b>Canal/Origem da venda</b> (iFood, 99 Food ou Keeta), clique em Buscar e em Exportar Excel; aqui, escolha o
          mesmo canal e envie o arquivo. Site, Clube, Mercado Livre, Revenda e Venda Direta vêm pelos botões da Shopify e do Bling; Ativação e Balcão, pela planilha de Vendas do Mercado Pago.
          {mesesCom.length > 0 && <> Meses com dados: {mesesCom.map(x => <button key={x} className="btn btn-ghost btn-sm" style={{ marginLeft: 6 }} onClick={() => setMes(x)}>{rotuloMes(x)}</button>)}</>}
        </div>
      ) : (
        <>
          <div className="tabs" style={{ marginBottom: 0, flexWrap: 'wrap' }}>
            {['Geral', ...gruposCom.map(g => g.id)].map(g => (
              <button key={g} className={`tab${grupoVis === g ? ' active' : ''}`} onClick={() => { setGrupo(g); setSub('') }}>
                {g}{g !== 'Geral' && calc.grupos[g].canais.length > 1 ? ` (${calc.grupos[g].canais.length})` : ''}
              </button>
            ))}
          </div>
          {gv && gv.canais.length > 1 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {['', ...gv.canais].map(c => (
                <button key={c || 'todos'} className={`btn btn-sm ${subVis === c ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setSub(c)}>
                  {c || `Todo o ${grupoVis}`}
                </button>
              ))}
            </div>
          )}
          {grupoVis === 'Geral' ? (
            <Geral calc={calc} gruposCom={gruposCom} canaisComDados={canaisComDados} />
          ) : subVis ? (
            <Matriz m={calc.matrizes[subVis]} canais={[subVis]} calc={calc} incluirOverhead={incluirOverhead} />
          ) : (
            <Matriz m={gv.m} canais={gv.canais} calc={calc} incluirOverhead={incluirOverhead} />
          )}
        </>
      )}
    </div>
  )
}

function Matriz({ m, canais, calc, incluirOverhead }) {
  const todos = canais.length > 1, canal = canais[0]
  const porClasse = Object.fromEntries(Object.keys(QUADRANTES).map(k => [k, m.linhas.filter(l => l.classe === k)]))
  const regra = todos ? null : calc.regras[canal]
  return (
    <>
      <div className="kpi-row">
        <div className="kpi neutral">
          <div className="kpi-label">Itens no cardápio</div>
          <div className="kpi-value">{m.linhas.length}</div>
          <div className="kpi-detail">{fmt(m.totalQtd)} unidades vendidas</div>
        </div>
        <div className="kpi neutral">
          <div className="kpi-label">Venda (preço de cardápio)</div>
          <div className="kpi-value">{brl(m.valor, 0)}</div>
          <div className="kpi-detail">{todos ? canais.join(' + ') : calc.periodo[canal]}</div>
        </div>
        <div className="kpi ok">
          <div className="kpi-label">Margem de contribuição</div>
          <div className="kpi-value">{brl(m.mcTotal, 0)}</div>
          <div className="kpi-detail">{m.valor > 0 ? pct(m.mcTotal / m.valor) : '—'} da venda</div>
        </div>
        <div className="kpi neutral">
          <div className="kpi-label">Margem média por unidade</div>
          <div className="kpi-value">{brl(m.mcMedia)}</div>
          <div className="kpi-detail">régua da margem alta</div>
        </div>
      </div>

      <div className="card card-pad">
        <Grafico m={m} />
        <div style={{ fontSize: 11, color: 'var(--gray-500)', marginTop: 6, lineHeight: 1.5 }}>
          Linha vertical: popularidade alta a partir de {pct(m.corteMix, 1)} das unidades (70% da participação média de {m.linhas.length} itens).
          Linha horizontal: margem média de {brl(m.mcMedia)} por unidade.
          {todos ? ` Consolidado: o mesmo produto somado em ${lista(canais)}, cada um com o custo do seu canal.` : regra && ` Custo do ${canal}: ${pct(regra.pct)} da venda (promoções + taxas + marketing da plataforma; ${regra.origem}) e imposto de ${pct(regra.imposto, 0)}.`}
          {' '}CMV {incluirOverhead ? 'total (com overhead)' : 'direto'} da ficha; kits e duplas usam a média dos sabores; Wafer pelo custo de compra. Sacolas e embalagens ficam fora.
        </div>
      </div>

      {/* Quadrantes */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
        {['estrela', 'burro', 'enigma', 'cao'].map(k => {
          const ls = porClasse[k], mc = ls.reduce((t, l) => t + l.mcTotal, 0)
          return (
            <div key={k} className="card card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <Selo classe={k} />
                <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>{ls.length} {ls.length === 1 ? 'item' : 'itens'}</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--gray-600)', lineHeight: 1.45 }}>{QUADRANTES[k].acao}</div>
              <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>
                {fmt(ls.reduce((t, l) => t + l.qtd, 0))} un. · margem {brl(mc, 0)}{m.mcTotal > 0 ? ` (${pct(mc / m.mcTotal, 0)})` : ''}
              </div>
            </div>
          )
        })}
      </div>

      <Tabela m={m} todos={todos} />
      {todos && <PorCanal calc={calc} canais={canais} />}

      {m.semCusto.length > 0 && (
        <div className="alert-banner warning" style={{ fontSize: 12 }}>
          Fora da matriz por falta de custo ou de preço ({m.semCusto.length}): {m.semCusto.map(i => `${i.item}${todos ? ` (${i.canal})` : ''}`).join(' · ')}
        </div>
      )}
    </>
  )
}

function Selo({ classe }) {
  const s = SELO[classe]
  return <span style={{ background: s.bg, color: s.fg, fontWeight: 700, fontSize: 11, padding: '2px 8px', borderRadius: 10, whiteSpace: 'nowrap' }}>{QUADRANTES[classe].nome}</span>
}

// Dispersão: x = participação nas unidades, y = margem por unidade. Uma cor só: o quadrante é a posição.
function Grafico({ m }) {
  const [hover, setHover] = useState(null)
  const W = 760, H = 420, P = { l: 58, r: 16, t: 16, b: 42 }
  const ls = m.linhas
  const xMax = Math.max(m.corteMix * 2, ...ls.map(l => l.mix)) * 1.08
  const yMin = Math.min(0, ...ls.map(l => l.mc)), yMax = Math.max(m.mcMedia * 2, ...ls.map(l => l.mc)) * 1.08
  const x = v => P.l + (v / xMax) * (W - P.l - P.r)
  const y = v => H - P.b - ((v - yMin) / (yMax - yMin || 1)) * (H - P.t - P.b)
  const passo = (max, alvo) => { const s = max / alvo, e = 10 ** Math.floor(Math.log10(s)), f = s / e; return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * e }
  const tx = passo(xMax, 6), ty = passo(yMax - yMin, 6)
  const ticksX = []; for (let v = 0; v <= xMax + 1e-9; v += tx) ticksX.push(v)
  const ticksY = []; for (let v = Math.ceil(yMin / ty) * ty; v <= yMax + 1e-9; v += ty) ticksY.push(v)
  // rótulos diretos: os 6 que mais deixam margem. Cada um tenta direita, esquerda, acima e abaixo do ponto e fica
  // na primeira posição que não cobre outro rótulo nem outro ponto e cabe na área do gráfico; se nenhuma, fica sem.
  const curto = s => s.length > 26 ? s.slice(0, 25) + '…' : s
  const pontos = ls.map(l => [x(l.mix), y(l.mc)])
  const caixas = []
  const cruza = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
  const rotulos = []
  for (const l of [...ls].sort((a, b) => b.mcTotal - a.mcTotal).slice(0, 6)) {
    const px = x(l.mix), py = y(l.mc), w = curto(l.rotulo).length * 6.2
    const opcoes = [
      { x: px + 9, y: py + 4, a: 'start', c: [px + 8, py - 8, px + 10 + w, py + 7] },
      { x: px - 9, y: py + 4, a: 'end', c: [px - 10 - w, py - 8, px - 8, py + 7] },
      { x: px, y: py - 11, a: 'middle', c: [px - w / 2, py - 22, px + w / 2, py - 7] },
      { x: px, y: py + 19, a: 'middle', c: [px - w / 2, py + 7, px + w / 2, py + 22] },
    ]
    const ok = opcoes.find(o => o.c[0] >= P.l && o.c[2] <= W - P.r && o.c[1] >= P.t && o.c[3] <= H - P.b
      && !caixas.some(c => cruza(c, o.c))
      && !pontos.some(([qx, qy]) => cruza([qx - 6, qy - 6, qx + 6, qy + 6], o.c)))
    if (ok) { caixas.push(ok.c); rotulos.push({ l, ...ok }) }
  }
  const cx = x(m.corteMix), cy = y(m.mcMedia)
  const canto = { fontSize: 12, fontWeight: 700, fill: 'var(--gray-400)' }
  return (
    <div style={{ position: 'relative' }}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', display: 'block' }} role="img"
        aria-label="Matriz de engenharia de cardápio: participação nas vendas por margem de contribuição por unidade">
        {ticksY.map(v => (
          <g key={'y' + v}>
            <line x1={P.l} x2={W - P.r} y1={y(v)} y2={y(v)} stroke="var(--gray-100)" />
            <text x={P.l - 8} y={y(v) + 4} textAnchor="end" fontSize="11" fill="var(--gray-500)">R$ {fmt(v, 0)}</text>
          </g>
        ))}
        {ticksX.map(v => <text key={'x' + v} x={x(v)} y={H - P.b + 16} textAnchor="middle" fontSize="11" fill="var(--gray-500)">{fmt(v * 100, v * 100 < 10 && tx < 0.01 ? 1 : 0)}%</text>)}
        <line x1={P.l} x2={W - P.r} y1={y(0)} y2={y(0)} stroke="var(--gray-300)" />
        <line x1={P.l} x2={P.l} y1={P.t} y2={H - P.b} stroke="var(--gray-300)" />
        <line x1={cx} x2={cx} y1={P.t} y2={H - P.b} stroke="var(--gray-400)" strokeDasharray="4 4" />
        <line x1={P.l} x2={W - P.r} y1={cy} y2={cy} stroke="var(--gray-400)" strokeDasharray="4 4" />
        <text x={W - P.r - 6} y={P.t + 14} textAnchor="end" style={canto}>ESTRELA</text>
        <text x={P.l + 8} y={P.t + 14} style={canto}>QUEBRA-CABEÇA</text>
        <text x={W - P.r - 6} y={H - P.b - 8} textAnchor="end" style={canto}>BURRO DE CARGA</text>
        <text x={P.l + 8} y={H - P.b - 8} style={canto}>CÃO</text>
        <text x={(P.l + W - P.r) / 2} y={H - 6} textAnchor="middle" fontSize="11" fill="var(--gray-600)">Participação nas unidades vendidas</text>
        <text x={14} y={(P.t + H - P.b) / 2} textAnchor="middle" fontSize="11" fill="var(--gray-600)" transform={`rotate(-90 14 ${(P.t + H - P.b) / 2})`}>Margem por unidade</text>
        {ls.map((l, i) => (
          <g key={i} onMouseEnter={() => setHover(l)} onMouseLeave={() => setHover(null)} style={{ cursor: 'default' }}>
            <circle cx={x(l.mix)} cy={y(l.mc)} r={12} fill="transparent" />
            <circle cx={x(l.mix)} cy={y(l.mc)} r={hover === l ? 7 : 5.5} fill="var(--framboesa)" stroke="#fff" strokeWidth="2" opacity={hover && hover !== l ? 0.45 : 1} />
          </g>
        ))}
        {rotulos.map((r, i) => (
          <text key={'r' + i} x={r.x} y={r.y} textAnchor={r.a} fontSize="11" fill="var(--gray-700)" style={{ pointerEvents: 'none' }}>{curto(r.l.rotulo)}</text>
        ))}
      </svg>
      {hover && (
        <div style={{ position: 'absolute', left: `${(x(hover.mix) / W) * 100}%`, top: `${(y(hover.mc) / H) * 100}%`, transform: `translate(${x(hover.mix) > W * 0.6 ? 'calc(-100% - 12px)' : '12px'}, -50%)`,
          background: '#fff', border: '1px solid var(--gray-200)', borderRadius: 8, padding: '8px 10px', fontSize: 12, boxShadow: 'var(--shadow-sm)', pointerEvents: 'none', width: 240, zIndex: 2 }}>
          <div style={{ fontWeight: 700, marginBottom: 2 }}>{hover.item}</div>
          {hover.rotulo !== hover.item && <div style={{ color: 'var(--gray-500)', marginBottom: 4 }}>{hover.rotulo}</div>}
          <div style={{ marginBottom: 4 }}><Selo classe={hover.classe} /> <span style={{ color: 'var(--gray-500)' }}>{hover.canal}</span></div>
          <div>{fmt(hover.qtd)} un. ({pct(hover.mix)}) · preço {brl(hover.preco)}</div>
          <div>CMV {brl(hover.cmv)} · margem {brl(hover.mc)}/un.</div>
          <div style={{ fontWeight: 700 }}>Margem no mês {brl(hover.mcTotal)}</div>
        </div>
      )}
    </div>
  )
}

function Tabela({ m, todos }) {
  const th = { padding: '9px 10px', textAlign: 'right', whiteSpace: 'nowrap' }
  const td = { padding: '8px 10px', textAlign: 'right', whiteSpace: 'nowrap' }
  return (
    <div className="card" style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead>
          <tr style={{ background: 'var(--gray-50)', borderBottom: '2px solid var(--gray-200)' }}>
            <th style={{ ...th, textAlign: 'left' }}>Item</th>
            <th style={{ ...th, textAlign: 'left' }}>Classe</th>
            <th style={th}>Vendidos</th>
            <th style={th}>Mix</th>
            <th style={th}>Preço</th>
            <th style={th}>{todos ? 'Custo canais + imposto' : 'Canal + imposto'}</th>
            <th style={th}>CMV</th>
            <th style={th}>Margem/un.</th>
            <th style={th}>Margem no mês</th>
          </tr>
        </thead>
        <tbody>
          {m.linhas.map((l, i) => (
            <tr key={i} style={{ borderTop: '1px solid var(--gray-100)' }}>
              <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', minWidth: 220 }}>
                <div style={{ fontWeight: 600 }}>{l.item}</div>
                {(l.rotulo !== l.item || todos) && <div style={{ fontSize: 11, color: 'var(--gray-400)' }}>{todos ? l.canal : l.rotulo}</div>}
              </td>
              <td style={{ ...td, textAlign: 'left' }}><Selo classe={l.classe} /></td>
              <td style={td}>{fmt(l.qtd)}</td>
              <td style={td}>{pct(l.mix)}</td>
              <td style={td}>{brl(l.preco)}</td>
              <td style={{ ...td, color: 'var(--gray-500)' }}>{brl(l.preco - l.liquido)}</td>
              <td style={{ ...td, color: 'var(--gray-500)' }}>{brl(l.cmv)}</td>
              <td style={{ ...td, fontWeight: 700, color: l.mc < 0 ? 'var(--danger)' : undefined }}>{brl(l.mc)}</td>
              <td style={{ ...td, fontWeight: 700 }}>{brl(l.mcTotal, 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Consolidado: a classe de cada produto em cada canal (o mesmo produto pode ser estrela num e cão no outro)
function PorCanal({ calc, canais, grupos, titulo = 'Cada produto em cada canal' }) {
  const linhas = useMemo(() => {
    const g = {}
    for (const c of canais) for (const l of calc.matrizes[c].linhas) {
      const x = g[l.chave] ||= { rotulo: l.rotulo, total: 0, canais: {} }
      x.total += l.mcTotal
      const atual = x.canais[c]
      // item repetido no mesmo canal (duas ofertas do mesmo produto): fica o que mais vende
      if (!atual || l.qtd > atual.qtd) x.canais[c] = l
    }
    return Object.values(g).sort((a, b) => b.total - a.total)
  }, [calc, canais])
  const inicio = c => !!grupos && grupos.some(g => g.canais[0] === c)
  return (
    <div className="card" style={{ overflowX: 'auto' }}>
      <div style={{ padding: '12px 14px 4px', fontWeight: 700, fontSize: 14 }}>{titulo}</div>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
        <thead>
          {grupos && (
            <tr style={{ background: 'var(--gray-50)' }}>
              <th />
              {grupos.map(g => (
                <th key={g.id} colSpan={g.canais.length} style={{ padding: '8px 10px 0', textAlign: 'left', fontSize: 11, textTransform: 'uppercase', letterSpacing: '.04em', color: 'var(--gray-500)', borderLeft: '2px solid var(--gray-200)' }}>{g.id}</th>
              ))}
            </tr>
          )}
          <tr style={{ background: 'var(--gray-50)', borderBottom: '2px solid var(--gray-200)' }}>
            <th style={{ padding: '8px 10px', textAlign: 'left' }}>Produto</th>
            {canais.map(c => <th key={c} style={{ padding: '8px 10px', textAlign: 'left', whiteSpace: 'nowrap', ...(inicio(c) ? { borderLeft: '2px solid var(--gray-200)' } : {}) }}>{c}</th>)}
          </tr>
        </thead>
        <tbody>
          {linhas.map((l, i) => (
            <tr key={i} style={{ borderTop: '1px solid var(--gray-100)' }}>
              <td style={{ padding: '7px 10px', fontWeight: 600, minWidth: 180 }}>{l.rotulo}</td>
              {canais.map(c => {
                const x = l.canais[c]
                return (
                  <td key={c} style={{ padding: '7px 10px', whiteSpace: 'nowrap', ...(inicio(c) ? { borderLeft: '2px solid var(--gray-200)' } : {}) }}>
                    {x ? <><Selo classe={x.classe} /><div style={{ color: 'var(--gray-500)', marginTop: 2 }}>{fmt(x.qtd)} un. · {brl(x.mc)}/un.</div></> : <span style={{ color: 'var(--gray-300)' }}>—</span>}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Geral: cada produto com a sua posição em cada canal (a régua de cada canal é a dele) e o resumo por grupo
function Geral({ calc, gruposCom, canaisComDados }) {
  const grupos = gruposCom.map(g => ({ id: g.id, ...calc.grupos[g.id] }))
  const ms = canaisComDados.map(c => calc.matrizes[c])
  const valor = ms.reduce((t, m) => t + m.valor, 0), mc = ms.reduce((t, m) => t + m.mcTotal, 0)
  const un = ms.reduce((t, m) => t + m.totalQtd, 0)
  const produtos = new Set(ms.flatMap(m => m.linhas.map(l => l.chave))).size
  const ordem = grupos.flatMap(g => g.canais)
  const th = { padding: '8px 10px', textAlign: 'right', whiteSpace: 'nowrap' }, td = { padding: '7px 10px', textAlign: 'right', whiteSpace: 'nowrap' }
  return (
    <>
      <div className="kpi-row">
        <div className="kpi neutral"><div className="kpi-label">Produtos vendidos</div><div className="kpi-value">{produtos}</div><div className="kpi-detail">{fmt(un)} unidades</div></div>
        <div className="kpi neutral"><div className="kpi-label">Venda</div><div className="kpi-value">{brl(valor, 0)}</div><div className="kpi-detail">{canaisComDados.length} {canaisComDados.length === 1 ? 'canal' : 'canais'}</div></div>
        <div className="kpi ok"><div className="kpi-label">Margem de contribuição</div><div className="kpi-value">{brl(mc, 0)}</div><div className="kpi-detail">{valor > 0 ? pct(mc / valor) : '—'} da venda</div></div>
        <div className="kpi neutral"><div className="kpi-label">Margem média por unidade</div><div className="kpi-value">{brl(un ? mc / un : 0)}</div><div className="kpi-detail">todos os canais</div></div>
      </div>
      <div className="card" style={{ overflowX: 'auto' }}>
        <div style={{ padding: '12px 14px 4px', fontWeight: 700, fontSize: 14 }}>Por grupo de canais</div>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr style={{ background: 'var(--gray-50)', borderBottom: '2px solid var(--gray-200)' }}>
              <th style={{ ...th, textAlign: 'left' }}>Grupo</th><th style={th}>Venda</th><th style={th}>Margem</th><th style={th}>% da venda</th>
              <th style={th}>Margem/un.</th>{['estrela', 'burro', 'enigma', 'cao'].map(k => <th key={k} style={th}>{QUADRANTES[k].nome}</th>)}
            </tr>
          </thead>
          <tbody>
            {grupos.map(g => (
              <tr key={g.id} style={{ borderTop: '1px solid var(--gray-100)' }}>
                <td style={{ ...td, textAlign: 'left' }}><b>{g.id}</b><div style={{ color: 'var(--gray-500)' }}>{g.canais.join(', ')}</div></td>
                <td style={td}>{brl(g.m.valor, 0)}</td><td style={td}>{brl(g.m.mcTotal, 0)}</td>
                <td style={td}>{g.m.valor > 0 ? pct(g.m.mcTotal / g.m.valor) : '—'}</td><td style={td}>{brl(g.m.mcMedia)}</td>
                {['estrela', 'burro', 'enigma', 'cao'].map(k => <td key={k} style={td}>{g.m.linhas.filter(l => l.classe === k).length}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        <div style={{ padding: '6px 14px 12px', fontSize: 11, color: 'var(--gray-500)' }}>Classes contadas na matriz de cada grupo (o mesmo produto somado nos canais do grupo).</div>
      </div>
      <PorCanal calc={calc} canais={ordem} grupos={grupos} titulo="Posição de cada produto em cada canal" />
    </>
  )
}
