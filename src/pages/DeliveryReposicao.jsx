import { useState, useEffect, useMemo, useRef } from 'react'
import { supabase } from '../supabase'
import {
  RefreshCw, Upload, Check, AlertTriangle, PackageCheck, FileSpreadsheet, ArrowRight, ArrowLeft, CalendarClock,
  Lock, Trash2, Camera, Moon, X, Save, Image as ImageIcon,
} from 'lucide-react'
import { ocultoSazonal } from '../lib/sazonal'
import { CATEGORIAS_BASE } from '../lib/categorias'
import { lerItensVendidos } from '../lib/saipos'

// Logística › Delivery BV › Reposição (Gabriel, no celular) e Lotes e perdas (Lucas).
// A saída da geladeira vem da Saipos (avulsos + complementos); a geladeira é conferida terça e sexta
// (outro dia só abrindo uma conferência extra, com motivo); a remessa completa até o limite do produto,
// e sexta usa o limite do fim de semana. Tudo por lote (data de produção; vence = lote + 30 dias).
// Regras do relatório: Data inicial é sempre a mesma (âncora) e Data final é hoje. A venda nova é o
// total do relatório menos o do último relatório com a mesma Data inicial — exato, sem contar duas vezes
// as vendas das 19h às 21h30. Tabelas em delivery_reposicao.sql.

const VALIDADE_DIAS = 30
const CHAVE = 'delivery_reposicao_rascunho'
const DIAS_CONF = new Set([2, 5])               // terça e sexta
const MOTIVOS_EXTRA = ['Quantidade na geladeira parece errada', 'Produto sumiu', 'Pedido do Lucas', 'Outro']
const MOTIVOS_DIF = ['Não sei / sumiu', 'Perda não registrada', 'Vendido fora da Saipos', 'Contagem anterior errada']
const MOTIVOS_SOBRA = ['Não sei', 'Entrou sem registrar', 'Contagem anterior errada']
const motivosDe = dif => dif < 0 ? MOTIVOS_DIF : MOTIVOS_SOBRA
const motivoEscolhido = (motivos, sku, dif) => motivosDe(dif).includes(motivos[sku]) ? motivos[sku] : motivosDe(dif)[0]
const MOTIVOS_PERDA = ['Venceu', 'Amassado / quebrado', 'Estragou / mofo', 'Caiu / outro']
const NOME_DIA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado']

