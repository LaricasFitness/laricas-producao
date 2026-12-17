import { useState, useEffect } from 'react'
import { supabase } from '../supabase'
import { RefreshCw, Download, Plus, X } from 'lucide-react'
import { gerarPicking, ordemPicking } from '../lib/pickingPDF'
import { pedidosForaDoPicking, incluirNoPickingDoDia, atualizarPickingDoBling } from '../lib/picking'

// Logística › Expedição › Pickings: os pickings gerados ao fechar o planejamento de produção
// (Produção › Planejamento › "PDF Produção"). O líder de expedição baixa o PDF do dia aqui.
// "Incluir pedidos de hoje": pedido que sai no mesmo dia em que foi feito (produto em estoque) entra no
// picking de hoje e sai num PDF só dos incluídos (src/lib/picking.js › incluirNoPickingDoDia).
// "Atualizar": busca de novo no Bling os pedidos de um picking já salvo (src/lib/picking.js › atualizarPickingDoBling).

const usuarioAtual = () => { try { return JSON.parse(sessionStorage.getItem('usuario'))?.nome || '' } catch { return '' } }
const DIA = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']
const fmtDia = iso => { const d = new Date(iso + 'T12:00:00'); return `${DIA[d.getDay()]} ${iso.slice(8, 10)}/${iso.slice(5, 7)}` }
const fmtQuando = t => t ? new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''

function IncluirPedidos({ onFechar, onIncluidos }) {
  const [lista, setLista] = useState(null)
  const [marcados, setMarcados] = useState(new Set())
  const [erro, setErro] = useState('')
  const [status, setStatus] = useState('')
  const [salvando, setSalvando] = useState(false)

  async function carregar() {
    setLista(null); setErro('')
    try {
      const ps = await pedidosForaDoPicking()
      setLista(ps); setMarcados(new Set(ps.filter(p => p.deHoje).map(p => p.numero)))
    } catch (e) { setErro(e.message + (e.reconectar ? ' (conecte o Bling em Logística › Expedição)' : '')); setLista([]) }
  }
  useEffect(() => { carregar() }, [])

  const alternar = n => setMarcados(s => { const x = new Set(s); x.has(n) ? x.delete(n) : x.add(n); return x })

  async function incluir() {
    const numeros = [...marcados]
    if (!numeros.length) return
    setSalvando(true); setErro('')
    try {
      const r = await incluirNoPickingDoDia(numeros, usuarioAtual(), (f, t) => setStatus(`Buscando no Bling… ${f}/${t}`))
      if (r.novos.length) await gerarPicking([...r.novos].sort(ordemPicking), `Picking_${r.dia}_incluidos.pdf`)
      setStatus(`${r.novos.length} pedido${r.novos.length === 1 ? '' : 's'} incluído${r.novos.length === 1 ? '' : 's'} no picking de ${fmtDia(r.dia)}.` +
        (r.faltando.length ? ` Não achei no Bling: ${r.faltando.join(', ')}.` : ''))
      onIncluidos()
      await carregar()
    } catch (e) {
      setErro('Não consegui incluir: ' + e.message)
    } finally { setSalvando(false) }
  }

  return (
    <div style={{ border: '1px solid var(--purple-pale)', borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ fontWeight: 700, fontSize: 13, flex: 1 }}>Pedidos fora do picking (Em aberto no Bling, feitos hoje ou ontem)</div>
        <button className="btn btn-ghost btn-sm" onClick={carregar} title="Recarregar" disabled={salvando}><RefreshCw size={13} /></button>
        <button className="btn btn-ghost btn-sm" onClick={onFechar} title="Fechar"><X size={13} /></button>
      </div>
      <div style={{ fontSize: 11, color: 'var(--gray-500)' }}>
        Marque os que saem hoje (produto em estoque). Eles entram no picking de hoje, seguem para Notas, Etiquetas e Baixa, e o PDF baixado traz só eles.
      </div>
      {erro && <div className="alert-banner danger">{erro}</div>}
      {status && <div className="alert-banner info">{status}</div>}
      {lista === null && <div style={{ fontSize: 13, color: 'var(--gray-400)' }}>Buscando no Bling…</div>}
      {lista?.length === 0 && !erro && <div style={{ fontSize: 13, color: 'var(--gray-400)' }}>Nenhum pedido fora do picking.</div>}
      {(lista || []).map(p => (
        <label key={p.numero} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, padding: '4px 6px', borderRadius: 6, cursor: 'pointer',
          background: marcados.has(p.numero) ? 'var(--purple-pale)' : 'var(--gray-50)' }}>
          <input type="checkbox" checked={marcados.has(p.numero)} onChange={() => alternar(p.numero)} style={{ accentColor: 'var(--purple)' }} />
          <b>#{p.numero}</b>
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.cliente} · {p.loja}</span>
          <span style={{ fontSize: 11, color: 'var(--gray-500)' }}>{p.deHoje ? 'hoje' : 'ontem'}</span>
        </label>
      ))}
      {lista?.length > 0 && (
        <button className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }} onClick={incluir} disabled={!marcados.size || salvando}>
          {salvando ? <RefreshCw size={13} className="spin" /> : <Download size={13} />} Incluir {marcados.size} e baixar o PDF
        </button>
      )}
    </div>
  )
}

