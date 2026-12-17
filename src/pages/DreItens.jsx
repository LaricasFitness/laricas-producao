import { useState } from 'react'
import { supabase } from '../supabase'
import { GRUPOS, classificar, regraDe } from '../lib/dreLaricas'
import { ORIGENS_FRETE } from '../lib/fretes'

// Lançamentos que somam uma linha da DRE (mês ou ano), com a troca da conta na hora: o lançamento do Bling
// (só ele, em dre_classificacao, ou a regra da categoria, em dre_regras), o lançamento manual e o rateio.
// Usado no Financeiro › DRE (linha aberta) e na DRE do ano (clique no valor do mês).

const fmt = (n, d = 2) => Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d })
const brl = v => (v < 0 ? '−' : '') + 'R$ ' + fmt(Math.abs(v))
const dt = s => s ? `${s.slice(8, 10)}/${s.slice(5, 7)}` : '—'
const usuario = () => { try { return JSON.parse(sessionStorage.getItem('usuario')) || {} } catch { return {} } }
const erroMsg = e => /fechado/i.test(e?.message || '') ? 'O mês está fechado.' : /does not exist|schema cache|42P01/i.test(e?.message || '') ? 'Aplique o dre_laricas.sql no Supabase.' : (e?.message || String(e))

export const COMO = { manual: ['à mão', 'warning'], fornecedor: ['regra do fornecedor', 'purple'], categoria: ['regra da categoria', 'neutral'] }

export function OpcoesConta({ plano }) {
  return GRUPOS.map(g => <optgroup key={g.id} label={g.nome}>{plano.filter(p => p.grupo === g.id && p.ativo !== false).map(p => <option key={p.id} value={p.id}>{p.nome}</option>)}</optgroup>)
}

// Descrição de um item (DRE, auditoria)
export function DescItem({ x }) {
  if (x.tipo === 'planilha') return <span style={{ fontSize: 11, color: 'var(--gray-500)' }}>muda na planilha</span>
  if (x.tipo === 'receita') return <>{x.r.canal} <span className="pill neutral">{x.parte}</span></>
  if (x.tipo === 'receitaLiq') return <>{x.r.canal}: bruto {brl(+x.r.bruto)} − descontos {brl(+x.r.descontos)} − comissão {brl(+x.r.comissao)}</>
  if (x.tipo === 'cmv') return <>Fechamento de estoque: {x.c.nome} {x.c.ef_origem === 'calculado' && <span className="pill warning">estoque final calculado</span>}{x.c.ef_origem === 'producao' && <span className="pill warning">pela produção</span>}</>
  if (x.tipo === 'envio') return <>{fmt(x.pedidos, 0)} pedidos × R$ {fmt(x.valor / x.pedidos)} por pedido</>
  if (x.tipo === 'sacola') return <>Ativação: {fmt(x.pedidos, 0)} vendas × 1 sacola de R$ {fmt(x.unit)}</>
  if (x.tipo === 'manual') return <>Manual: {x.m.descricao}</>
  if (x.tipo === 'frete') return <>Fretes {ORIGENS_FRETE[x.f.origem]}: {x.f.envios} lançamento(s) pela data do envio <span style={{ color: 'var(--gray-500)' }}>({x.f.docs.join(', ')})</span></>
  if (x.tipo === 'estorno') return <>Reembolso recebido: {dt(x.l.data)} · <b>{x.l.nome}</b> · {x.l.historico || x.l.categoria} <span className="pill neutral">reduz a despesa</span></>
  if (x.tipo === 'rateio') return <>Rateio: {x.r.descricao} <span className="pill neutral">parcela {x.parcela}/{x.r.parcelas}</span></>
  if (x.tipo === 'planilha') return <>DRE gerencial (planilha): {x.p.descricao} <span className="pill neutral">linha {x.p.linha}</span></>
  if (x.tipo === 'cmvmkt') return <>Produtos sem venda: {x.g.nome} ({x.g.pedidos} pedido(s), custo da ficha)</>
  if (x.tipo === 'anuncio') return <>Anúncios {x.x.canal} {x.x.unidade} (descontados do repasse)</>
  const l = x.l
  return <>
    <span style={{ color: 'var(--gray-500)' }}>{x.tipo === 'pagar' ? `comp. ${dt(l.competencia)} · venc. ${dt(l.vencimento)}` : `${dt(l.data)} · ${l.banco}`}</span> · <b>{l.nome || '—'}</b>
    {(l.observacoes || l.historico) && <span style={{ color: 'var(--gray-500)' }}> · {l.observacoes || l.historico}</span>}
    <span style={{ color: 'var(--gray-400)' }}> · {l.categoria || 'sem categoria'}</span>
    {x.c?.como && <span className={`pill ${COMO[x.c.como][1]}`} style={{ marginLeft: 4 }}>{COMO[x.c.como][0]}{x.c.como === 'manual' && x.c.por ? ` · ${x.c.por}` : ''}</span>}
  </>
}

