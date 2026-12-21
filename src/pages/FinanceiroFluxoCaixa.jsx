import { useState, useEffect, useMemo, Fragment } from 'react'
import { supabase } from '../supabase'
import { RefreshCw, ChevronDown, ChevronRight, AlertTriangle } from 'lucide-react'
import { montar, sinalCaixa, mesAnterior } from '../lib/dreLaricas'

// Financeiro › Fluxo de caixa: cascata do dinheiro que entrou e saiu no período, pelo extrato do Bling
// (dre_caixa_lancamentos) classificado no plano de contas da DRE (mesma regra da DRE › Caixa: montar(d, 'caixa')).
// A soma dos degraus = movimento do extrato no período.

const fmt = (n, d = 0) => Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d })
const brl = (v, d = 0) => (v < -0.004 ? '−' : '') + 'R$ ' + fmt(Math.abs(v), d)
const brlSinal = v => (v > 0.004 ? '+ ' : v < -0.004 ? '− ' : '') + 'R$ ' + fmt(Math.abs(v))
const pct = v => isFinite(v) ? fmt(v * 100, 1) + '%' : '—'
const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']
const rotuloMes = m => `${MESES[+m.slice(5, 7) - 1]}/${m.slice(2, 4)}`
const somaMeses = (m, n) => { const d = new Date(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` }
const mesHoje = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 7)

// Cores (validadas para daltonismo): entrada, saída, total
const COR = { entrada: '#2f7fb5', saida: '#dd5446', total: '#8d3050' }

async function buscarTudo(montarQ) {
  const out = []
  for (let de = 0; ; de += 1000) {
    const { data, error } = await montarQ().range(de, de + 999)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < 1000) return out
  }
}

// Degraus da cascata: grupos do plano de contas da DRE, na ordem em que o dinheiro sai
const DEGRAUS = [
  { id: 'rec', nome: 'Recebido das vendas', grupos: ['rec'], extra: ['_semrec'], entrada: true },
  { id: 'ded', nome: 'Impostos (DAS)', grupos: ['ded'] },
  { id: 'cmv', nome: 'Compras de matéria-prima e embalagem', grupos: ['cmv'] },
  { id: 'vc', nome: 'Taxas, cartão e frete', grupos: ['vc'] },
  { id: 'vm', nome: 'Marketing (mídia, influenciadores, ativação)', grupos: ['vm'] },
  { id: 'vo', nome: 'Manutenção, utensílios e outras variáveis', grupos: ['vo'] },
  { id: 'fo', nome: 'Equipe, aluguel, energia e sistemas', grupos: ['fo'] },
  { id: 'fa', nome: 'Pró-labore, contabilidade e administrativo', grupos: ['fa'] },
  { id: 'fm', nome: 'Agência e equipe de marketing', grupos: ['fm'] },
  { id: 'fc', nome: 'Equipe comercial', grupos: ['fc'] },
  { id: '_sem', nome: 'Saídas sem classificação', grupos: [], extra: ['_sem'], aviso: true },
  { id: 'fin', nome: 'Juros, tarifas e rendimentos', grupos: ['fin'], misto: true },
  { id: '=op', nome: 'Sobrou da operação', total: true },
  { id: 'inv', nome: 'Equipamentos e obras', grupos: ['inv'] },
  { id: 'aporte', nome: 'Aportes e outras entradas', contas: ['fora.aporte'], misto: true },
  { id: 'ajuste', nome: 'Ajustes de saldo no Bling (sem dinheiro)', contas: ['fora.ajuste'], misto: true, aviso: true },
  { id: 'transf', nome: 'Transferências entre contas', contas: ['fora.transf'], misto: true },
  { id: '=fim', nome: 'Variação do caixa no período', total: true },
]
// grupos cujo valor na visão caixa é entrada (o resto é saída)
const POSITIVO = new Set(['rec', 'fora'])

const PRESETS = [
  ['Mês atual', () => { const m = mesHoje(); return [m, m] }],
  ['Mês passado', () => { const m = mesAnterior(mesHoje()); return [m, m] }],
  ['Últimos 3 meses', () => { const f = mesAnterior(mesHoje()); return [somaMeses(f, -2), f] }],
  ['Últimos 6 meses', () => { const f = mesAnterior(mesHoje()); return [somaMeses(f, -5), f] }],
  ['Ano', () => { const m = mesHoje(); return [m.slice(0, 4) + '-01', m] }],
]

export default function FinanceiroFluxoCaixa() {
  const [[ini, fim], setPeriodo] = useState(PRESETS[2][1])
  const [dados, setDados] = useState(null)
  const [loading, setLoading] = useState(true)
  const [erro, setErro] = useState('')

  async function load() {
    setLoading(true); setErro('')
    try {
      const [plano, regras, classif, caixa, saldos] = await Promise.all([
        buscarTudo(() => supabase.from('dre_plano').select('*').order('grupo').order('ordem')),
        buscarTudo(() => supabase.from('dre_regras').select('*')),
        buscarTudo(() => supabase.from('dre_classificacao').select('*')),
        buscarTudo(() => supabase.from('dre_caixa_lancamentos').select('*').gte('mes', ini).lte('mes', fim).order('data')),
        buscarTudo(() => supabase.from('dre_saldos').select('mes, conta, saldo').in('mes', [mesAnterior(ini), fim])),
      ])
      setDados({ ini, fim, plano, regras, classif, caixa, saldos })
    } catch (e) { setErro(e?.message || String(e)); setDados(null) }
    setLoading(false)
  }
  useEffect(() => { if (ini && fim && ini <= fim) load() }, [ini, fim])   // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="card card-pad" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ fontWeight: 800, fontSize: 15 }}>Fluxo de caixa</div>
        <input type="month" className="form-input" value={ini} onChange={e => e.target.value && setPeriodo([e.target.value, e.target.value > fim ? e.target.value : fim])} style={{ width: 160 }} />
        <span style={{ color: 'var(--gray-500)' }}>até</span>
        <input type="month" className="form-input" value={fim} onChange={e => e.target.value && setPeriodo([e.target.value < ini ? e.target.value : ini, e.target.value])} style={{ width: 160 }} />
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {PRESETS.map(([nome, f]) => { const [a, b] = f(); const ativo = a === ini && b === fim
            return <button key={nome} className={`btn btn-sm ${ativo ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setPeriodo([a, b])}>{nome}</button> })}
        </div>
        <div style={{ flex: 1 }} />
        <button className="btn btn-ghost btn-sm" onClick={load} disabled={loading} title="Recarregar"><RefreshCw size={13} className={loading ? 'spin' : ''} /></button>
      </div>
      {erro && <div className="alert-banner danger">{erro}</div>}
      {loading && !dados && <div className="loading"><RefreshCw size={14} className="spin" /></div>}
      {dados && <Cascata dados={dados} />}
    </div>
  )
}