const usuarioAtual = () => { try { return JSON.parse(sessionStorage.getItem('usuario'))?.nome || '' } catch { return '' } }
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const hojeISO = () => iso(new Date())
const somaDias = (s, n) => { const d = new Date(s + 'T12:00:00'); d.setDate(d.getDate() + n); return iso(d) }
const difDias = (a, b) => Math.round((new Date(a + 'T12:00:00') - new Date(b + 'T12:00:00')) / 86400000)
const fmtData = s => s ? `${s.slice(8, 10)}/${s.slice(5, 7)}` : ''
const fmtDataLonga = s => s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : ''
const fmtHora = t => t ? new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''
const fmtR = n => `R$ ${Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
const int = v => Math.max(0, parseInt(v, 10) || 0)
const vazio = v => v === '' || v == null
const vence = lote => lote ? somaDias(lote, VALIDADE_DIAS) : null
const soma = obj => Object.values(obj || {}).reduce((s, n) => s + (n || 0), 0)
const ordemCat = c => { const i = CATEGORIAS_BASE.indexOf(c); return i < 0 ? 99 : i }
const semTabelaErr = e => /delivery_(limites|saipos|reposicoes|movimentos|estoque)/.test(e?.message || '') && /exist|find|schema/i.test(e?.message || '')

// Tira `qtd` dos lotes, do mais antigo para o mais novo (sem data conta como o mais antigo).
// Muda `lotes` no lugar. Devolve { tirado: [{ lote, q }], sobra } (sobra = não havia no estoque).
function tirarPeps(lotes, qtd) {
  const tirado = []
  let resta = qtd
  for (const l of lotes) {
    if (resta <= 0) break
    const q = Math.min(l.saldo, resta)
    if (q > 0) { l.saldo -= q; resta -= q; tirado.push({ lote: l.lote, q }) }
  }
  return { tirado, sobra: resta }
}
const ordenarLotes = ls => ls.sort((a, b) => (a.lote || '') < (b.lote || '') ? -1 : (a.lote || '') > (b.lote || '') ? 1 : 0)

// ───────────── dados da geladeira ─────────────
function useGeladeira() {
  const [d, setD] = useState({ carregando: true })
  async function carregar() {
    try {
      const [lim, embs, est, sps, ents, reps] = await Promise.all([
        supabase.from('delivery_limites').select('*'),
        supabase.from('embalagens').select('codigo, nome, categoria, ativo').eq('tipo', 'rotulo'),
        supabase.from('delivery_estoque').select('*'),
        supabase.from('delivery_saipos').select('id, data_inicial, data_final, itens, criado_em').order('criado_em', { ascending: false }).limit(60),
        supabase.from('delivery_movimentos').select('sku, lote, criado_em').eq('tipo', 'entrada').order('criado_em', { ascending: false }).limit(400),
        supabase.from('delivery_reposicoes').select('*').order('concluida_em', { ascending: false }).limit(40),
      ])
      const erro = [lim, est, sps, ents, reps].find(r => r.error)?.error
      if (erro) { setD({ carregando: false, semTabela: semTabelaErr(erro), erro: erro.message }); return }
      const embMap = Object.fromEntries((embs.data || []).map(e => [e.codigo, e]))
      const produtos = (lim.data || [])
        .filter(l => l.ativo && (!embMap[l.sku] || (embMap[l.sku].ativo && !ocultoSazonal(embMap[l.sku]))))
        .map(l => ({ ...l, nome: embMap[l.sku]?.nome || l.nome || l.sku, categoria: embMap[l.sku]?.categoria || 'Outros' }))
        .sort((a, b) => ordemCat(a.categoria) - ordemCat(b.categoria) || a.nome.localeCompare(b.nome))
      const estoque = {}
      for (const r of est.data || []) (estoque[r.sku] ??= []).push({ lote: r.lote, saldo: r.saldo })
      for (const k in estoque) ordenarLotes(estoque[k])
      const ultimaEntrada = {}
      for (const r of ents.data || []) if (r.lote && !ultimaEntrada[r.sku]) ultimaEntrada[r.sku] = r.lote
      const nomes = Object.fromEntries([...(lim.data || []).map(l => [l.sku, l.nome]), ...(embs.data || []).map(e => [e.codigo, e.nome])])
      setD({ carregando: false, produtos, limites: lim.data || [], estoque, saipos: sps.data || [], ultimaEntrada, reposicoes: reps.data || [], nomes })
    } catch (e) { setD({ carregando: false, erro: e.message || String(e) }) }
  }
  useEffect(() => { carregar() }, [])
  return [d, carregar]
}
const totalSku = (estoque, sku) => (estoque[sku] || []).reduce((s, l) => s + l.saldo, 0)

// ───────────── peças (celular primeiro) ─────────────
const Btn = ({ children, tipo = 'primary', style, ...p }) => (
  <button className={`btn btn-${tipo}`} style={{ width: '100%', justifyContent: 'center', padding: '15px 16px', fontSize: 16, borderRadius: 12, ...style }} {...p}>{children}</button>
)
const Card = ({ children, style }) => <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12, ...style }}>{children}</div>
const Titulo = ({ children, sub }) => <div><div style={{ fontSize: 18, fontWeight: 700 }}>{children}</div>{sub && <div style={{ fontSize: 13, color: 'var(--gray-500)', marginTop: 3, lineHeight: 1.5 }}>{sub}</div>}</div>
const Linha = ({ titulo, sub, direita, children }) => (
  <div style={{ padding: '11px 0', borderBottom: '1px solid var(--gray-100)' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontSize: 15, fontWeight: 600 }}>{titulo}</div>{sub && <div style={{ fontSize: 12.5, color: 'var(--gray-500)', marginTop: 3 }}>{sub}</div>}</div>
      {direita}
    </div>
    {children}
  </div>
)
function Folha({ children, onFechar }) {   // sobe de baixo, como os modais do app no celular
  return (
    <div onClick={e => e.target === e.currentTarget && onFechar?.()} style={{ position: 'fixed', inset: 0, background: 'rgba(46,24,60,.45)', zIndex: 500, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
      <div style={{ background: 'var(--white)', width: '100%', maxWidth: 560, borderRadius: '18px 18px 0 0', padding: '10px 16px calc(20px + env(safe-area-inset-bottom))', display: 'flex', flexDirection: 'column', gap: 14, maxHeight: '92dvh', overflow: 'auto' }}>
        <div style={{ width: 40, height: 4, borderRadius: 2, background: 'var(--gray-300)', alignSelf: 'center' }} />
        {children}
      </div>
    </div>
  )
}
const CabecaFolha = ({ titulo, onFechar }) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
    <Titulo>{titulo}</Titulo>
    <button className="icon-btn" onClick={onFechar} aria-label="Fechar"><X size={20} /></button>
  </div>
)
const NumInput = ({ valor, onChange, aviso, largura = 76, ...p }) => (
  <input className={`qty-input${vazio(valor) ? '' : ' filled'}`} type="number" inputMode="numeric" min={0} value={valor}
    onChange={e => onChange(e.target.value)} onFocus={e => e.target.select()}
    style={{ width: largura, fontSize: 20, padding: '10px 4px', textAlign: 'center', ...(aviso ? { borderColor: 'var(--warning)', background: 'var(--white)' } : {}) }} {...p} />
)
function Etapas({ etapas, atual }) {
  const i = etapas.indexOf(atual)
  return (
    <div>
      <div style={{ display: 'flex', gap: 4 }}>{etapas.map((x, k) => <div key={x} style={{ flex: 1, height: 5, borderRadius: 3, background: k < i ? 'var(--ok)' : k === i ? 'var(--purple)' : 'var(--gray-200)' }} />)}</div>
      <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 6 }}>Passo {i + 1} de {etapas.length} · <b style={{ color: 'var(--gray-700)' }}>{atual}</b>{i + 1 < etapas.length ? ` · depois: ${etapas[i + 1]}` : ''}</div>
    </div>
  )
}
function Carregando({ d, recarregar }) {
  if (d.carregando) return <div className="loading"><RefreshCw size={16} className="spin" /> Carregando...</div>
  if (d.semTabela) return <div className="alert-banner warning"><AlertTriangle size={16} /> As tabelas da reposição ainda não existem: rode o delivery_reposicao.sql no Supabase.</div>
  return <div className="alert-banner danger"><AlertTriangle size={16} /> {d.erro} <button className="btn btn-ghost btn-sm" onClick={recarregar}>Tentar de novo</button></div>
}

// ───────────── Reposição (Gabriel) ─────────────
const rascunhoVazio = () => ({ data: hojeISO(), passo: 'inicio', extra: null, saipos: null, contagem: {}, maisAntigo: {}, motivos: {}, guardado: {}, lotes: {}, iniciada_em: null })
function lerRascunho() {
  try { const r = JSON.parse(localStorage.getItem(CHAVE)); return r?.data === hojeISO() ? r : rascunhoVazio() } catch { return rascunhoVazio() }
}

export function Reposicao({ custos }) {
  const [d, recarregar] = useGeladeira()
  const [r, setR] = useState(lerRascunho)
  const [folha, setFolha] = useState(null)      // 'extra' | 'perda'
  const [feita, setFeita] = useState(null)      // reposição recém-salva (tela Pronto)
  const mudar = (patch) => setR(prev => {
    const novo = { ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }
    try { localStorage.setItem(CHAVE, JSON.stringify(novo)) } catch { /* sem espaço */ }
    return novo
  })
  const ir = passo => { mudar({ passo }); window.scrollTo({ top: 0 }) }

  if (d.carregando || d.erro || d.semTabela) return <Carregando d={d} recarregar={recarregar} />

  const hoje = hojeISO(), dow = new Date().getDay()
  const fds = dow === 0 || dow === 6, sexta = dow === 5
  const primeira = !d.reposicoes.length
  const conf = DIAS_CONF.has(dow) || !!r.extra || primeira
  const etapas = conf ? ['Vendas', 'Conferência', 'Remessa', 'Guardar'] : ['Vendas', 'Remessa', 'Guardar']
  const ctx = { d, r, mudar, ir, hoje, dow, sexta, primeira, conf, etapas, custos, recarregar }

  const perda = folha === 'perda' && <Perda produtos={d.produtos} estoque={d.estoque} custos={custos} onFechar={() => setFolha(null)} onFeito={recarregar} />

  if (feita) return <Pronto resumo={feita} sexta={sexta} dow={dow} onVoltar={() => setFeita(null)} />
  if (r.passo === 'vendas') return <Vendas {...ctx} />
  if (r.passo === 'conferencia' && conf) return <Conferencia {...ctx} />
  if (r.passo === 'remessa') return <Remessa {...ctx} />
  if (r.passo === 'guardar') return <Guardar {...ctx} onSalvo={res => { try { localStorage.removeItem(CHAVE) } catch { /* ok */ } setR(rascunhoVazio()); setFeita(res); recarregar(); window.scrollTo({ top: 0 }) }} />

  // ── início ──
  const ultima = d.reposicoes[0]
  const feitaHoje = d.reposicoes.find(x => x.data === hoje)
  const naGeladeira = Object.values(d.estoque).flat().reduce((s, l) => s + l.saldo, 0)
  const em5 = Object.values(d.estoque).flat().filter(l => l.lote && difDias(vence(l.lote), hoje) <= 5).reduce((s, l) => s + l.saldo, 0)
  const maisAntigo = Object.values(d.estoque).flat().map(l => l.lote).filter(Boolean).sort()[0]
  const proxConf = (() => { for (let i = 1; i <= 7; i++) { const x = (dow + i) % 7; if (DIAS_CONF.has(x)) return NOME_DIA[x] } })()

  function comecar() {
    if (new Date().getHours() < 18 && !window.confirm('A reposição é feita entre 19h e 21h, para pegar as vendas do dia. Começar agora mesmo assim?')) return
    if (feitaHoje && !window.confirm(`A reposição de hoje já foi feita às ${fmtHora(feitaHoje.concluida_em)}. Fazer outra?`)) return
    mudar({ iniciada_em: r.iniciada_em || new Date().toISOString() }); ir('vendas')
  }
  const Resumo = () => (
    <div className="kpi-row">
      <div className="kpi neutral"><div className="kpi-label">Na geladeira</div><div className="kpi-value">{naGeladeira}</div>
        <div className="kpi-detail">{ultima ? `última reposição ${NOME_DIA[new Date(ultima.data + 'T12:00:00').getDay()]} ${fmtHora(ultima.concluida_em)}` : 'nenhuma reposição ainda'}</div></div>
      <div className={`kpi ${em5 ? 'warning' : 'ok'}`}><div className="kpi-label">Vencem em 5 dias</div><div className="kpi-value">{em5}</div>
        <div className="kpi-detail">{maisAntigo ? `lote mais antigo: ${fmtData(maisAntigo)}` : 'sem lotes com data'}</div></div>
    </div>
  )
  const BtnPerda = () => <Btn tipo="ghost" onClick={() => setFolha('perda')}><Trash2 size={17} /> Registrar perda</Btn>

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--gray-600)', flexWrap: 'wrap' }}>
        <CalendarClock size={15} /> <b style={{ textTransform: 'capitalize' }}>{NOME_DIA[dow]}</b>
        {sexta && <span className="pill warning">limite do fim de semana</span>}
        {conf && !fds && <span className="pill purple">conferência{r.extra ? ' extra' : ''}</span>}
      </div>

      {fds ? (
        <Card style={{ alignItems: 'center', textAlign: 'center', padding: 24 }}>
          <Moon size={34} color="var(--purple)" />
          <Titulo sub="A geladeira foi abastecida na sexta com o limite do fim de semana. Próxima reposição: segunda, entre 19h e 21h.">Sem reposição hoje</Titulo>
        </Card>
      ) : <>
        {feitaHoje && r.passo === 'inicio' && <div className="alert-banner ok"><Check size={16} /> Reposição de hoje feita às {fmtHora(feitaHoje.concluida_em)}{feitaHoje.registrado_por ? ` por ${feitaHoje.registrado_por}` : ''}.</div>}
        <Card>
          <Titulo sub={primeira ? 'Primeira reposição: você vai contar tudo o que tem na geladeira para o sistema começar certo.'
            : `Faça entre 19h e 21h.${sexta ? ' Hoje a remessa cobre sábado, domingo e segunda.' : ''}`}>Reposição de hoje</Titulo>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {[['Vendas da Saipos', true], ['Conferência da geladeira', conf], ['Remessa e guardar', true]].map(([t, on]) => (
              <div key={t} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 14, color: on ? 'var(--gray-800)' : 'var(--gray-400)' }}>
                {on ? <Check size={16} color="var(--ok)" /> : <Lock size={15} />}<span>{t}</span>{!on && <span style={{ fontSize: 12 }}>· só terça e sexta</span>}
              </div>))}
          </div>
          <Btn onClick={comecar}><RefreshCw size={17} /> {r.iniciada_em ? 'Continuar reposição' : 'Começar reposição'}</Btn>
          {r.extra && !DIAS_CONF.has(dow) && !primeira && <button className="btn btn-ghost btn-sm" style={{ alignSelf: 'center' }} onClick={() => mudar({ extra: null, contagem: {}, motivos: {}, maisAntigo: {} })}>Cancelar a conferência extra</button>}
        </Card>
        {!conf && (
          <Card style={{ background: 'var(--gray-50)' }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}><Lock size={18} color="var(--gray-500)" style={{ marginTop: 2 }} />
              <div style={{ flex: 1 }}><div style={{ fontWeight: 600 }}>Conferência fechada hoje</div>
                <div style={{ fontSize: 13, color: 'var(--gray-500)', marginTop: 2 }}>A próxima é {proxConf}. Se notar algo errado na geladeira, abra uma conferência extra.</div></div></div>
            <Btn tipo="ghost" style={{ padding: '11px 14px', fontSize: 14 }} onClick={() => setFolha('extra')}>Abrir conferência extra</Btn>
          </Card>
        )}
      </>}
      <Resumo />
      <BtnPerda />
      {folha === 'extra' && <ExtraConf onFechar={() => setFolha(null)} onAbrir={motivo => { setFolha(null); mudar({ extra: motivo }) }} />}
      {perda}
    </div>
  )
}

function ExtraConf({ onFechar, onAbrir }) {
  const [motivo, setMotivo] = useState(MOTIVOS_EXTRA[0])
  const [outro, setOutro] = useState('')
  return (
    <Folha onFechar={onFechar}>
      <CabecaFolha titulo="Abrir conferência extra?" onFechar={onFechar} />
      <div style={{ fontSize: 14, color: 'var(--gray-600)', lineHeight: 1.5 }}>Hoje não é dia de conferência. Abra só se você viu algo errado na geladeira. O motivo fica registrado para o Lucas.</div>
      <div className="form-group" style={{ marginBottom: 0 }}><label className="form-label">O que aconteceu?</label>
        <select className="form-input" style={{ fontSize: 16, padding: 12 }} value={motivo} onChange={e => setMotivo(e.target.value)}>{MOTIVOS_EXTRA.map(m => <option key={m}>{m}</option>)}</select></div>
      {motivo === 'Outro' && <input className="form-input" style={{ fontSize: 16, padding: 12 }} placeholder="Conte rapidinho" value={outro} onChange={e => setOutro(e.target.value)} />}
      <Btn onClick={() => onAbrir(motivo === 'Outro' ? `Outro: ${outro.trim() || 'sem detalhe'}` : motivo)} disabled={motivo === 'Outro' && !outro.trim()}>Abrir conferência</Btn>
      <Btn tipo="ghost" onClick={onFechar}>Cancelar</Btn>
    </Folha>
  )
}

// Vendas novas por SKU a partir do relatório e do último relatório com a mesma Data inicial
function calcularVendas(d, saipos) {
  if (!saipos) return null
  const prev = d.saipos.find(s => s.data_inicial === saipos.inicio)
  const vendas = {}, menores = []
  for (const p of d.produtos) {
    const agora = saipos.itens[p.sku] || 0, antes = prev?.itens?.[p.sku] || 0
    if (agora < antes) menores.push(p.nome)
    vendas[p.sku] = prev ? Math.max(0, agora - antes) : 0
  }
  const fora = Object.keys(saipos.itens).filter(k => !d.produtos.some(p => p.sku === k))
  return { vendas, baseline: !prev, menores, fora, ancora: d.saipos[0]?.data_inicial || null }
}

function Vendas({ d, r, mudar, ir, hoje, conf, primeira, etapas }) {
  const [erro, setErro] = useState('')
  const [lendo, setLendo] = useState(false)
  const input = useRef()
  const ancora = d.saipos[0]?.data_inicial
  const inicioSugerido = ancora || `${hoje.slice(0, 8)}01`
  const calc = calcularVendas(d, r.saipos)

  async function escolher(e) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    setErro(''); setLendo(true)
    try {
      const s = await lerItensVendidos(await f.arrayBuffer())
      mudar({ saipos: { ...s, arquivo: f.name } })
    } catch (err) { setErro(err.message || String(err)); mudar({ saipos: null }) }
    setLendo(false)
  }

  // Bloqueios: Data final tem que ser hoje; Data inicial nova só com conferência (a contagem acerta o estoque)
  const s = r.saipos
  let bloqueio = null
  if (s && s.fim !== hoje) bloqueio = `O relatório vai até ${fmtDataLonga(s.fim)}. Exporte de novo com Data final = hoje (${fmtDataLonga(hoje)}).`
  else if (s && calc.baseline && !conf) bloqueio = `A Data inicial do relatório (${fmtDataLonga(s.inicio)}) não é a de sempre (${fmtDataLonga(ancora)}). Exporte de novo com Data inicial ${fmtDataLonga(ancora)}. Se precisar mudar a data, abra uma conferência extra.`
  const linhas = calc ? d.produtos.filter(p => calc.vendas[p.sku] > 0) : []
  const total = calc ? soma(calc.vendas) : 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 }}>
      <Etapas etapas={etapas} atual="Vendas" />
      <Card>
        <Titulo sub={<>Na Saipos: <b>Relatórios › Itens vendidos</b>, Data inicial <b>{fmtDataLonga(inicioSugerido)}</b>{ancora ? ' (sempre esta)' : ''} e Data final <b>hoje</b>. Exporte em Excel e envie aqui.</>}>Vendas da Saipos</Titulo>
        <input ref={input} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={escolher} style={{ display: 'none' }} />
        {s ? (
          <div onClick={() => input.current?.click()} style={{ border: `1.5px solid ${bloqueio ? 'var(--warning)' : 'var(--ok)'}`, borderRadius: 12, padding: 14, display: 'flex', alignItems: 'center', gap: 12, background: bloqueio ? 'var(--warning-pale)' : 'var(--ok-pale)', cursor: 'pointer' }}>
            <FileSpreadsheet size={26} color={bloqueio ? 'var(--warning)' : 'var(--ok)'} />
            <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.arquivo}</div>
              <div style={{ fontSize: 12, color: bloqueio ? 'var(--warning)' : 'var(--ok)' }}>{fmtData(s.inicio)} a {fmtData(s.fim)} · {s.naoReconhecidos.length ? `${s.naoReconhecidos.length} item(ns) não reconhecido(s)` : 'todos os itens reconhecidos'}</div></div>
            <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>trocar</span>
          </div>
        ) : (
          <Btn tipo="ghost" onClick={() => input.current?.click()} disabled={lendo} style={{ border: '1.5px dashed var(--gray-300)', padding: 20 }}>
            {lendo ? <><RefreshCw size={18} className="spin" /> Lendo...</> : <><Upload size={18} /> Enviar relatório da Saipos</>}
          </Btn>
        )}
        {erro && <div className="alert-banner danger"><AlertTriangle size={15} /> {erro}</div>}
        {bloqueio && <div className="alert-banner warning"><AlertTriangle size={15} /> {bloqueio}</div>}
        {s && !bloqueio && <>
          {calc.baseline && <div className="alert-banner info"><Check size={15} /> {primeira ? 'Primeiro relatório: ele vira a base das próximas reposições. Hoje a conferência acerta o estoque.' : 'Data inicial nova: este relatório vira a base. Hoje a conferência acerta o estoque.'}</div>}
          {!!calc.menores.length && <div className="alert-banner warning"><AlertTriangle size={15} /> Este relatório tem menos vendas que o último enviado ({calc.menores.slice(0, 3).join(', ')}). Confira se é o arquivo de hoje.</div>}
          {!!s.naoReconhecidos.length && <div style={{ fontSize: 12.5, color: 'var(--gray-500)' }}>Não reconhecidos (avise o Lucas): {s.naoReconhecidos.join(' · ')}</div>}
          {!calc.baseline && (linhas.length ? <>
            <div>{linhas.map(p => <Linha key={p.sku} titulo={p.nome} sub="vendido desde a última reposição" direita={<span style={{ fontSize: 18, fontWeight: 800 }}>−{calc.vendas[p.sku]}</span>} />)}</div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700 }}><span>Total a descontar</span><span>−{total}</span></div>
          </> : <div style={{ fontSize: 14, color: 'var(--gray-500)' }}>Nenhuma venda nova desde a última reposição.</div>)}
        </>}
      </Card>
      <Btn onClick={() => ir(conf ? 'conferencia' : 'remessa')} disabled={!s || !!bloqueio}>Continuar <ArrowRight size={17} /></Btn>
      <Btn tipo="ghost" onClick={() => ir('inicio')}><ArrowLeft size={16} /> Voltar</Btn>
    </div>
  )
}

// Estoque esperado por SKU depois das vendas
const esperadoDe = (d, vendas, sku) => Math.max(0, totalSku(d.estoque, sku) - (vendas?.[sku] || 0))

function Conferencia({ d, r, mudar, ir, primeira, etapas }) {
  const calc = calcularVendas(d, r.saipos)
  const [erro, setErro] = useState('')
  const semData = sku => primeira || (d.estoque[sku] || []).some(l => !l.lote && l.saldo > 0)
  function continuar() {
    const faltam = d.produtos.filter(p => vazio(r.contagem[p.sku]))
    if (faltam.length) { setErro(`Falta contar: ${faltam.map(p => p.nome).join(', ')}. Se não tem nenhum, digite 0.`); return }
    setErro(''); ir('remessa')
  }
  function proximo(e) {
    if (e.key !== 'Enter') return
    e.preventDefault()
    document.querySelector(`[data-ordem="${+e.currentTarget.dataset.ordem + 1}"]`)?.focus()
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 }}>
      <Etapas etapas={etapas} atual="Conferência" />
      {r.extra && <div className="alert-banner info"><Lock size={15} /> Conferência extra: {r.extra}</div>}
      <Card>
        <Titulo sub={primeira ? 'Conte cada produto na geladeira e digite. Se souber, coloque a data de produção do mais antigo.' : 'Conte cada produto na geladeira e digite. O sistema mostra se bate.'}>Conferência da geladeira</Titulo>
        <div>{d.produtos.map((p, i) => {
          const esp = esperadoDe(d, calc.baseline ? null : calc.vendas, p.sku)
          const v = r.contagem[p.sku], dif = vazio(v) || primeira || calc.baseline ? 0 : int(v) - esp
          return (
            <Linha key={p.sku} titulo={p.nome}
              sub={primeira ? 'conte e digite' : <>esperado {esp} {vazio(v) ? null : dif ? <span className={`pill ${dif < 0 ? 'warning' : 'purple'}`} style={{ marginLeft: 4 }}>{dif < 0 ? `faltam ${-dif}` : `sobram ${dif}`}</span> : <span className="pill ok" style={{ marginLeft: 4 }}>ok</span>}</>}
              direita={<NumInput valor={v ?? ''} aviso={!!dif} data-ordem={i} enterKeyHint="next" onKeyDown={proximo} aria-label={`${p.nome} na geladeira`}
                onChange={x => mudar(prev => ({ contagem: { ...prev.contagem, [p.sku]: x } }))} />}>
              {!!dif && <select className="form-input" style={{ marginTop: 8, fontSize: 15, padding: 10 }} value={motivoEscolhido(r.motivos, p.sku, dif)}
                onChange={e => mudar(prev => ({ motivos: { ...prev.motivos, [p.sku]: e.target.value } }))}>
                {motivosDe(dif).map(m => <option key={m}>{m}</option>)}</select>}
              {semData(p.sku) && int(v) > 0 && <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 13, color: 'var(--gray-500)' }}>
                Produção do mais antigo
                <input type="date" className="form-input" style={{ flex: 1, fontSize: 16, padding: 8 }} value={r.maisAntigo[p.sku] || ''} max={hojeISO()}
                  onChange={e => mudar(prev => ({ maisAntigo: { ...prev.maisAntigo, [p.sku]: e.target.value } }))} /></label>}
            </Linha>)
        })}</div>
      </Card>
      {erro && <div className="alert-banner danger"><AlertTriangle size={15} /> {erro}</div>}
      <Btn onClick={continuar}>Salvar conferência <ArrowRight size={17} /></Btn>
      <Btn tipo="ghost" onClick={() => ir('vendas')}><ArrowLeft size={16} /> Voltar</Btn>
    </div>
  )
}

// Linhas da remessa: tem agora, limite do dia, quanto levar
function linhasRemessa(d, r, conf, sexta) {
  const calc = calcularVendas(d, r.saipos)
  return d.produtos.map(p => {
    const tem = conf ? int(r.contagem[p.sku]) : esperadoDe(d, calc?.vendas, p.sku)
    const limite = sexta ? p.limite_sexta : p.limite_normal
    return { p, tem, limite, levar: Math.max(0, limite - tem) }
  })
}

function Remessa({ d, r, ir, conf, sexta, etapas }) {
  const linhas = linhasRemessa(d, r, conf, sexta)
  const total = linhas.reduce((s, x) => s + x.levar, 0)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 }}>
      <Etapas etapas={etapas} atual="Remessa" />
      {sexta && <div className="alert-banner warning"><CalendarClock size={16} /> Hoje é sexta: a remessa já usa o limite do fim de semana (sábado, domingo e segunda).</div>}
      <Card>
        <Titulo sub={total ? 'Separe no estoque de cima, sempre o lote mais antigo de cada sabor.' : 'Tudo no limite: hoje não precisa levar nada.'}>Levar {total} unidade{total === 1 ? '' : 's'}</Titulo>
        <div>{linhas.map(({ p, tem, limite, levar }) => <Linha key={p.sku} titulo={p.nome} sub={`tem ${tem} · limite ${limite}`}
          direita={levar ? <div style={{ textAlign: 'center', minWidth: 58, padding: '6px 4px', borderRadius: 10, background: 'var(--purple-pale)' }}>
            <div style={{ fontSize: 24, fontWeight: 800, color: 'var(--purple)', lineHeight: 1 }}>{levar}</div><div style={{ fontSize: 10, color: 'var(--purple)', fontWeight: 600 }}>levar</div></div>
            : <span className="pill neutral">{tem > limite ? 'acima' : 'cheio'}</span>} />)}</div>
      </Card>
      <Btn onClick={() => ir('guardar')}>{total ? 'Separei, vou descer' : 'Continuar'} <ArrowRight size={17} /></Btn>
      <Btn tipo="ghost" onClick={() => ir(conf ? 'conferencia' : 'vendas')}><ArrowLeft size={16} /> Voltar</Btn>
    </div>
  )
}

function Guardar({ d, r, mudar, ir, hoje, sexta, conf, primeira, etapas, custos, onSalvo }) {
  const [erro, setErro] = useState('')
  const [salvando, setSalvando] = useState(false)
  const linhas = linhasRemessa(d, r, conf, sexta).filter(x => x.levar > 0)
  const qtd = x => vazio(r.guardado[x.p.sku]) ? x.levar : int(r.guardado[x.p.sku])
  const lote = x => r.lotes[x.p.sku] ?? d.ultimaEntrada[x.p.sku] ?? ''
  const semLote = linhas.filter(x => qtd(x) > 0 && !lote(x))
  const comLote = linhas.find(x => lote(x))

  async function salvar() {
    if (semLote.length) { setErro(`Falta a data de produção (lote) de: ${semLote.map(x => x.p.nome).join(', ')}.`); return }
    setErro(''); setSalvando(true)
    const quem = usuarioAtual(), s = r.saipos, calc = calcularVendas(d, s)
    const guardado = Object.fromEntries(linhas.map(x => [x.p.sku, qtd(x)]))
    try {
      // 1. relatório da Saipos
      const { data: sp, error: e1 } = await supabase.from('delivery_saipos').insert({
        data_inicial: s.inicio, data_final: s.fim, itens: s.itens, nao_reconhecidos: s.naoReconhecidos, arquivo: s.arquivo, enviado_por: quem,
      }).select('id').single()
      if (e1) throw e1
      // 2. movimentos da geladeira (calculados antes de gravar a reposição)
      const movs = [], vendas = {}, diferencas = {}, excedente = {}
      const mov = (sku, lote, tipo, quantidade, motivo) => movs.push({ data: hoje, sku, lote: lote || null, tipo, quantidade, motivo: motivo || null, custo_unitario: custos?.[sku] ?? null, registrado_por: quem })
      for (const p of d.produtos) {
        const lotes = (d.estoque[p.sku] || []).map(l => ({ ...l }))
        const v = calc.vendas[p.sku] || 0
        if (v > 0) {
          const { tirado, sobra } = tirarPeps(lotes, v)
          tirado.forEach(t => mov(p.sku, t.lote, 'venda', -t.q, 'Saipos'))
          vendas[p.sku] = v - sobra
          if (sobra) excedente[p.sku] = sobra
        }
        if (conf) {
          const nulo = lotes.find(l => !l.lote && l.saldo > 0), data = r.maisAntigo[p.sku]
          if (data && nulo) {   // estoque sem data ganha a data do mais antigo
            mov(p.sku, null, 'lote', -nulo.saldo, 'data do mais antigo'); mov(p.sku, data, 'lote', nulo.saldo, 'data do mais antigo')
            lotes.push({ lote: data, saldo: nulo.saldo }); nulo.saldo = 0; ordenarLotes(lotes)
          }
          const tem = lotes.reduce((t, l) => t + l.saldo, 0), dif = int(r.contagem[p.sku]) - tem
          const semBase = calc.baseline && !primeira   // vendas desde o último relatório não são conhecidas
          const motivo = primeira ? 'estoque inicial' : semBase ? 'vendas sem base (Data inicial nova)' : motivoEscolhido(r.motivos, p.sku, dif)
          if (dif < 0) tirarPeps(lotes, -dif).tirado.forEach(t => mov(p.sku, t.lote, semBase ? 'venda' : 'conferencia', -t.q, motivo))
          if (dif > 0) {
            const novo = data || [...lotes].reverse().find(l => l.lote)?.lote || null
            mov(p.sku, novo, 'conferencia', dif, motivo)
          }
          if (dif && !primeira && !semBase) diferencas[p.sku] = dif
        }
        const g = guardado[p.sku] || 0
        if (g > 0) mov(p.sku, r.lotes[p.sku] ?? d.ultimaEntrada[p.sku], 'entrada', g, null)
      }
      const remessa = Object.fromEntries(linhas.map(x => [x.p.sku, x.levar]))
      const faltou = Object.fromEntries(linhas.filter(x => qtd(x) < x.levar).map(x => [x.p.sku, x.levar - qtd(x)]))
      const estoqueFinal = d.produtos.reduce((t, p) => t + totalSku(d.estoque, p.sku), 0) + movs.reduce((t, m) => t + m.quantidade, 0)
      const resumo = { vendas, diferencas, remessa, guardado, faltou, excedente, estoque_final: estoqueFinal, baseline: calc.baseline, primeira }
      // 3. reposição + movimentos
      const { data: rep, error: e2 } = await supabase.from('delivery_reposicoes').insert({
        data: hoje, limite: sexta ? 'sexta' : 'normal', conferencia: conf, conferencia_extra: r.extra, saipos_id: sp.id,
        resumo, registrado_por: quem, iniciada_em: r.iniciada_em,
      }).select('id, concluida_em').single()
      if (e2) { await supabase.from('delivery_saipos').delete().eq('id', sp.id); throw e2 }
      if (movs.length) {
        const { error: e3 } = await supabase.from('delivery_movimentos').insert(movs.map(m => ({ ...m, reposicao_id: rep.id })))
        if (e3) { await supabase.from('delivery_reposicoes').delete().eq('id', rep.id); await supabase.from('delivery_saipos').delete().eq('id', sp.id); throw e3 }
      }
      onSalvo({ ...resumo, concluida_em: rep.concluida_em, quem })
    } catch (e) { setErro('Não consegui salvar: ' + (e.message || e)); setSalvando(false) }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 }}>
      <Etapas etapas={etapas} atual="Guardar" />
      <Card style={{ background: 'var(--purple-ghost)', borderColor: 'var(--purple-pale)' }}>
        {['Puxe os antigos para a frente', 'Coloque os novos atrás, na fileira do sabor', 'Não passe da etiqueta de limite'].map((t, i) =>
          <div key={t} style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 14 }}><span className="avatar" style={{ width: 26, height: 26, fontSize: 12, flexShrink: 0 }}>{i + 1}</span>{t}</div>)}
      </Card>
      {linhas.length ? (
        <Card>
          <Titulo sub="Mude o número só se levou diferente do sugerido. O lote é a data de produção da etiqueta.">O que você guardou</Titulo>
          <div>{linhas.map(x => {
            const q = qtd(x), dif = q !== x.levar
            return (
              <Linha key={x.p.sku} titulo={x.p.nome}
                sub={<>sugerido {x.levar}{q < x.levar && <span className="pill warning" style={{ marginLeft: 6 }}>faltou no estoque</span>}</>}
                direita={<NumInput valor={vazio(r.guardado[x.p.sku]) ? String(x.levar) : r.guardado[x.p.sku]} aviso={dif} largura={70} aria-label={`${x.p.nome} guardado`}
                  onChange={v => mudar(prev => ({ guardado: { ...prev.guardado, [x.p.sku]: v } }))} />}>
                {q > 0 && <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 13, color: 'var(--gray-500)' }}>
                  Lote
                  <input type="date" className="form-input" max={hoje} style={{ flex: 1, fontSize: 16, padding: 8, ...(lote(x) ? {} : { borderColor: 'var(--warning)' }) }}
                    value={lote(x)} onChange={e => mudar(prev => ({ lotes: { ...prev.lotes, [x.p.sku]: e.target.value } }))} aria-label={`${x.p.nome} lote`} />
                  {lote(x) && <span style={{ fontSize: 12, whiteSpace: 'nowrap' }}>vence {fmtData(vence(lote(x)))}</span>}
                </label>}
              </Linha>)
          })}</div>
          {semLote.length > 0 && comLote && <Btn tipo="ghost" style={{ padding: 11, fontSize: 14 }}
            onClick={() => mudar(prev => ({ lotes: { ...prev.lotes, ...Object.fromEntries(semLote.map(x => [x.p.sku, lote(comLote)])) } }))}>
            Usar o lote {fmtData(lote(comLote))} nos {semLote.length} sem data</Btn>}
        </Card>
      ) : <Card><Titulo sub="Nada para guardar hoje. Confirme para registrar as vendas e a conferência.">Geladeira cheia</Titulo></Card>}
      {erro && <div className="alert-banner danger"><AlertTriangle size={15} /> {erro}</div>}
      <Btn onClick={salvar} disabled={salvando}>{salvando ? <><RefreshCw size={17} className="spin" /> Salvando...</> : <><PackageCheck size={18} /> Confirmar reposição</>}</Btn>
      <Btn tipo="ghost" onClick={() => ir('remessa')} disabled={salvando}><ArrowLeft size={16} /> Voltar</Btn>
    </div>
  )
}

function Pronto({ resumo, sexta, dow, onVoltar }) {
  const difs = Object.entries(resumo.diferencas || {})
  const proxConf = (() => { for (let i = 1; i <= 7; i++) { const x = (dow + i) % 7; if (DIAS_CONF.has(x)) return NOME_DIA[x] } })()
  const faltou = soma(resumo.faltou)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 }}>
      <Card style={{ alignItems: 'center', textAlign: 'center', padding: 24 }}>
        <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'var(--ok-pale)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Check size={30} color="var(--ok)" /></div>
        <Titulo sub={`Registrada às ${fmtHora(resumo.concluida_em)}${resumo.quem ? ` por ${resumo.quem}` : ''}.`}>Reposição feita</Titulo>
      </Card>
      <div className="kpi-row">
        <div className={`kpi ${faltou ? 'warning' : 'ok'}`}><div className="kpi-label">Na geladeira</div><div className="kpi-value">{resumo.estoque_final}</div><div className="kpi-detail">{faltou ? `faltaram ${faltou} no estoque` : 'tudo no limite'}</div></div>
        <div className="kpi neutral"><div className="kpi-label">Vendas descontadas</div><div className="kpi-value">{soma(resumo.vendas)}</div><div className="kpi-detail">{resumo.baseline ? 'relatório base' : 'Saipos'}</div></div>
        <div className={`kpi ${difs.length ? 'warning' : 'ok'}`}><div className="kpi-label">Diferença</div><div className="kpi-value">{difs.reduce((s, [, n]) => s + Math.abs(n), 0)}</div><div className="kpi-detail">{difs.length ? `${difs.length} produto(s)` : 'nada'}</div></div>
        <div className="kpi neutral"><div className="kpi-label">Próxima</div><div className="kpi-value" style={{ fontSize: 19 }}>{sexta ? 'segunda' : 'amanhã'}</div><div className="kpi-detail">19h · conferência {proxConf}</div></div>
      </div>
      <Btn tipo="ghost" onClick={onVoltar}>Voltar ao início</Btn>
    </div>
  )
}

// Foto da perda: reduz para ~900px em JPEG antes de guardar
async function reduzirFoto(file) {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise((ok, falha) => { const i = new Image(); i.onload = () => ok(i); i.onerror = falha; i.src = url })
    const k = Math.min(1, 900 / Math.max(img.width, img.height))
    const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k)
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    return c.toDataURL('image/jpeg', 0.7)
  } finally { URL.revokeObjectURL(url) }
}

function Perda({ produtos, estoque, custos, onFechar, onFeito }) {
  const comEstoque = produtos.filter(p => totalSku(estoque, p.sku) > 0)
  const [sku, setSku] = useState(comEstoque[0]?.sku || '')
  const lotes = (estoque[sku] || []).filter(l => l.saldo > 0)
  const [lote, setLote] = useState(lotes[0]?.lote ?? null)
  const [qtd, setQtd] = useState(1)
  const [motivo, setMotivo] = useState(null)
  const [foto, setFoto] = useState(null)
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState('')
  const [ok, setOk] = useState(null)
  const fotoRef = useRef()
  const saldoLote = lotes.find(l => l.lote === lote)?.saldo || 0
  const nome = produtos.find(p => p.sku === sku)?.nome

  function trocarSku(s) { setSku(s); const ls = (estoque[s] || []).filter(l => l.saldo > 0); setLote(ls[0]?.lote ?? null); setQtd(1) }
  async function salvar() {
    if (!motivo) { setErro('Escolha o motivo.'); return }
    setErro(''); setSalvando(true)
    const { error } = await supabase.from('delivery_movimentos').insert({
      data: hojeISO(), sku, lote, tipo: 'perda', quantidade: -qtd, motivo, foto, custo_unitario: custos?.[sku] ?? null, registrado_por: usuarioAtual(),
    })
    setSalvando(false)
    if (error) { setErro('Não consegui salvar: ' + error.message); return }
    setOk(`${qtd} ${nome}${lote ? ` (lote ${fmtData(lote)})` : ''} saí${qtd === 1 ? 'u' : 'ram'} da geladeira como perda: ${motivo.toLowerCase()}.`)
    onFeito()
  }
  function outra() { setOk(null); setMotivo(null); setFoto(null); setQtd(1) }

  return (
    <Folha onFechar={onFechar}>
      <CabecaFolha titulo="Registrar perda" onFechar={onFechar} />
      {ok ? <>
        <div className="alert-banner ok"><Check size={16} /> {ok}</div>
        <Btn tipo="ghost" onClick={outra}>Registrar outra</Btn><Btn onClick={onFechar}>Fechar</Btn>
      </> : !comEstoque.length ? <div style={{ color: 'var(--gray-500)' }}>A geladeira está vazia no sistema.</div> : <>
        <div className="form-group" style={{ marginBottom: 0 }}><label className="form-label">Produto</label>
          <select className="form-input" style={{ fontSize: 16, padding: 12 }} value={sku} onChange={e => trocarSku(e.target.value)}>
            {comEstoque.map(p => <option key={p.sku} value={p.sku}>{p.nome}</option>)}</select></div>
        <div className="form-group" style={{ marginBottom: 0 }}><label className="form-label">Lote</label>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 8 }}>{lotes.map(l => {
            const on = l.lote === lote, venc = l.lote && vence(l.lote) <= hojeISO()
            return <button key={l.lote || 'sem'} type="button" onClick={() => { setLote(l.lote); setQtd(q => Math.min(q, l.saldo)) }}
              style={{ textAlign: 'left', padding: 10, borderRadius: 10, cursor: 'pointer', border: `1.5px solid ${on ? 'var(--purple)' : 'var(--gray-200)'}`, background: on ? 'var(--purple-ghost)' : 'var(--white)' }}>
              <div style={{ fontWeight: 700 }}>{l.lote ? fmtData(l.lote) : 'sem data'}</div>
              <div style={{ fontSize: 12, color: venc ? 'var(--danger)' : 'var(--gray-500)' }}>{l.saldo} na geladeira{venc ? ' · vencido' : ''}</div></button>
          })}</div></div>
        <div className="form-group" style={{ marginBottom: 0 }}><label className="form-label">Quantidade</label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button type="button" className="btn btn-ghost" style={{ width: 52, height: 52, fontSize: 24, justifyContent: 'center' }} onClick={() => setQtd(q => Math.max(1, q - 1))}>−</button>
            <input className="qty-input filled" inputMode="numeric" value={qtd} onChange={e => setQtd(Math.min(saldoLote || 1, Math.max(1, int(e.target.value))))} style={{ width: 80, fontSize: 24, padding: 10, textAlign: 'center' }} />
            <button type="button" className="btn btn-ghost" style={{ width: 52, height: 52, fontSize: 24, justifyContent: 'center' }} onClick={() => setQtd(q => Math.min(saldoLote || 1, q + 1))}>+</button>
          </div></div>
        <div className="form-group" style={{ marginBottom: 0 }}><label className="form-label">Motivo</label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>{MOTIVOS_PERDA.map(m => {
            const on = m === motivo
            return <button key={m} type="button" onClick={() => setMotivo(m)} style={{ padding: '12px 10px', borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: 'pointer', border: `1.5px solid ${on ? 'var(--danger)' : 'var(--gray-200)'}`, background: on ? 'var(--danger-pale)' : 'var(--white)', color: on ? 'var(--danger)' : 'var(--gray-700)' }}>{m}</button>
          })}</div></div>
        <input ref={fotoRef} type="file" accept="image/*" capture="environment" style={{ display: 'none' }}
          onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) try { setFoto(await reduzirFoto(f)) } catch { setErro('Não consegui ler a foto.') } }} />
        {foto ? <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <img src={foto} alt="Foto da perda" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 10 }} />
          <button type="button" className="btn btn-ghost" onClick={() => setFoto(null)}>Tirar a foto</button></div>
          : <button type="button" className="btn btn-ghost" style={{ justifyContent: 'center', padding: 12 }} onClick={() => fotoRef.current?.click()}><Camera size={17} /> Tirar foto (opcional)</button>}
        {erro && <div className="alert-banner danger"><AlertTriangle size={15} /> {erro}</div>}
        <Btn style={{ background: 'var(--danger)', borderColor: 'var(--danger)' }} onClick={salvar} disabled={salvando || !saldoLote}>
          {salvando ? <><RefreshCw size={17} className="spin" /> Salvando...</> : <><Trash2 size={17} /> Registrar perda de {qtd}</>}</Btn>
      </>}
    </Folha>
  )
}

// ───────────── Lotes e perdas (Lucas) ─────────────
const FAIXAS = [
  { id: 'vencido', rotulo: 'Vencido', cor: 'var(--danger)', ate: -1 },
  { id: 'd5', rotulo: 'Vence em até 5 dias', cor: 'var(--warning)', ate: 5 },
  { id: 'd10', rotulo: '6 a 10 dias', cor: '#d9a441', ate: 10 },
  { id: 'd20', rotulo: '11 a 20 dias', cor: '#7fb894', ate: 20 },
  { id: 'd30', rotulo: '21 a 30 dias', cor: 'var(--ok)', ate: 999 },
]
const faixaDe = dias => FAIXAS.find(f => dias <= f.ate) || FAIXAS.at(-1)

export function LotesPerdas({ custos }) {
  const [d, recarregar] = useGeladeira()
  const [movs, setMovs] = useState(null)
  const [foto, setFoto] = useState(null)
  const [lims, setLims] = useState({})
  const [salvandoLim, setSalvandoLim] = useState(false)
  async function carregarMovs() {
    const { data, error } = await supabase.from('delivery_movimentos').select('id, data, sku, lote, tipo, quantidade, motivo, registrado_por, criado_em, custo_unitario, foto')
      .in('tipo', ['perda', 'conferencia']).gte('data', somaDias(hojeISO(), -45)).order('criado_em', { ascending: false }).limit(300)
    // estoque inicial e ajuste de Data inicial nova não são perda nem diferença de verdade
    setMovs(error ? [] : (data || []).filter(m => !/^(estoque inicial|vendas sem base)/.test(m.motivo || '')))
  }
  useEffect(() => { carregarMovs() }, [])
  useEffect(() => { if (d.limites) setLims(Object.fromEntries(d.limites.map(l => [l.sku, { n: String(l.limite_normal), s: String(l.limite_sexta), a: l.ativo }]))) }, [d.limites])

  const hoje = hojeISO()
  const lotes = useMemo(() => {
    if (!d.estoque) return []
    return Object.entries(d.estoque).flatMap(([sku, ls]) => ls.filter(l => l.saldo > 0).map(l => ({
      sku, nome: d.nomes?.[sku] || sku, lote: l.lote, saldo: l.saldo, vence: vence(l.lote), dias: l.lote ? difDias(vence(l.lote), hoje) : null,
    }))).sort((a, b) => (a.dias ?? 999) - (b.dias ?? 999))
  }, [d.estoque, d.nomes, hoje])

  if (d.carregando || d.erro || d.semTabela) return <Carregando d={d} recarregar={recarregar} />

  const total = lotes.reduce((s, l) => s + l.saldo, 0)
  const comData = lotes.filter(l => l.lote)
  const semData = total - comData.reduce((s, l) => s + l.saldo, 0)
  const vencidos = comData.filter(l => l.dias < 0).reduce((s, l) => s + l.saldo, 0)
  const em5 = comData.filter(l => l.dias >= 0 && l.dias <= 5).reduce((s, l) => s + l.saldo, 0)
  const idade = comData.length ? comData.reduce((s, l) => s + l.saldo * difDias(hoje, l.lote), 0) / comData.reduce((s, l) => s + l.saldo, 0) : null
  const mes = hoje.slice(0, 7)
  const perdasMes = (movs || []).filter(m => m.tipo === 'perda' && m.data.startsWith(mes))
  const perdasUn = perdasMes.reduce((s, m) => s - m.quantidade, 0)
  const perdasR = perdasMes.reduce((s, m) => s - m.quantidade * (parseFloat(m.custo_unitario) || custos?.[m.sku] || 0), 0)
  const porMotivo = Object.entries(perdasMes.reduce((o, m) => ({ ...o, [m.motivo]: (o[m.motivo] || 0) - m.quantidade }), {})).sort((a, b) => b[1] - a[1])
  const faixas = FAIXAS.map(f => ({ ...f, un: comData.filter(l => faixaDe(l.dias).id === f.id).reduce((s, l) => s + l.saldo, 0) }))
  const maxFaixa = Math.max(1, ...faixas.map(f => f.un), semData)
  const perto = lotes.filter(l => l.lote && l.dias <= 10)
  const extras = d.reposicoes.filter(x => x.conferencia_extra && x.data >= somaDias(hoje, -7))
  const porProduto = d.produtos.map(p => ({ p, ls: (d.estoque[p.sku] || []).filter(l => l.saldo > 0), tot: totalSku(d.estoque, p.sku) })).filter(x => x.tot > 0)

  async function salvarLimites() {
    setSalvandoLim(true)
    const linhas = d.limites.map(l => ({ sku: l.sku, nome: l.nome, limite_normal: int(lims[l.sku]?.n), limite_sexta: int(lims[l.sku]?.s), ativo: !!lims[l.sku]?.a, atualizado_em: new Date().toISOString() }))
    const { error } = await supabase.from('delivery_limites').upsert(linhas, { onConflict: 'sku' })
    setSalvandoLim(false)
    if (error) alert('Não consegui salvar: ' + error.message); else recarregar()
  }
  async function verFoto(m) { setFoto(m.foto) }
  const limMudou = d.limites.some(l => String(l.limite_normal) !== lims[l.sku]?.n || String(l.limite_sexta) !== lims[l.sku]?.s || l.ativo !== lims[l.sku]?.a)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {extras.map(x => <div key={x.id} className="alert-banner warning"><Lock size={15} /> Conferência extra em {fmtData(x.data)}{x.registrado_por ? ` por ${x.registrado_por}` : ''}: {x.conferencia_extra}</div>)}
      <div className="kpi-row">
        <div className={`kpi ${vencidos ? 'danger' : em5 ? 'warning' : 'ok'}`}><div className="kpi-label">Vencem em até 5 dias</div><div className="kpi-value">{em5}</div><div className="kpi-detail">{vencidos ? `${vencidos} já vencido(s)` : 'nenhum vencido'}</div></div>
        <div className="kpi neutral"><div className="kpi-label">Na geladeira</div><div className="kpi-value">{total}</div><div className="kpi-detail">{comData.length} lote(s){semData ? ` · ${semData} sem data` : ''}</div></div>
        <div className={`kpi ${idade > 15 ? 'warning' : 'ok'}`}><div className="kpi-label">Idade média</div><div className="kpi-value">{idade == null ? '—' : `${Math.round(idade)} dias`}</div><div className="kpi-detail">de {VALIDADE_DIAS} de validade</div></div>
        <div className={`kpi ${perdasUn ? 'warning' : 'ok'}`}><div className="kpi-label">Perdas no mês</div><div className="kpi-value">{fmtR(perdasR)}</div><div className="kpi-detail">{perdasUn} un.{porMotivo.length ? ` · ${porMotivo.slice(0, 2).map(([m, n]) => `${n} ${m.toLowerCase()}`).join(', ')}` : ''}</div></div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14 }}>
        <Card>
          <Titulo sub="Unidades na geladeira por quanto falta para vencer (lote + 30 dias)">Validade da geladeira</Titulo>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {[...faixas, ...(semData ? [{ id: 'sem', rotulo: 'Sem data', cor: 'var(--gray-300)', un: semData }] : [])].map(f => (
              <div key={f.id} style={{ display: 'grid', gridTemplateColumns: '130px 1fr 36px', alignItems: 'center', gap: 10, fontSize: 13 }}>
                <span style={{ color: 'var(--gray-600)' }}>{f.rotulo}</span>
                <div style={{ height: 14, background: 'var(--gray-100)', borderRadius: 7, overflow: 'hidden' }}><div style={{ width: `${(f.un / maxFaixa) * 100}%`, height: '100%', background: f.cor, borderRadius: 7 }} /></div>
                <b style={{ textAlign: 'right' }}>{f.un}</b>
              </div>))}
          </div>
        </Card>
        <Card>
          <Titulo sub="Vencidos e lotes que vencem nos próximos 10 dias">Perto de vencer</Titulo>
          {perto.length ? <div>{perto.map(l => (
            <Linha key={l.sku + l.lote} titulo={l.nome} sub={`lote ${fmtData(l.lote)} · ${l.saldo} un.`}
              direita={<span className={`pill ${l.dias < 0 ? 'danger' : l.dias <= 5 ? 'warning' : 'neutral'}`} style={{ whiteSpace: 'nowrap' }}>
                {l.dias < 0 ? `venceu ${fmtData(l.vence)}` : l.dias === 0 ? 'vence hoje' : `vence ${fmtData(l.vence)} · ${l.dias}d`}</span>} />))}</div>
            : <div style={{ fontSize: 14, color: 'var(--ok)' }}><Check size={15} style={{ verticalAlign: -2 }} /> Nada vence nos próximos 10 dias.</div>}
        </Card>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14 }}>
        <Card>
          <Titulo>Lotes na geladeira</Titulo>
          {porProduto.length ? <div>{porProduto.map(({ p, ls, tot }) => (
            <Linha key={p.sku} titulo={p.nome}
              sub={<span style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 2 }}>{ls.map(l => <span key={l.lote || 'sem'} className={`pill ${l.lote && difDias(vence(l.lote), hoje) <= 5 ? 'warning' : 'neutral'}`}>{l.lote ? fmtData(l.lote) : 'sem data'} · {l.saldo}</span>)}</span>}
              direita={<span style={{ fontSize: 12, color: 'var(--gray-500)', whiteSpace: 'nowrap' }}>{tot} / {p.limite_normal}</span>} />))}</div>
            : <div style={{ fontSize: 14, color: 'var(--gray-500)' }}>Nenhum lote ainda: começa na primeira reposição.</div>}
        </Card>
        <Card>
          <Titulo sub="Últimos 45 dias">Perdas e diferenças</Titulo>
          {movs == null ? <div className="loading"><RefreshCw size={14} className="spin" /></div> : movs.length ? <div>{movs.map(m => (
            <Linha key={m.id} titulo={d.nomes?.[m.sku] || m.sku}
              sub={<>{NOME_DIA[new Date(m.data + 'T12:00:00').getDay()].slice(0, 3)} {fmtData(m.data)} · {m.tipo === 'perda' ? 'perda' : 'conferência'} · {m.motivo}{m.registrado_por ? ` · ${m.registrado_por}` : ''}
                {m.foto && <button className="btn btn-ghost btn-sm" style={{ marginLeft: 6, padding: '2px 8px' }} onClick={() => verFoto(m)}><ImageIcon size={13} /> foto</button>}</>}
              direita={<span className={`pill ${m.tipo === 'perda' ? 'danger' : m.quantidade < 0 ? 'warning' : 'purple'}`}>{m.quantidade > 0 ? '+' : '−'}{Math.abs(m.quantidade)}</span>} />))}</div>
            : <div style={{ fontSize: 14, color: 'var(--gray-500)' }}>Nenhuma perda ou diferença registrada.</div>}
        </Card>
      </div>

      <Card>
        <Titulo sub="Vendas descontadas, o que foi guardado e o que faltou no estoque de cima">Últimas reposições</Titulo>
        {d.reposicoes.length ? <div>{d.reposicoes.slice(0, 15).map(x => {
          const s = x.resumo || {}, dif = Object.values(s.diferencas || {}).reduce((t, n) => t + Math.abs(n), 0), fal = soma(s.faltou)
          return <Linha key={x.id} titulo={<>{NOME_DIA[new Date(x.data + 'T12:00:00').getDay()].slice(0, 3)} {fmtData(x.data)} · {fmtHora(x.concluida_em)}{x.registrado_por ? ` · ${x.registrado_por}` : ''}</>}
            sub={<>vendas −{soma(s.vendas)} · guardou {soma(s.guardado)} · ficou {s.estoque_final ?? '—'}{x.limite === 'sexta' ? ' · limite fim de semana' : ''}{x.conferencia ? ` · conferência${x.conferencia_extra ? ' extra' : ''}` : ''}</>}
            direita={<span style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' }}>{fal > 0 && <span className="pill warning">faltou {fal}</span>}{dif > 0 && <span className="pill purple">dif. {dif}</span>}</span>} />
        })}</div> : <div style={{ fontSize: 14, color: 'var(--gray-500)' }}>Nenhuma reposição ainda.</div>}
      </Card>

      <Card>
        <Titulo sub="Quanto deixar de cada produto na geladeira. Sexta usa o limite do fim de semana (cobre sáb+dom+seg).">Limites da geladeira</Titulo>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 64px 64px 44px', gap: '6px 8px', alignItems: 'center', fontSize: 13 }}>
          <span style={{ color: 'var(--gray-400)', fontWeight: 600, fontSize: 11 }}>Produto</span><span style={{ color: 'var(--gray-400)', fontWeight: 600, fontSize: 11, textAlign: 'center' }}>Normal</span>
          <span style={{ color: 'var(--gray-400)', fontWeight: 600, fontSize: 11, textAlign: 'center' }}>Sexta</span><span style={{ color: 'var(--gray-400)', fontWeight: 600, fontSize: 11, textAlign: 'center' }}>Ativo</span>
          {[...d.limites].sort((a, b) => b.limite_normal - a.limite_normal || (d.nomes[a.sku] || a.sku).localeCompare(d.nomes[b.sku] || b.sku)).map(l => [
            <span key={l.sku + 'n'} style={{ opacity: lims[l.sku]?.a ? 1 : .45 }}>{d.nomes[l.sku] || l.nome || l.sku}</span>,
            ...['n', 's'].map(k => <input key={l.sku + k} className="form-input" type="number" inputMode="numeric" min={0} style={{ fontSize: 16, padding: '6px 4px', textAlign: 'center' }}
              value={lims[l.sku]?.[k] ?? ''} onChange={e => setLims(p => ({ ...p, [l.sku]: { ...p[l.sku], [k]: e.target.value } }))} />),
            <input key={l.sku + 'a'} type="checkbox" style={{ width: 20, height: 20, justifySelf: 'center' }} checked={!!lims[l.sku]?.a} onChange={e => setLims(p => ({ ...p, [l.sku]: { ...p[l.sku], a: e.target.checked } }))} />,
          ])}
        </div>
        <button className="btn btn-primary" style={{ alignSelf: 'flex-start' }} onClick={salvarLimites} disabled={!limMudou || salvandoLim}>
          {salvandoLim ? <><RefreshCw size={14} className="spin" /> Salvando...</> : <><Save size={14} /> Salvar limites</>}</button>
      </Card>

      {foto && <Folha onFechar={() => setFoto(null)}><CabecaFolha titulo="Foto da perda" onFechar={() => setFoto(null)} /><img src={foto} alt="Foto da perda" style={{ width: '100%', borderRadius: 12 }} /></Folha>}
    </div>
  )
}