// Lançamento do Bling: só ele (dre_classificacao) ou, se o usuário quiser, a regra que vale para ele (todos os
// lançamentos da categoria, em todos os meses). conta vazia = volta para a regra.
export async function mudarContaBling(l, origem, conta, d, { perguntarRegra = true } = {}) {
  const nomeConta = id => d.plano.find(p => p.id === id)?.nome || id
  const regra = regraDe(l, d.regras)
  const atual = classificar(l, origem, d)
  if (perguntarRegra && conta && l.categoria && atual.como !== 'manual' && window.confirm(
    `Mudar também a regra ${regra ? `"${regra.categoria}${regra.fornecedor ? ' + ' + regra.fornecedor : ''}"` : `da categoria "${l.categoria}"`} para ${nomeConta(conta)}?\n\n` +
    `OK: todos os lançamentos ${regra?.fornecedor ? 'desse fornecedor nessa categoria' : 'dessa categoria'}, em todos os meses, vão para ${nomeConta(conta)}.\n` +
    `Cancelar: muda só este lançamento.`)) {
    const { error } = regra
      ? await supabase.from('dre_regras').update({ conta }).eq('id', regra.id)
      : await supabase.from('dre_regras').insert({ categoria: l.categoria, fornecedor: null, conta, so_caixa: false })
    if (error) throw error
    return
  }
  if (!conta) { const { error } = await supabase.from('dre_classificacao').delete().eq('origem', origem).eq('id_bling', String(l.id_bling)); if (error) throw error; return }
  const { error } = await supabase.from('dre_classificacao').upsert({ origem, id_bling: String(l.id_bling), conta, por: usuario().nome || null, em: new Date().toISOString() }, { onConflict: 'origem,id_bling' })
  if (error) throw error
}

const sel = { fontSize: 12, padding: '3px 6px', maxWidth: 250 }

// Conta do item, editável quando dá para mudar na hora
function ContaDoItem({ x, d, fechado, onSalvo, visao }) {
  const [salvando, setSalvando] = useState(false)
  const nome = id => d.plano.find(p => p.id === id)?.nome || id
  const rodar = async f => { setSalvando(true); try { await f(); onSalvo?.() } catch (e) { alert(erroMsg(e)) } setSalvando(false) }
  if (['pagar', 'caixa', 'estorno'].includes(x.tipo)) {
    const origem = x.tipo === 'pagar' ? 'pagar' : 'caixa', c = x.c || classificar(x.l, origem, d)
    return <select className="form-input" style={sel} value={c.como === 'manual' ? c.conta : ''} disabled={fechado || salvando || !x.l.id_bling}
      title={fechado ? 'Mês fechado' : !x.l.id_bling ? 'Lançamento importado por arquivo: atualize do Bling para poder classificar um a um' : 'Trocar a conta deste lançamento'}
      onChange={e => rodar(() => mudarContaBling(x.l, origem, e.target.value, d))}>
      <option value="">{c.conta && c.como !== 'manual' ? `pela regra: ${nome(c.conta)}` : '— sem classificação —'}</option>
      <OpcoesConta plano={d.plano} />
    </select>
  }
  if (x.tipo === 'manual') return <select className="form-input" style={sel} value={x.m.conta} disabled={fechado || salvando}
    onChange={e => rodar(async () => { const { error } = await supabase.from('dre_manuais').update({ conta: e.target.value }).eq('id', x.m.id); if (error) throw error })}>
    <OpcoesConta plano={d.plano} /></select>
  if (x.tipo === 'rateio') return <select className="form-input" style={sel} value={x.r.conta} disabled={fechado || salvando}
    title="Vale para todas as parcelas do rateio"
    onChange={e => rodar(async () => { const { error } = await supabase.from('dre_rateios').update({ conta: e.target.value }).eq('id', x.r.id); if (error) throw error })}>
    <OpcoesConta plano={d.plano} /></select>
  if (x.tipo === 'receita') return <span style={{ fontSize: 11, color: 'var(--gray-500)' }}>{visao === 'competencia' ? 'muda na aba Receitas' : ''}</span>
  return null
}