export default function Pickings() {
  const [lista, setLista] = useState(null)
  const [erro, setErro] = useState('')
  const [baixando, setBaixando] = useState(null)
  const [incluindo, setIncluindo] = useState(false)
  const [atualizando, setAtualizando] = useState(null)   // { id, texto }

  async function carregar() {
    const { data, error } = await supabase.from('expedicao_pickings')
      .select('id, data_producao, pedidos, faltando, gerado_por, gerado_em, baixado_por, baixado_em')
      .order('data_producao', { ascending: false }).limit(10)
    if (error) { setErro(/does not exist|schema cache/i.test(error.message) ? 'Aplique o expedicao_pickings.sql no Supabase para guardar os pickings.' : error.message); setLista([]); return }
    setErro(''); setLista(data || [])
  }
  useEffect(() => { carregar() }, [])

  async function baixar(pk, soIncluidos = false) {
    const chave = pk.id + (soIncluidos ? '-inc' : '')
    setBaixando(chave)
    try {
      const pedidos = (pk.pedidos || []).filter(p => !soIncluidos || p.incluidoEm)
      await gerarPicking([...pedidos].sort(ordemPicking), `Picking_${pk.data_producao}${soIncluidos ? '_incluidos' : ''}.pdf`)
      if (!soIncluidos) {
        const agora = new Date().toISOString(), quem = usuarioAtual() || null
        await supabase.from('expedicao_pickings').update({ baixado_em: agora, baixado_por: quem }).eq('id', pk.id)
        setLista(ls => ls.map(x => x.id === pk.id ? { ...x, baixado_em: agora, baixado_por: quem } : x))
      }
    } catch (e) {
      setErro('Não consegui gerar o PDF: ' + e.message)
    } finally { setBaixando(null) }
  }

  async function atualizar(pk) {
    setAtualizando({ id: pk.id, texto: 'Buscando no Bling…' }); setErro('')
    try {
      const r = await atualizarPickingDoBling(pk.id, (feitos, total) => setAtualizando({ id: pk.id, texto: `Buscando no Bling… ${feitos}/${total}` }))
      setLista(ls => ls.map(x => x.id === pk.id ? { ...x, pedidos: r.pedidos } : x))
      setAtualizando({ id: pk.id, texto: `Atualizado: ${r.atualizados} de ${r.total} pedidos.`, fim: true })
    } catch (e) {
      setAtualizando(null)
      setErro('Não consegui atualizar o picking: ' + e.message + (e.reconectar ? ' (conecte o Bling em Logística › Expedição)' : ''))
    }
  }

  return (
    <div className="card card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ fontWeight: 800, fontSize: 15, flex: 1 }}>Pickings</div>
        {!incluindo && <button className="btn btn-ghost btn-sm" onClick={() => setIncluindo(true)}><Plus size={13} /> Incluir pedidos de hoje</button>}
        <button className="btn btn-ghost btn-sm" onClick={carregar} title="Recarregar"><RefreshCw size={13} /></button>
      </div>
      {incluindo && <IncluirPedidos onFechar={() => setIncluindo(false)} onIncluidos={carregar} />}
      {erro && <div className="alert-banner danger">{erro}</div>}
      {lista === null && <div style={{ fontSize: 13, color: 'var(--gray-400)' }}>Carregando…</div>}
      {lista?.length === 0 && !erro && (
        <div style={{ fontSize: 13, color: 'var(--gray-400)' }}>
          Nenhum picking ainda. Ele é gerado ao fechar o planejamento de produção (Produção › Planejamento › PDF Produção).
        </div>
      )}
      {(lista || []).map((pk, i) => {
        const n = (pk.pedidos || []).length
        const inc = (pk.pedidos || []).filter(p => p.incluidoEm).length
        return (
          <div key={pk.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 8, fontSize: 13,
            background: i === 0 && !pk.baixado_em ? 'var(--purple-pale)' : 'var(--gray-50)' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div><b>Pedidos de {fmtDia(pk.data_producao)}</b> · {n} pedido{n === 1 ? '' : 's'}{inc ? ` (${inc} incluído${inc === 1 ? '' : 's'} no dia)` : ''}</div>
              <div style={{ fontSize: 11, color: 'var(--gray-500)' }}>
                Gerado {fmtQuando(pk.gerado_em)}{pk.gerado_por ? ` por ${pk.gerado_por}` : ''}
                {pk.baixado_em ? ` · baixado ${fmtQuando(pk.baixado_em)}${pk.baixado_por ? ` por ${pk.baixado_por}` : ''}` : ' · ainda não baixado'}
              </div>
              {atualizando?.id === pk.id && <div style={{ fontSize: 11, color: 'var(--purple)' }}>{atualizando.texto}</div>}
              {pk.faltando?.length > 0 && (
                <div style={{ fontSize: 11, color: 'var(--warning, #b45309)' }}>Não achados no Bling: {pk.faltando.join(', ')}</div>
              )}
            </div>
            <button className="btn btn-ghost btn-sm" onClick={() => atualizar(pk)} disabled={!n || (atualizando?.id === pk.id && !atualizando.fim)}
              title="Busca de novo no Bling os pedidos deste picking (nome de envio, cidade, itens, observações)">
              <RefreshCw size={13} className={atualizando?.id === pk.id && !atualizando.fim ? 'spin' : ''} /> Atualizar
            </button>
            {inc > 0 && (
              <button className="btn btn-ghost btn-sm" onClick={() => baixar(pk, true)} disabled={baixando === pk.id + '-inc'} title="PDF só dos pedidos incluídos no dia">
                {baixando === pk.id + '-inc' ? <RefreshCw size={13} className="spin" /> : <Download size={13} />} Incluídos
              </button>
            )}
            <button className={`btn btn-sm ${pk.baixado_em ? 'btn-ghost' : 'btn-primary'}`} onClick={() => baixar(pk)} disabled={!n || baixando === pk.id}>
              {baixando === pk.id ? <RefreshCw size={13} className="spin" /> : <Download size={13} />} PDF
            </button>
          </div>
        )
      })}
    </div>
  )
}