function Cascata({ dados }) {
  const [aberto, setAberto] = useState(null)
  const [foco, setFoco] = useState(null)
  const r = useMemo(() => calcularCascata(dados), [dados])
  const { linhas, recebido, saidasOp, sobraOp, variacao, fornecedores, porMes, semClass, saldoIni, saldoFim, nMeses } = r
  const mesAtualNoPeriodo = dados.fim >= mesHoje()

  if (!dados.caixa.length) return <div className="card card-pad" style={{ color: 'var(--gray-600)' }}>Nenhum lançamento de caixa importado entre {rotuloMes(dados.ini)} e {rotuloMes(dados.fim)}. Importe o extrato em Financeiro › Importar e classificar.</div>

  // Escala horizontal: do menor ao maior acumulado (sempre incluindo o zero)
  const pontos = linhas.flatMap(l => [l.de, l.ate]).concat(0)
  const lo = Math.min(...pontos), hi = Math.max(...pontos), span = hi - lo || 1
  const x = v => ((v - lo) / span) * 100

  return (
    <>
      <div className="kpi-row">
        <div className="kpi neutral"><div className="kpi-label">Entrou das vendas</div><div className="kpi-value">{brl(recebido)}</div>
          <div className="kpi-detail">{nMeses > 1 ? `${brl(recebido / nMeses)} por mês` : rotuloMes(dados.ini)}</div></div>
        <div className="kpi warning"><div className="kpi-label">Saiu na operação</div><div className="kpi-value">{brl(saidasOp)}</div>
          <div className="kpi-detail">{pct(saidasOp / recebido)} do que entrou</div></div>
        <div className={`kpi ${sobraOp >= 0 ? 'ok' : 'danger'}`}><div className="kpi-label">{sobraOp >= 0 ? 'Sobrou da operação' : 'Faltou na operação'}</div><div className="kpi-value">{brl(Math.abs(sobraOp))}</div>
          <div className="kpi-detail">{pct(sobraOp / recebido)} do que entrou</div></div>
        <div className="kpi neutral"><div className="kpi-label">Variação do caixa</div><div className="kpi-value">{brl(variacao)}</div>
          <div className="kpi-detail">{saldoIni != null && saldoFim != null ? `bancos: ${brl(saldoIni)} → ${brl(saldoFim)}` : 'com investimentos, aportes e ajustes'}</div></div>
      </div>

      {mesAtualNoPeriodo && <div className="alert-banner">O mês atual ainda está aberto: só entra o que já foi importado do Bling.</div>}
      {semClass.n > 0 && <div className="alert-banner warning"><AlertTriangle size={14} /> {semClass.n} lançamento(s) sem classificação ({brl(semClass.valor)}). Classifique em Financeiro › DRE › Lançamentos para a cascata ficar certa.</div>}

      <div className="card">
        <div className="card-pad" style={{ paddingBottom: 4 }}>
          <div style={{ fontWeight: 800, fontSize: 15 }}>Para onde foi o dinheiro</div>
          <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>
            Do que entrou das vendas, cada degrau mostra o que saiu. Clique num degrau para ver as contas e os fornecedores.
          </div>
          <div style={{ display: 'flex', gap: 14, fontSize: 12, color: 'var(--gray-600)', marginTop: 8, flexWrap: 'wrap' }}>
            {[['entrada', 'Entrada'], ['saida', 'Saída'], ['total', 'Resultado']].map(([k, n]) => (
              <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><span style={{ width: 12, height: 12, borderRadius: 3, background: COR[k] }} />{n}</span>))}
          </div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="table" style={{ width: '100%', minWidth: 720, borderCollapse: 'collapse' }}>
            <thead><tr style={{ fontSize: 11, color: 'var(--gray-500)', textAlign: 'left' }}>
              <th style={{ padding: '6px 12px', width: '30%' }}>Degrau</th><th style={{ padding: '6px 12px' }} aria-label="Cascata" />
              <th style={{ padding: '6px 12px', textAlign: 'right', width: 130 }}>Valor</th><th style={{ padding: '6px 12px', textAlign: 'right', width: 90 }}>% do recebido</th>
            </tr></thead>
            <tbody>
              {linhas.map((l, i) => {
                const tipo = l.total ? 'total' : l.valor >= 0 ? 'entrada' : 'saida'
                const a = Math.min(l.de, l.ate), b = Math.max(l.de, l.ate)
                const podeAbrir = !l.total && l.itens.length > 0
                const ativo = foco === l.id || aberto === l.id
                return (
                  <Fragment key={l.id}>
                    <tr onMouseEnter={() => setFoco(l.id)} onMouseLeave={() => setFoco(null)} onClick={() => podeAbrir && setAberto(aberto === l.id ? null : l.id)}
                      style={{ cursor: podeAbrir ? 'pointer' : 'default', background: ativo ? 'var(--purple-ghost)' : l.total ? 'var(--gray-50)' : undefined, borderTop: l.total ? '1px solid var(--gray-200)' : undefined }}>
                      <td style={{ padding: '7px 12px', fontWeight: l.total ? 800 : 500, fontSize: 13 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          {podeAbrir ? (aberto === l.id ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : <span style={{ width: 13 }} />}
                          {l.nome}{l.aviso && <AlertTriangle size={12} color="var(--warning)" style={{ marginLeft: 4 }} />}
                        </span>
                      </td>
                      <td style={{ padding: '7px 12px' }}>
                        <div style={{ position: 'relative', height: 22 }}>
                          <div style={{ position: 'absolute', left: `${x(0)}%`, top: -7, bottom: -7, width: 1, background: 'var(--gray-300)' }} />
                          {i > 0 && <div style={{ position: 'absolute', left: `${x(l.de)}%`, top: -7, height: 7, width: 0, borderLeft: '1px dashed var(--gray-400)' }} />}
                          <div title={`${l.nome}: ${brlSinal(l.total ? l.ate : l.valor)}`} style={{
                            position: 'absolute', left: `${x(a)}%`, width: `max(2px, ${x(b) - x(a)}%)`, top: 0, bottom: 0,
                            background: COR[tipo], borderRadius: 4, opacity: foco && !ativo ? 0.55 : 1, transition: 'opacity .12s',
                          }} />
                        </div>
                      </td>
                      <td style={{ padding: '7px 12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: l.total ? 800 : 600, fontSize: 13, whiteSpace: 'nowrap' }}>
                        {l.total ? brl(l.ate) : brlSinal(l.valor)}
                      </td>
                      <td style={{ padding: '7px 12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 12, color: 'var(--gray-500)' }}>
                        {l.id === 'rec' ? '100%' : pct(Math.abs(l.total ? l.ate : l.valor) / recebido)}
                      </td>
                    </tr>
                    {aberto === l.id && <tr><td colSpan={4} style={{ padding: '4px 12px 12px 30px', background: 'var(--purple-ghost)' }}><Detalhe l={l} recebido={recebido} /></td></tr>}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 12 }}>
        <div className="card card-pad">
          <div style={{ fontWeight: 800, fontSize: 15 }}>Maiores saídas por fornecedor</div>
          <div style={{ fontSize: 12, color: 'var(--gray-500)', margin: '2px 0 10px' }}>Operação, sem transferências, aportes e ajustes</div>
          <Ranking itens={fornecedores.slice(0, 15)} total={saidasOp} recebido={recebido} />
        </div>
        {porMes.length > 1 && <div className="card card-pad">
          <div style={{ fontWeight: 800, fontSize: 15 }}>Mês a mês</div>
          <div style={{ fontSize: 12, color: 'var(--gray-500)', margin: '2px 0 10px' }}>Entrou das vendas, saiu na operação e o que sobrou</div>
          <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
            <thead><tr style={{ fontSize: 11, color: 'var(--gray-500)' }}>
              <th style={{ textAlign: 'left', padding: '4px 6px' }}>Mês</th><th style={{ textAlign: 'right', padding: '4px 6px' }}>Entrou</th>
              <th style={{ textAlign: 'right', padding: '4px 6px' }}>Saiu</th><th style={{ textAlign: 'right', padding: '4px 6px' }}>Sobrou</th><th style={{ textAlign: 'right', padding: '4px 6px' }}>%</th>
            </tr></thead>
            <tbody>{porMes.map(m => (
              <tr key={m.mes} style={{ borderTop: '1px solid var(--gray-100)' }}>
                <td style={{ padding: '5px 6px' }}>{rotuloMes(m.mes)}</td>
                <td style={{ padding: '5px 6px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{brl(m.entrou)}</td>
                <td style={{ padding: '5px 6px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{brl(m.saiu)}</td>
                <td style={{ padding: '5px 6px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 700, color: m.sobrou < 0 ? 'var(--danger)' : 'var(--ok)' }}>{brl(m.sobrou)}</td>
                <td style={{ padding: '5px 6px', textAlign: 'right', fontSize: 12, color: 'var(--gray-500)' }}>{pct(m.sobrou / m.entrou)}</td>
              </tr>))}
            </tbody>
          </table>
        </div>}
      </div>
    </>
  )
}

// Contas e fornecedores de um degrau
function Detalhe({ l, recebido }) {
  const contas = Object.values(l.itens.reduce((acc, it) => {
    const c = acc[it.conta] ||= { nome: it.nomeConta, valor: 0, n: 0 }; c.valor += it.ef; c.n++; return acc
  }, {})).sort((a, b) => Math.abs(b.valor) - Math.abs(a.valor))
  const forn = agruparFornecedor(l.itens)
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16, fontSize: 12 }}>
      <div>
        <div style={{ fontWeight: 700, color: 'var(--gray-600)', margin: '6px 0' }}>Por conta</div>
        {contas.map(c => <div key={c.nome} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '3px 0', borderBottom: '1px solid var(--gray-100)' }}>
          <span>{c.nome} <span style={{ color: 'var(--gray-400)' }}>· {c.n}</span></span>
          <span style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{brlSinal(c.valor)} <span style={{ color: 'var(--gray-400)' }}>{pct(Math.abs(c.valor) / recebido)}</span></span>
        </div>)}
      </div>
      <div>
        <div style={{ fontWeight: 700, color: 'var(--gray-600)', margin: '6px 0' }}>Por fornecedor / origem</div>
        {forn.slice(0, 12).map(f => <div key={f.nome} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '3px 0', borderBottom: '1px solid var(--gray-100)' }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={f.nome}>{f.nome} <span style={{ color: 'var(--gray-400)' }}>· {f.n}</span></span>
          <span style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{brlSinal(f.valor)}</span>
        </div>)}
        {forn.length > 12 && <div style={{ color: 'var(--gray-400)', marginTop: 4 }}>+ {forn.length - 12} outros</div>}
      </div>
    </div>
  )
}

function Ranking({ itens, total, recebido }) {
  const max = Math.max(...itens.map(i => i.saiu), 1)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
      {itens.map(f => (
        <div key={f.nome} title={`${f.nome}: ${brl(f.saiu)} em ${f.n} pagamento(s) · ${pct(f.saiu / total)} das saídas · ${pct(f.saiu / recebido)} do recebido`}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.nome} <span style={{ color: 'var(--gray-400)' }}>· {f.conta}</span></span>
            <span style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', fontWeight: 600 }}>{brl(f.saiu)} <span style={{ color: 'var(--gray-400)', fontWeight: 400 }}>{pct(f.saiu / recebido)}</span></span>
          </div>
          <div style={{ height: 8, background: 'var(--gray-100)', borderRadius: 4, marginTop: 3 }}>
            <div style={{ width: `${(f.saiu / max) * 100}%`, height: '100%', background: COR.saida, borderRadius: 4 }} />
          </div>
        </div>
      ))}
    </div>
  )
}

const nomeFornecedor = l => (l.nome || '').trim() || (l.historico || '').trim().slice(0, 40) || l.categoria || 'Sem nome'
function agruparFornecedor(itens) {
  const m = {}
  for (const it of itens) { const k = nomeFornecedor(it.l); const f = m[k] ||= { nome: k, valor: 0, n: 0 }; f.valor += it.ef; f.n++ }
  return Object.values(m).sort((a, b) => Math.abs(b.valor) - Math.abs(a.valor))
}

// ── Cálculo ──────────────────────────────────────────────────────────────────
// ef = efeito no caixa (+ entrou, − saiu). Soma de todos os degraus = movimento do extrato no período.
export function calcularCascata(dados) {
  const { plano, caixa } = dados
  const planoDe = Object.fromEntries(plano.map(p => [p.id, p]))
  const v = montar(dados, 'caixa')
  const itensDe = contas => contas.flatMap(k => (v[k]?.itens || []).map(it => ({
    ...it, conta: k, ef: it.sinal * (+it.l.valor),
    nomeConta: planoDe[k]?.nome?.replace(/\s*\((fechamento de estoque|R\$ por pedido)\)\s*$/, '') || (k === '_sem' ? 'Sem classificação' : k === '_semrec' ? 'Entrada sem classificação' : k),
  })))
  const contasDoGrupo = g => plano.filter(p => p.grupo === g).map(p => p.id)
  const linhas = []
  let acum = 0
  for (const dg of DEGRAUS) {
    if (dg.total) {
      linhas.push({ ...dg, nome: dg.id === '=op' && acum < 0 ? 'Faltou na operação' : dg.nome, de: 0, ate: acum, itens: [] })
      continue
    }
    const contas = [...(dg.grupos || []).flatMap(contasDoGrupo), ...(dg.contas || []), ...(dg.extra || [])]
    const itens = itensDe(contas)
    const valor = itens.reduce((t, it) => t + it.ef, 0)
    if (!itens.length || (Math.abs(valor) < 0.5 && !dg.entrada)) continue
    linhas.push({ ...dg, valor, de: acum, ate: acum + valor, itens })
    acum += valor
  }
  const recebido = linhas.find(l => l.id === 'rec')?.valor || 0
  const op = linhas.find(l => l.id === '=op')?.ate || 0
  const variacao = caixa.reduce((t, l) => t + sinalCaixa(l) * (+l.valor), 0)

  // Saídas da operação (sem investimentos, aportes, ajustes e transferências)
  const opIds = new Set(DEGRAUS.slice(1, DEGRAUS.findIndex(d => d.id === '=op')).map(d => d.id))
  const itensOp = linhas.filter(l => opIds.has(l.id)).flatMap(l => l.itens)
  const saidasOp = -itensOp.reduce((t, it) => t + it.ef, 0)
  const forn = {}
  for (const it of itensOp) {
    const k = nomeFornecedor(it.l), f = forn[k] ||= { nome: k, saiu: 0, n: 0, contas: {} }
    f.saiu -= it.ef; f.n++; f.contas[it.nomeConta] = (f.contas[it.nomeConta] || 0) - it.ef
  }
  const fornecedores = Object.values(forn).filter(f => f.saiu > 0.5)
    .map(f => ({ ...f, conta: Object.entries(f.contas).sort((a, b) => b[1] - a[1])[0][0] }))
    .sort((a, b) => b.saiu - a.saiu)

  // Mês a mês (mesma regra, só operação)
  const recIds = new Set(linhas.find(l => l.id === 'rec')?.itens.map(it => it.l) || [])
  const opSet = new Set(itensOp.map(it => it.l))
  const meses = {}
  for (const l of caixa) {
    const m = meses[l.mes] ||= { mes: l.mes, entrou: 0, saiu: 0 }
    const ef = sinalCaixa(l) * (+l.valor)
    if (recIds.has(l)) m.entrou += ef
    else if (opSet.has(l)) m.saiu -= ef
  }
  const porMes = Object.values(meses).sort((a, b) => a.mes.localeCompare(b.mes)).map(m => ({ ...m, sobrou: m.entrou - m.saiu }))

  const sem = [...(v._sem?.itens || []), ...(v._semrec?.itens || [])]
  const somaSaldo = mes => { const s = dados.saldos.filter(x => x.mes === mes); return s.length ? s.reduce((t, x) => t + +x.saldo, 0) : null }
  let nMeses = 0; for (let m = dados.ini; m <= dados.fim; m = somaMeses(m, 1)) nMeses++
  return {
    linhas, recebido, saidasOp, sobraOp: op, variacao, fornecedores, porMes, nMeses,
    semClass: { n: sem.length, valor: sem.reduce((t, it) => t + +it.l.valor, 0) },
    saldoIni: somaSaldo(mesAnterior(dados.ini)), saldoFim: somaSaldo(dados.fim),
  }
}