// Tabela dos itens de uma linha (v[conta].itens)
export function ItensConta({ itens, d, fechado, onSalvo, visao = 'competencia', recuo = 34 }) {
  const editavel = itens.some(x => ['pagar', 'caixa', 'estorno', 'manual', 'rateio', 'receita', 'planilha'].includes(x.tipo))
  return <table style={{ width: '100%', fontSize: 12 }}><tbody>{itens.slice().sort((a, b) => b.valor - a.valor).map((x, i) => (
    <tr key={i}>
      <td style={{ padding: `4px 10px 4px ${recuo}px` }}><DescItem x={x} visao={visao} /></td>
      {editavel && <td style={{ padding: '4px 6px', whiteSpace: 'nowrap' }}><ContaDoItem x={x} d={d} fechado={fechado} onSalvo={onSalvo} visao={visao} /></td>}
      <td style={{ textAlign: 'right', padding: '4px 10px', whiteSpace: 'nowrap' }}>{brl(x.valor)}</td>
    </tr>))}
  </tbody></table>
}

// ── R$ / % do faturamento / os dois ───────────────────────────────────────────
// Mesma escolha na DRE do mês e na do ano (fica gravada no navegador). % sobre o faturamento bruto do mês.
export const MODOS_VALOR = [['rs', 'R$'], ['pct', '% faturamento'], ['ambos', 'R$ e %']]
const CHAVE_MODO = 'dre_modo_valor'
export function useModoValor() {
  const [modo, setModo] = useState(() => { try { return localStorage.getItem(CHAVE_MODO) || 'rs' } catch { return 'rs' } })
  return [modo, m => { try { localStorage.setItem(CHAVE_MODO, m) } catch { /* sem localStorage */ } setModo(m) }]
}
export function SeletorValor({ modo, onChange }) {
  return <div style={{ display: 'inline-flex', border: '1px solid var(--gray-200)', borderRadius: 8, overflow: 'hidden' }} role="group" aria-label="Mostrar valores em">
    {MODOS_VALOR.map(([id, nome]) => <button key={id} type="button" className={`btn btn-sm ${modo === id ? 'btn-primary' : 'btn-ghost'}`}
      style={{ borderRadius: 0, border: 'none' }} aria-pressed={modo === id} onClick={() => onChange(id)}>{nome}</button>)}
  </div>
}
const pctTxt = (v, base) => base && isFinite(v / base) ? (v < 0 ? '−' : '') + Math.abs(v / base * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%' : '—'
// v: valor já com o sinal de exibição; base: faturamento bruto do período
export function ValorPct({ v, base, modo, fmt }) {
  if (modo === 'pct') return pctTxt(v, base)
  if (modo === 'rs') return fmt(v)
  return <>{fmt(v)}<div style={{ fontSize: 10, fontWeight: 400, opacity: 0.7 }}>{pctTxt(v, base)}</div></>
}
