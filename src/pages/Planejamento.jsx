import { useState, useEffect, useRef } from 'react'
import { supabase } from '../supabase'
import { Upload, FileText, RefreshCw, Trash2 } from 'lucide-react'
import { registrarAcao } from '../lib/log'
import { gerarPickingDoDia } from '../lib/picking'
import { importarPedidosDoBling } from '../lib/planejamentoBling'
import { ocultoSazonal, skusOcultos } from '../lib/sazonal'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'

// Ordem de exibição das categorias no planejamento.
// Categorias que existirem no cadastro e não estiverem aqui entram no fim
// automaticamente — ver catsOrdenadas abaixo.
const ORDEM_CATS = [
  'Pão de Mel 100g','Pão de Mel 60g','Mini Pão de Mel 30g','Lata Mini 240g',
  'Bolinho 100g','Potinho 60g','Potão 280g','Barra 180g','Bombom','Outros'
]

// Ordena as categorias que realmente existem na fonte, pondo as que não
// estão em ORDEM_CATS no fim. Evita que categoria nova suma da tela.
// Aceita lista de embalagens ou objeto indexado por categoria.
function catsDe(fonte) {
  const cats = Array.isArray(fonte)
    ? [...new Set(fonte.map(e => e?.categoria).filter(Boolean))]
    : Object.keys(fonte || {})
  return [
    ...ORDEM_CATS.filter(x => cats.includes(x)),
    ...cats.filter(x => !ORDEM_CATS.includes(x)).sort(),
  ]
}

// ── Parser CSV robusto (respeita campos com aspas e quebras de linha) ─────────
function parseCSVRobusto(texto) {
  const rows = []
  let col = '', row = [], inQuote = false
  const clean = texto.replace(/^\uFEFF/, '')
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i], next = clean[i + 1]
    if (inQuote) {
      if (c === '"' && next === '"') { col += '"'; i++ }
      else if (c === '"') { inQuote = false }
      else { col += c }
    } else {
      if (c === '"') { inQuote = true }
      else if (c === ';') { row.push(col.trim()); col = '' }
      else if (c === '\n') { row.push(col.trim()); rows.push(row); row = []; col = '' }
      else if (c === '\r') { /* skip */ }
      else { col += c }
    }
  }
  if (col || row.length) { row.push(col.trim()); rows.push(row) }
  return rows
}

function parsearDataBr(dataBr) {
  if (!dataBr) return null
  const [d, m, y] = dataBr.trim().split('/')
  if (!d || !m || !y) return null
  return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`
}

// Transportadoras que entram no PDF de envio (postagem, não delivery).
// Casa por trecho do nome, então variações como "Correios PAC",
// "JeT Express" ou "LATAM Cargo" são reconhecidas.
// Envio postal. Atenção: no CSV do Bling, JeT e Latam vêm com a coluna
// Transportadora VAZIA — a identificação está só em Serviço, pelo código
// do Mercado Envios. Por isso avaliamos as duas colunas.
const PADROES_ENVIO = [
  /correio/,                    // CORREIOS - SEDEX
  /me_standard/,                // ME_Standard_33  → JeT
  /me_[eé]f[aá]cil/,            // ME_éFácil_12    → Latam Cargo
  /\bjet\b|j&t/,                // caso passe a vir nomeado
  /latam/,
]

// Nome amigável para exibir no PDF
const NOME_ENVIO = [
  [/correio/,        'Correios'],
  [/me_standard|\bjet\b|j&t/, 'JeT'],
  [/me_[eé]f[aá]cil|latam/,    'Latam Cargo'],
]

function ehEnvio(transportadora, servico) {
  const t = `${transportadora || ''} ${servico || ''}`.toLowerCase().trim()
  if (!t) return false
  return PADROES_ENVIO.some(re => re.test(t))
}

function nomeEnvio(transportadora, servico) {
  const t = `${transportadora || ''} ${servico || ''}`.toLowerCase()
  return (NOME_ENVIO.find(([re]) => re.test(t)) || [null, 'Envio'])[1]
}

function parsearCSV(texto) {
  const rows = parseCSVRobusto(texto)
  if (rows.length < 2) return []
  const header = rows[0].map(h => h.replace(/^"|"$/g, '').trim())
  const isVendas = header[0] === 'Número pedido' || header.includes('SKU')
  const resultado = []

  if (!isVendas) {
    for (const cols of rows.slice(1)) {
      if (cols.length < 6) continue
      const sku = cols[0], qtd = parseFloat(cols[3].replace(',', '.')) || 0
      const dataIso = parsearDataBr(cols[5])
      const nome = cols[1]?.trim() || ''
      if (!sku || qtd <= 0 || !dataIso) continue
      resultado.push({ sku, qtd: Math.round(qtd), data: dataIso, nome, transportadora: '' })
    }
  } else {
    const idxSku   = header.indexOf('SKU')
    const idxQtd   = header.indexOf('Quantidade')
    const idxData  = header.indexOf('Data Prevista')
    // Cabeçalho tolerante: ignora caixa, acento e espaços
    const norm = s => String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim()
    const acharCol = (...nomes) => header.findIndex(h => nomes.includes(norm(h)))
    const idxTrans = acharCol('transportadora')
    const idxServ  = acharCol('servico', 'serviço')
    const idxNome  = header.indexOf('Produto') >= 0 ? header.indexOf('Produto')
      : header.indexOf('Descrição') >= 0 ? header.indexOf('Descrição')
      : header.indexOf('Nome') >= 0 ? header.indexOf('Nome') : -1
    if (idxSku < 0 || idxQtd < 0 || idxData < 0) return []
    for (const cols of rows.slice(1)) {
      if (cols.length <= idxData) continue
      const sku   = cols[idxSku]
      const qtd   = parseFloat((cols[idxQtd] || '0').replace(',', '.')) || 0
      const dataIso = parsearDataBr(cols[idxData])
      const nome  = idxNome >= 0 ? (cols[idxNome]?.trim() || '') : ''
      const transportadora = idxTrans >= 0 ? (cols[idxTrans]?.trim() || '') : ''
      const servico        = idxServ  >= 0 ? (cols[idxServ]?.trim()  || '') : ''
      if (!sku || qtd <= 0 || !dataIso) continue
      resultado.push({ sku, qtd: Math.round(qtd), data: dataIso, nome, transportadora, servico })
    }
  }
  return resultado
}

function fmtDataBr(iso) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-')
  return `${d}/${m}`
}

function diaSemana(iso) {
  return ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'][new Date(iso + 'T12:00:00').getDay()]
}

function headerDia(iso) { return `${diaSemana(iso)} ${fmtDataBr(iso)}` }
const isoLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const diaAnterior = (iso, n = 1) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() - n); return isoLocal(d) }

// ── PDF Produção (página única, compacto) ─────────────────────────────────────
function gerarPDFProducao(dataProducao, itensDia, totalGeral, observacao='') {
  const doc = new jsPDF()
  const agora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
  const PAGE_H = 297 // A4 altura mm
  const MARGIN = 14

  // Header compacto
  doc.setFillColor(46, 24, 60); doc.rect(0, 0, 210, 14, 'F')
  doc.setTextColor(214, 163, 59); doc.setFontSize(9); doc.setFont(undefined, 'bold')
  doc.text('LARC', MARGIN, 9)
  doc.setFontSize(7); doc.setFont(undefined, 'normal'); doc.setTextColor(255,255,255)
  doc.text(`Gerado: ${agora}`, 130, 9)

  // Título "Produção do dia — Data"
  doc.setTextColor(46, 24, 60); doc.setFontSize(16); doc.setFont(undefined, 'bold')
  doc.text(`Produção do dia — ${headerDia(dataProducao)}`, MARGIN, 26)

  // Observação
  let startY = 33
  if (observacao.trim()) {
    doc.setFontSize(8); doc.setFont(undefined, 'italic'); doc.setTextColor(116, 56, 106)
    doc.text(`Obs: ${observacao}`, MARGIN, startY)
    startY += 6
  }

  // Monta body
  const body = []
  for (const cat of catsDe(itensDia)) {
    const itens = (itensDia[cat] || []).filter(i => i.total > 0)
    if (!itens.length) continue
    const totalCat = itens.reduce((s, i) => s + i.total, 0)
    body.push([{ content: `${cat}  —  ${totalCat.toLocaleString('pt-BR')} un`, colSpan: 2,
      styles: { fillColor: [141, 48, 80], textColor: [255,255,255], fontStyle: 'bold', cellPadding: 2.5 } }])
    for (const i of itens) {
      body.push([i.nome, { content: i.total.toLocaleString('pt-BR'), styles: { halign: 'center', fontStyle: 'bold' } }])
    }
  }

  // Rodapé — reserva 12mm no fundo
  const FOOTER_H = 12
  const availableH = PAGE_H - startY - FOOTER_H - MARGIN

  // Calcula fontSize ideal para caber tudo
  // Estimativa: cada linha ocupa ~(fontSize * 0.45) mm com cellPadding 2
  const totalRows = body.length
  const estimatedRowH = (fs) => fs * 0.45 + 4 // cellPadding
  let fontSize = 9
  while (fontSize > 5.5) {
    const estH = totalRows * estimatedRowH(fontSize)
    if (estH <= availableH) break
    fontSize -= 0.5
  }
  const cellPad = fontSize < 7 ? 1.5 : 2

  autoTable(doc, {
    startY, body,
    styles: { fontSize, cellPadding: cellPad },
    alternateRowStyles: { fillColor: [249, 245, 242] },
    columnStyles: { 1: { cellWidth: 22, halign: 'center' } },
    margin: { left: MARGIN, right: MARGIN },
    // Se ainda sobrar muito, distribui o espaço verticalmente
    didDrawPage: () => {},
  })

  const finalY = doc.lastAutoTable.finalY + 4
  // Total geral
  doc.setFont(undefined,'bold'); doc.setFontSize(11); doc.setTextColor(46,24,60)
  doc.text(`Total geral: ${totalGeral.toLocaleString('pt-BR')} unidades`, MARGIN, Math.min(finalY, PAGE_H - 10))

  // Rodapé
  doc.setFont(undefined,'normal'); doc.setFontSize(7); doc.setTextColor(180,180,180)
  doc.text('LARC — Planejamento de Produção', MARGIN, PAGE_H - 5)
  doc.save(`Producao_${dataProducao}.pdf`)
}

// ── PDF Produção Completa ─────────────────────────────────────────────────────
function proximosDiasUteis(dataBase, n = 3) {
  const DIAS_PT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab']
  const resultado = []
  const d = new Date(dataBase + 'T12:00:00')
  while (resultado.length < n) {
    d.setDate(d.getDate() + 1)
    const dow = d.getDay()
    if (dow !== 0 && dow !== 6) { // pula sáb e dom
      resultado.push({
        data: d.toISOString().slice(0, 10),
        dow: DIAS_PT[dow],
      })
    }
  }
  return resultado
}

function gerarPDFCompleto(diasVisiveis, diasBling, diasDelivery, embalagens, diaAtual, itensExtras=[], previsaoDelivery={}) {
  const doc = new jsPDF('l', 'mm', 'a4')
  const agora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
  doc.setFillColor(46, 24, 60); doc.rect(0, 0, 297, 38, 'F')
  doc.setTextColor(214, 163, 59); doc.setFontSize(18); doc.setFont(undefined, 'bold')
  doc.text('LARC', 14, 15)
  doc.setFontSize(10); doc.setFont(undefined, 'normal'); doc.setTextColor(255,255,255)
  doc.text('Produção Completa — Previsão Semanal', 14, 23)
  doc.text(`Gerado: ${agora}`, 14, 30)

  // Próximos 3 dias úteis (ignora sáb e dom), com dados do CSV quando disponíveis
  const DIAS_PT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab']
  const proximosDias = proximosDiasUteis(diaAtual, 3)
  const colHead = ['Produto', 'Bling', 'Delivery', 'Total']
  proximosDias.forEach(({ data }) => colHead.push(headerDia(data)))

  // Delivery dos próximos dias: previsão (com regra sexta = 4 dias)
  function deliveryParaDia({ data, dow }) {
    const diasSomar = dow === 'sex' ? ['sex', 'sab', 'dom', 'seg'] : [dow]
    const porSku = {}
    const ocultos = skusOcultos(embalagens)   // sazonal fora de temporada não entra pela previsão
    for (const [sku, pDias] of Object.entries(previsaoDelivery)) {
      if (ocultos.has(sku)) continue
      // Usa diasDelivery se já existir (editado), senão usa previsão
      const fromState = diasDelivery[data]?.[sku]
      if (fromState !== undefined) { porSku[sku] = fromState; continue }
      const qtd = diasSomar.reduce((s, d) => s + (pDias[d] || 0), 0)
      if (qtd > 0) porSku[sku] = qtd
    }
    return porSku
  }

  // Todas as categorias existentes no cadastro, na ordem preferida.
  // As que não estão em ORDEM_CATS entram no fim, em ordem alfabética —
  // assim uma categoria nova nunca some da tela por esquecimento.
  const catsOrdenadas = catsDe(embalagens)

  // Categorias com dados (dia atual ou próximos dias)
  const catsComDados = catsOrdenadas.filter(cat => {
    const temAtual = embalagens.some(e => e.categoria === cat &&
      ((diasBling[diaAtual]?.[e.codigo] || 0) + (diasDelivery[diaAtual]?.[e.codigo] || 0) > 0))
    const temProximo = proximosDias.some(pd => embalagens.some(e => e.categoria === cat &&
      ((diasBling[pd.data]?.[e.codigo] || 0) + (deliveryParaDia(pd)[e.codigo] || 0)) > 0))
    const temExtra = itensExtras.some(x => x.cat === cat && x.qtd > 0 &&
      (x.data === diaAtual || proximosDias.some(pd => pd.data === x.data)))
    return temAtual || temProximo || temExtra
  })
  const catsExtras = [...new Set(itensExtras
    .filter(x => !catsOrdenadas.includes(x.cat) && x.qtd > 0 &&
      (x.data === diaAtual || proximosDias.some(pd => pd.data === x.data)))
    .map(x => x.cat))]
  const todasCats = [...catsComDados, ...catsExtras]

  let startY = 46
  for (const cat of todasCats) {
    const itensCSV = embalagens.filter(e => e.categoria === cat && (
      (diasBling[diaAtual]?.[e.codigo] || 0) + (diasDelivery[diaAtual]?.[e.codigo] || 0) > 0 ||
      proximosDias.some(pd => (diasBling[pd.data]?.[e.codigo] || 0) + (deliveryParaDia(pd)[e.codigo] || 0) > 0)
    ))
    const extrasNaCat = itensExtras.filter(x => x.cat === cat && x.qtd > 0 &&
      (x.data === diaAtual || proximosDias.some(pd => pd.data === x.data)))

    if (!itensCSV.length && !extrasNaCat.length) continue

    autoTable(doc, {
      startY,
      head: [[{ content: cat, colSpan: colHead.length }]],
      body: [],
      headStyles: { fillColor: [141, 48, 80], textColor: 255, fontStyle: 'bold', fontSize: 9 },
      margin: { left: 14, right: 14 },
    })

    const body = []

    // Itens do CSV + previsão
    for (const e of itensCSV) {
      const b = diasBling[diaAtual]?.[e.codigo] || 0
      const del = diasDelivery[diaAtual]?.[e.codigo] || 0
      const tot = b + del
      const row = [e.nome, b > 0 ? b : '—', del > 0 ? del : '—', tot > 0 ? tot : '—']
      proximosDias.forEach(pd => {
        const bR = diasBling[pd.data]?.[e.codigo] || 0
        const dR = deliveryParaDia(pd)[e.codigo] || 0
        const totR = bR + dR
        row.push(totR > 0 ? totR : '—')
      })
      body.push(row)
    }

    // Itens extras
    for (const x of extrasNaCat) {
      const row = [`${x.nome} ✦`, '—', '—', '—']
      if (x.data === diaAtual) { row[2] = String(x.qtd); row[3] = String(x.qtd) }
      proximosDias.forEach(pd => { row.push(pd.data === x.data ? String(x.qtd) : '—') })
      body.push(row)
    }

    autoTable(doc, {
      startY: doc.lastAutoTable.finalY,
      head: [colHead], body,
      styles: { fontSize: 8, cellPadding: 3 },
      headStyles: { fillColor: [230,225,235], textColor: [46,24,60], fontStyle: 'bold', fontSize: 8 },
      alternateRowStyles: { fillColor: [250,248,252] },
      columnStyles: {
        1: { halign: 'center', cellWidth: 18 },
        2: { halign: 'center', cellWidth: 20 },
        3: { halign: 'center', cellWidth: 18, fontStyle: 'bold' },
        ...Object.fromEntries(proximosDias.map((_, i) => [i+4, { halign: 'center', cellWidth: 22 }]))
      },
      margin: { left: 14, right: 14 },
    })

    startY = doc.lastAutoTable.finalY + 5
    if (startY > 175 && todasCats.indexOf(cat) < todasCats.length - 1) { doc.addPage(); startY = 14 }
  }

  // Linha de totais por coluna
  const totaisRow = ['TOTAL GERAL']
  const totAtual = embalagens.reduce((s, e) => {
    const b = diasBling[diaAtual]?.[e.codigo] || 0
    const d = diasDelivery[diaAtual]?.[e.codigo] || 0
    return s + b + d
  }, 0) + itensExtras.filter(x => x.data === diaAtual).reduce((s, x) => s + x.qtd, 0)
  totaisRow.push('—', '—', String(totAtual))
  proximosDias.forEach(pd => {
    const totD = embalagens.reduce((s, e) => {
      const bR = diasBling[pd.data]?.[e.codigo] || 0
      const dR = deliveryParaDia(pd)[e.codigo] || 0
      return s + bR + dR
    }, 0) + itensExtras.filter(x => x.data === pd.data).reduce((s, x) => s + x.qtd, 0)
    totaisRow.push(String(totD))
  })

  if (startY > 170) { doc.addPage(); startY = 14 }
  autoTable(doc, {
    startY,
    body: [totaisRow.map((v, i) => ({
      content: v,
      styles: {
        fontStyle: 'bold',
        fillColor: [46, 24, 60],
        textColor: [255, 255, 255],
        fontSize: i === 0 ? 10 : 11,
        halign: i >= 3 ? 'center' : i === 0 ? 'left' : 'center',
      }
    }))],
    margin: { left: 14, right: 14 },
    columnStyles: {
      0: { cellWidth: 'auto' },
      1: { cellWidth: 18, halign: 'center' },
      2: { cellWidth: 20, halign: 'center' },
      3: { cellWidth: 18, halign: 'center' },
      ...Object.fromEntries(proximosDias.map((_, i) => [i+4, { cellWidth: 22, halign: 'center' }]))
    },
  })

  doc.setFont(undefined,'normal'); doc.setFontSize(8); doc.setTextColor(150,150,150)
  doc.text('LARC — Planejamento de Produção Completo', 14, 198)
  doc.save('Producao_Completa_semana.pdf')
}

// Tenta adivinhar a categoria pelo nome do produto, comparando com o que já
// existe no cadastro. Sem palpite confiável cai em 'Outros' — nunca numa
// categoria real, que distorceria a tabela de planejamento.
function inferirCategoria(nome, sku, embalagens = []) {
  const txt = `${nome || ''} ${sku || ''}`.toLowerCase()
  if (!txt.trim()) return 'Outros'

  // 1) nome-base da categoria + gramatura (ex: "pão de mel" + "60g")
  const existentes = [...new Set(embalagens.map(e => e.categoria).filter(Boolean))]
  const porGramatura = existentes.find(cat => {
    const g = cat.match(/(\d+)\s*g/i)
    const base = cat.toLowerCase().replace(/\s*\d+\s*g.*/i, '').trim()
    return base && txt.includes(base) && (!g || txt.includes(g[1] + 'g'))
  })
  // Sem gramatura compatível, não arrisca: 'Outros' é reversível,
  // categoria errada distorce o planejamento e passa despercebida.
  // (Comparar por palavra solta erra feio — "wafer de chocolate ao leite"
  //  casava com "pão de mel de doce de leite" pela palavra "leite".)
  return porGramatura || 'Outros'
}

// ── Componente principal ──────────────────────────────────────────────────────
function ModalCadastrarProduto({ sugestao, embalagens = [], onClose, onSalvo }) {
  const [form, setForm] = useState({
    nome: sugestao.nome || '',
    codigo: sugestao.sku || '',
    categoria: sugestao.cat || inferirCategoria(sugestao.nome, sugestao.sku, embalagens),
    tipo: 'rotulo',
    visivel_producao: true,
    visivel_estoque: true,
  })
  const set = (k, v) => setForm(p => ({ ...p, [k]: v }))
  const [saving, setSaving] = useState(false)

  async function salvar() {
    if (!form.nome.trim() || !form.codigo.trim()) return
    setSaving(true)
    try {
      const { data: emb, error } = await supabase.from('embalagens').insert({
        nome: form.nome.trim(),
        codigo: form.codigo.trim().toUpperCase(),
        categoria: form.categoria,
        tipo: form.tipo,
        visivel_producao: form.visivel_producao,
        visivel_estoque: form.visivel_estoque,
        estoque_atual: 0,
        ativo: true,
      }).select().single()
      if (error) throw error
      onSalvo(sugestao, emb)
    } catch(e) { alert('Erro: ' + e.message) }
    setSaving(false)
  }

  return (
    <div className="modal-overlay" onClick={e => e.target===e.currentTarget && onClose()}>
      <div className="modal" style={{ maxWidth: 440 }}>
        <div className="modal-header">
          <div className="modal-title">Cadastrar produto no sistema</div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          <div style={{ padding: '8px 12px', background: 'var(--purple-pale)', borderRadius: 6, fontSize: 12, marginBottom: 14 }}>
            SKU original: <strong style={{ fontFamily: 'monospace' }}>{sugestao.sku}</strong>
            <br/>Após cadastrar, o sistema vai reconhecer esse SKU automaticamente nas próximas importações.
          </div>
          <div className="form-group">
            <label className="form-label">Nome do produto *</label>
            <input className="form-input" value={form.nome} onChange={e => set('nome', e.target.value)} autoFocus />
          </div>
          <div className="form-grid-2">
            <div className="form-group">
              <label className="form-label">Código / SKU *</label>
              <input className="form-input" value={form.codigo} onChange={e => set('codigo', e.target.value.toUpperCase())} />
            </div>
            <div className="form-group">
              <label className="form-label">Tipo</label>
              <select className="form-input" value={form.tipo} onChange={e => set('tipo', e.target.value)}>
                <option value="rotulo">🏷️ Rótulo</option>
                <option value="embalagem">📦 Embalagem</option>
              </select>
            </div>
          </div>
          <div className="form-group">
            <label className="form-label">Categoria</label>
            <select className="form-input" value={form.categoria} onChange={e => set('categoria', e.target.value)}>
              {[...new Set([...ORDEM_CATS, ...embalagens.map(e => e.categoria).filter(Boolean)])].map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div style={{ display: 'flex', gap: 16 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
              <input type="checkbox" checked={form.visivel_producao} onChange={e => set('visivel_producao', e.target.checked)} style={{ accentColor: 'var(--purple)' }} />
              Aparece no planejamento
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
              <input type="checkbox" checked={form.visivel_estoque} onChange={e => set('visivel_estoque', e.target.checked)} style={{ accentColor: 'var(--purple)' }} />
              Aparece no estoque
            </label>
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn btn-primary" disabled={saving || !form.nome.trim() || !form.codigo.trim()} onClick={salvar}>
            {saving ? <RefreshCw size={14} className="spin" /> : '✓ Cadastrar produto'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── PDF Envio (Correios, JeT, Latam) ───────────────────────────────────────────────────────────────
function gerarPDFCorreio(datasAtivas, diasCorreio, embalagens) {
  const doc = new jsPDF()
  const agora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
  const PAGE_H = 297
  const MARGIN = 14
  let temDados = false

  const diasComCorreio = datasAtivas.filter(d => {
    const correio = diasCorreio[d] || {}
    return Object.values(correio).some(q => q > 0)
  })

  if (!diasComCorreio.length) {
    // PDF vazio com aviso
    doc.setFillColor(46, 24, 60); doc.rect(0, 0, 210, 14, 'F')
    doc.setTextColor(214, 163, 59); doc.setFontSize(9); doc.setFont(undefined, 'bold')
    doc.text('LARC — Produção para ENVIO', MARGIN, 9)
    doc.setTextColor(150,150,150); doc.setFontSize(11); doc.setFont(undefined,'italic')
    doc.text('Nenhum pedido de envio (Correios, JeT ou Latam) nos dias selecionados.', MARGIN, 40)
    doc.setFontSize(9)
    doc.setFontSize(8)
    doc.text('Considera Correios, JeT (ME_Standard) e Latam Cargo (ME_éFácil),', MARGIN, 50)
    doc.text('lendo as colunas "Transportadora" e "Serviço" do CSV.', MARGIN, 55)
    doc.save(`Producao_Envio.pdf`)
    return
  }

  diasComCorreio.forEach((data, pageIdx) => {
    if (pageIdx > 0) doc.addPage()

    // Header
    doc.setFillColor(46, 24, 60); doc.rect(0, 0, 210, 14, 'F')
    doc.setTextColor(214, 163, 59); doc.setFontSize(9); doc.setFont(undefined, 'bold')
    doc.text('LARC', MARGIN, 9)
    doc.setFontSize(7); doc.setFont(undefined, 'normal'); doc.setTextColor(255,255,255)
    doc.text(`Gerado: ${agora}`, 130, 9)

    // Título
    doc.setTextColor(46, 24, 60); doc.setFontSize(16); doc.setFont(undefined, 'bold')
    doc.text(`Produção para Envio — ${headerDia(data)}`, MARGIN, 26)

    // Monta body por categoria (mesmo padrão do PDF Produção)
    const correioNoDia = diasCorreio[data] || {}
    const body = []
    let totalDia = 0

    for (const cat of catsDe(embalagens)) {
      const itensCat = embalagens
        .filter(e => e.categoria === cat && (correioNoDia[e.codigo] || 0) > 0)
        .map(e => ({ nome: e.nome, sku: e.codigo, qtd: correioNoDia[e.codigo] || 0 }))
        .sort((a,b) => b.qtd - a.qtd)

      if (!itensCat.length) continue
      const totalCat = itensCat.reduce((s,i) => s+i.qtd, 0)
      totalDia += totalCat

      body.push([{
        content: `${cat}  —  ${totalCat.toLocaleString('pt-BR')} un`,
        colSpan: 2,
        styles: { fillColor:[141, 48, 80], textColor:[255,255,255], fontStyle:'bold', cellPadding:2.5 }
      }])
      for (const i of itensCat) {
        body.push([i.nome, { content: i.qtd.toLocaleString('pt-BR'), styles:{ halign:'center', fontStyle:'bold' } }])
      }
    }

    // Calcula fontSize ideal (mesmo algoritmo do PDF Produção)
    const FOOTER_H = 12
    const startY = 33
    const availableH = PAGE_H - startY - FOOTER_H - MARGIN
    const estimatedRowH = (fs) => fs * 0.45 + 4
    let fontSize = 9
    while (fontSize > 5.5) {
      if (body.length * estimatedRowH(fontSize) <= availableH) break
      fontSize -= 0.5
    }
    const cellPad = fontSize < 7 ? 1.5 : 2

    autoTable(doc, {
      startY, body,
      styles: { fontSize, cellPadding: cellPad },
      alternateRowStyles: { fillColor:[249,245,242] },
      columnStyles: { 1:{ cellWidth:22, halign:'center' } },
      margin: { left:MARGIN, right:MARGIN },
    })

    const finalY = doc.lastAutoTable.finalY + 4
    doc.setFont(undefined,'bold'); doc.setFontSize(11); doc.setTextColor(46,24,60)
    doc.text(`Total envio: ${totalDia.toLocaleString('pt-BR')} unidades`, MARGIN, Math.min(finalY, PAGE_H - 10))

    doc.setFont(undefined,'normal'); doc.setFontSize(7); doc.setTextColor(180,180,180)
    doc.text('LARC — Planejamento de Produção · Envio', MARGIN, PAGE_H - 5)
  })

  doc.save(`Producao_Envio_${datasAtivas[0]||'sem-data'}.pdf`)
}

function gerarPDFPreparacoesDia(dia, linhas, observacao) {
  const doc = new jsPDF()
  const agora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
  const labelDia = new Date(dia + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const PAGE_H = 297
  const MARGIN = 14
  const TIPO_ICON = { massa:'[Massa]', recheio:'[Recheio]', creme:'[Creme]', cobertura:'[Cobertura]', cha:'[Chá]', outro:'[Outro]' }

  // Header
  doc.setFillColor(46, 24, 60); doc.rect(0, 0, 210, 14, 'F')
  doc.setTextColor(214, 163, 59); doc.setFontSize(9); doc.setFont(undefined, 'bold')
  doc.text('LARC', MARGIN, 9)
  doc.setFontSize(7); doc.setFont(undefined, 'normal'); doc.setTextColor(255,255,255)
  doc.text(`Gerado: ${agora}`, 130, 9)

  doc.setTextColor(46, 24, 60); doc.setFontSize(16); doc.setFont(undefined, 'bold')
  doc.text(`Preparações — ${labelDia.charAt(0).toUpperCase() + labelDia.slice(1)}`, MARGIN, 26)

  let startY = 33
  if (observacao?.trim()) {
    doc.setFontSize(8); doc.setFont(undefined, 'italic'); doc.setTextColor(116,56,106)
    doc.text(`Obs: ${observacao}`, MARGIN, startY)
    startY += 6
  }

  const body = linhas.map(l => {
    const recDef = l.receitasArr ?? '—'
    return [
      `${TIPO_ICON[l.prep.tipo] || ''} ${l.prep.nome}`,
      l.totalNecessario >= 1000 ? `${(l.totalNecessario/1000).toFixed(2)} kg` : `${l.totalNecessario.toFixed(0)} g`,
      l.necessidadeLiq >= 1000 ? `${(l.necessidadeLiq/1000).toFixed(2)} kg` : `${l.necessidadeLiq.toFixed(0)} g`,
      { content: String(recDef), styles: { fontStyle: 'bold', halign: 'center', fontSize: 13 } },
      { content: l.labelResultado, styles: { halign: 'center', fontSize: 9, textColor: [116,56,106] } },
    ]
  })

  autoTable(doc, {
    startY,
    head: [['Preparação', 'Necessidade', 'Líquida', 'Qtd', 'Unidade']],
    body,
    styles: { fontSize: 9, cellPadding: 4 },
    headStyles: { fillColor: [141, 48, 80], textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [249,245,242] },
    columnStyles: {
      0: { cellWidth: 'auto' },
      1: { cellWidth: 32, halign: 'right' },
      2: { cellWidth: 32, halign: 'right' },
      3: { cellWidth: 18, halign: 'center' },
      4: { cellWidth: 18, halign: 'center' },
    },
    margin: { left: MARGIN, right: MARGIN },
  })

  const finalY = doc.lastAutoTable.finalY + 4
  doc.setFont(undefined,'normal'); doc.setFontSize(7); doc.setTextColor(180,180,180)
  doc.text('LARC — Planejamento de Preparações', MARGIN, PAGE_H - 5)
  doc.save(`Preparacoes_${dia}.pdf`)
}

function gerarPDFPreparacoesCompleto(diasVisiveis, calcLinhasFn, observacao) {
  const doc = new jsPDF()
  const agora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
  const PAGE_H = 297
  const MARGIN = 14
  const TIPO_ICON = { massa:'[Massa]', recheio:'[Recheio]', creme:'[Creme]', cobertura:'[Cobertura]', cha:'[Chá]', outro:'[Outro]' }

  // Header
  doc.setFillColor(46, 24, 60); doc.rect(0, 0, 210, 14, 'F')
  doc.setTextColor(214, 163, 59); doc.setFontSize(9); doc.setFont(undefined, 'bold')
  doc.text('LARC', MARGIN, 9)
  doc.setFontSize(7); doc.setFont(undefined, 'normal'); doc.setTextColor(255,255,255)
  doc.text(`Gerado: ${agora}`, 130, 9)

  doc.setTextColor(46, 24, 60); doc.setFontSize(16); doc.setFont(undefined, 'bold')
  doc.text('Preparações Completas — Previsão Semanal', MARGIN, 26)

  let startY = 33

  for (const dia of diasVisiveis) {
    const linhas = calcLinhasFn(dia)
    if (!linhas.length) continue

    const labelDia = new Date(dia + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' })

    // Banner do dia
    doc.setFillColor(141, 48, 80)
    doc.rect(MARGIN, startY, 182, 8, 'F')
    doc.setTextColor(255,255,255); doc.setFontSize(9); doc.setFont(undefined,'bold')
    doc.text(labelDia.charAt(0).toUpperCase() + labelDia.slice(1), MARGIN + 3, startY + 5.5)
    startY += 10

    const body = linhas.map(l => {
      const recDef = l.receitasArr ?? '—'
      return [
        `${TIPO_ICON[l.prep.tipo] || ''} ${l.prep.nome}`,
        l.totalNecessario >= 1000 ? `${(l.totalNecessario/1000).toFixed(2)} kg` : `${l.totalNecessario.toFixed(0)} g`,
        l.necessidadeLiq >= 1000 ? `${(l.necessidadeLiq/1000).toFixed(2)} kg` : `${l.necessidadeLiq.toFixed(0)} g`,
        { content: String(recDef), styles: { fontStyle: 'bold', halign: 'center', fontSize: 12 } },
        { content: l.labelResultado, styles: { halign: 'center', fontSize: 9, textColor: [116,56,106] } },
      ]
    })

    autoTable(doc, {
      startY,
      head: [['Preparação', 'Necessidade', 'Líquida', 'Qtd', 'Unidade']],
      body,
      styles: { fontSize: 8, cellPadding: 3 },
      headStyles: { fillColor: [230,225,240], textColor: [60,30,80], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [249,245,242] },
      columnStyles: {
        0: { cellWidth: 'auto' },
        1: { cellWidth: 30, halign: 'right' },
        2: { cellWidth: 30, halign: 'right' },
        3: { cellWidth: 16, halign: 'center' },
        4: { cellWidth: 16, halign: 'center' },
      },
      margin: { left: MARGIN, right: MARGIN },
    })

    startY = doc.lastAutoTable.finalY + 8
    if (startY > 265 && diasVisiveis.indexOf(dia) < diasVisiveis.length - 1) {
      doc.addPage(); startY = 14
    }
  }

  doc.setFont(undefined,'normal'); doc.setFontSize(7); doc.setTextColor(180,180,180)
  doc.text('LARC — Planejamento de Preparações Completo', MARGIN, PAGE_H - 5)
  doc.save('Preparacoes_Completo.pdf')
}

// ── Aba Preparações Necessárias ───────────────────────────────────────────────
function AbaPreparacoes({ itensDiaAtual, itensExtras, diasVisiveis, diasBling, diasDelivery, preparacoesData, diaAtual }) {
  const { composicoes } = preparacoesData
  const [estoques, setEstoques] = useState({})  // `${dia}__${prepId}` → qtd
  const [ajustes, setAjustes]   = useState({})  // `${dia}__${prepId}` → receitas

  const TIPO_ICON = { massa:'🍞', recheio:'🥄', creme:'🍮', cobertura:'🍫', cha:'🍵', outro:'📦' }

  function fmtG(g) {
    if (g >= 1000) return `${(g/1000).toFixed(2)} kg`
    return `${g.toFixed(0)} g`
  }

  // Calcula totalPorSku para um dia específico
  function totalSkuDia(dia) {
    const map = {}
    if (dia === diaAtual) {
      for (const itens of Object.values(itensDiaAtual)) {
        for (const it of itens) {
          if (!it.sku) continue
          map[it.sku] = (map[it.sku] || 0) + (it.total || 0)
        }
      }
    } else {
      const bMap = diasBling[dia] || {}
      const dMap = diasDelivery[dia] || {}
      const skus = new Set([...Object.keys(bMap), ...Object.keys(dMap)])
      for (const sku of skus) {
        const tot = (bMap[sku] || 0) + (dMap[sku] || 0)
        if (tot > 0) map[sku] = (map[sku] || 0) + tot
      }
      for (const x of itensExtras) {
        if (x.qtd > 0 && x.data === dia && x.sku) {
          map[x.sku] = (map[x.sku] || 0) + x.qtd
        }
      }
    }
    return map
  }

  // Calcula preparações necessárias para um dia
  function calcLinhas(dia) {
    const totalPorSku = totalSkuDia(dia)
    const necessidades = {}
    for (const [sku, qtdProd] of Object.entries(totalPorSku)) {
      const comps = composicoes.filter(c => c.sku_produto === sku)
      for (const comp of comps) {
        const prep = comp.preparacoes
        if (!prep) continue
        const id = comp.preparacao_id
        if (!necessidades[id]) necessidades[id] = { prep, total_g: 0, total_un: 0 }
        if (comp.unidade === 'un') necessidades[id].total_un += qtdProd * parseFloat(comp.quantidade_por_unidade)
        else necessidades[id].total_g += qtdProd * parseFloat(comp.quantidade_por_unidade)
      }
    }

    return Object.entries(necessidades).map(([id, { prep, total_g, total_un }]) => {
      const rend  = parseFloat(prep.rendimento_estimado) || 0
      const perda = parseFloat(prep.perda_percentual) || 0
      const marg  = parseFloat(prep.margem_seguranca) || 0
      // Mesma regra do custo: real já é líquido (medido); estimado leva a perda
      const rendReal = parseFloat(prep.rendimento_real_medio) || null
      const usaReal = !!rendReal
      const rendLiq = usaReal ? rendReal : rend * (1 - perda / 100)
      const chave = `${dia}__${id}`
      const estoque = parseFloat(estoques[chave]) || 0
      const isCobertura = prep.tipo === 'cobertura'
      const isMassa = prep.tipo === 'massa'
      // Massa: composição em 'g' (40g/PM, 40g/bolinho), rendimento em 'g' → total_g ÷ rendLiq
      // Recheio/creme: composição em 'g', rendimento em 'g' → total_g ÷ rendLiq
      // Cobertura: composição em 'g', resultado em pacotes → total_g ÷ rendimento do pacote
      //   (real médio por pacote quando registrado; senão estimado × (1 − perda%) do cadastro)
      const totalNecessario = total_g > 0 ? total_g : total_un
      const necessidadeComMargem = totalNecessario * (1 + marg / 100)

      let necessidadeLiq, receitasRaw, receitasArr, labelResultado

      if (isCobertura) {
        const REND_PACOTE = rendLiq
        necessidadeLiq = Math.max(0, necessidadeComMargem - estoque * REND_PACOTE)
        receitasRaw = REND_PACOTE > 0 ? necessidadeLiq / REND_PACOTE : null
        receitasArr = receitasRaw !== null ? Math.ceil(receitasRaw * 2) / 2 : null
        labelResultado = 'pct'
      } else {
        necessidadeLiq = Math.max(0, necessidadeComMargem - estoque)
        receitasRaw = rendLiq > 0 ? necessidadeLiq / rendLiq : null
        receitasArr = receitasRaw !== null ? Math.ceil(receitasRaw * 2) / 2 : null
        labelResultado = 'rec.'
      }

      return { id, chave, prep, totalNecessario, necessidadeComMargem, necessidadeLiq, receitasRaw, receitasArr, rendLiq, usaReal, isCobertura, isMassa, labelResultado }
    }).sort((a, b) => a.prep.tipo.localeCompare(b.prep.tipo) || a.prep.nome.localeCompare(b.prep.nome))
  }

  return (
    <div style={{ display:'flex', flexDirection:'column', gap:16 }}>
      {/* Botões PDF no topo */}
      <div style={{ display:'flex', gap:8, justifyContent:'flex-end' }}>
        <button className="btn btn-gold" onClick={() => {
          if (diasVisiveis.length > 0) gerarPDFPreparacoesDia(diasVisiveis[0], calcLinhas(diasVisiveis[0]), '')
        }}>
          📄 PDF do dia
        </button>
        <button className="btn btn-primary" onClick={() =>
          gerarPDFPreparacoesCompleto(diasVisiveis, calcLinhas, '')
        }>
          📋 PDF completo
        </button>
      </div>
      {diasVisiveis.map(dia => {
        const linhas = calcLinhas(dia)
        const skusSemFicha = Object.keys(totalSkuDia(dia)).filter(
          sku => !composicoes.some(c => c.sku_produto === sku)
        )
        const d = new Date(dia + 'T12:00:00')
        const labelDia = d.toLocaleDateString('pt-BR', { weekday:'long', day:'numeric', month:'long' })

        return (
          <div key={dia} className="card">
            {/* Header do dia */}
            <div style={{ padding:'12px 20px', borderBottom:'1px solid var(--gray-200)', background:'var(--purple-pale)', display:'flex', justifyContent:'space-between', alignItems:'center' }}>
              <div style={{ fontWeight:800, fontSize:14, color:'var(--purple)', textTransform:'capitalize' }}>
                🧪 {labelDia}
              </div>
              {skusSemFicha.length > 0 && (
                <span style={{ fontSize:11, color:'var(--warning)', fontWeight:700 }}>
                  ⚠️ {skusSemFicha.length} produto(s) sem ficha
                </span>
              )}
            </div>

            {linhas.length === 0 ? (
              <div style={{ padding:16, color:'var(--gray-400)', fontSize:13, textAlign:'center' }}>
                Nenhuma preparação calculada para este dia
              </div>
            ) : (
              <div style={{ overflowX:'auto' }}>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
                  <thead>
                    <tr style={{ background:'var(--gray-50)', borderBottom:'1px solid var(--gray-200)' }}>
                      <th style={{ padding:'8px 14px', textAlign:'left' }}>Preparação</th>
                      <th style={{ padding:'8px 10px', textAlign:'right' }}>Necessidade</th>
                      <th style={{ padding:'8px 10px', textAlign:'right' }}>+Margem</th>
                      <th style={{ padding:'8px 10px', textAlign:'right', color:'var(--purple)' }}>Estoque pronto</th>
                      <th style={{ padding:'8px 10px', textAlign:'right' }}>Líquida</th>
                      <th style={{ padding:'8px 10px', textAlign:'center' }}>Calculado</th>
                      <th style={{ padding:'8px 10px', textAlign:'center', color:'var(--purple)', minWidth:110 }}>Definido</th>
                    </tr>
                  </thead>
                  <tbody>
                    {linhas.map((l, i) => (
                      <tr key={l.id} style={{ borderTop:'1px solid var(--gray-100)', background:i%2===0?'#fff':'#fafafa' }}>
                        <td style={{ padding:'8px 14px' }}>
                          <div style={{ fontWeight:700 }}>{TIPO_ICON[l.prep.tipo]} {l.prep.nome}</div>
                          <div style={{ fontSize:10, color:'var(--gray-400)' }}>
                            {l.isCobertura
                              ? (l.usaReal ? `rendimento real ${fmtG(l.rendLiq)}/pct` : `pacote ${fmtG(parseFloat(l.prep.rendimento_estimado) || 0)} · ${parseFloat(l.prep.perda_percentual) || 0}% perda → ${fmtG(l.rendLiq)}/pct`)
                              : `${l.usaReal ? `rendimento real ${fmtG(l.rendLiq)}` : `${l.prep.perda_percentual}% perda`} · ${l.prep.margem_seguranca}% margem`}
                          </div>
                        </td>
                        <td style={{ padding:'8px 10px', textAlign:'right', fontWeight:600 }}>
                          {fmtG(l.totalNecessario)}
                        </td>
                        <td style={{ padding:'8px 10px', textAlign:'right', color:'var(--gray-500)', fontSize:12 }}>
                          {fmtG(l.necessidadeComMargem)}
                        </td>
                        <td style={{ padding:'6px 10px', textAlign:'right' }}>
                          <div style={{ display:'flex', alignItems:'center', gap:4, justifyContent:'flex-end' }}>
                            <input type="number" min={0} step={0.1}
                              value={estoques[l.chave] || ''}
                              onChange={e => setEstoques(prev => ({ ...prev, [l.chave]: e.target.value }))}
                              placeholder="0"
                              style={{ width:64, padding:'3px 5px', fontSize:12, border:'1.5px solid var(--purple)', borderRadius:5, outline:'none', textAlign:'right' }} />
                            <span style={{ fontSize:10, color:'var(--gray-400)' }}>
                              {l.isCobertura ? 'pct' : l.prep.unidade_rendimento}
                            </span>
                          </div>
                        </td>
                        <td style={{ padding:'8px 10px', textAlign:'right', fontWeight:700, color:l.necessidadeLiq > 0 ? 'var(--danger)':'var(--ok)' }}>
                          {fmtG(l.necessidadeLiq)}
                        </td>
                        <td style={{ padding:'8px 10px', textAlign:'center' }}>
                          {l.receitasRaw !== null ? (
                            <div>
                              <span style={{ fontSize:12, color:'var(--gray-500)' }}>{l.receitasRaw.toFixed(2)}</span>
                              <div style={{ fontSize:10, color:'var(--gray-400)' }}>→ {l.receitasArr} {l.labelResultado}</div>
                            </div>
                          ) : '—'}
                        </td>
                        <td style={{ padding:'6px 10px', textAlign:'center' }}>
                          <div style={{ display:'flex', alignItems:'center', gap:4, justifyContent:'center' }}>
                            <input type="number" min={0} step={l.isCobertura ? 1 : 0.5}
                              value={ajustes[l.chave] !== undefined ? ajustes[l.chave] : (l.receitasArr ?? '')}
                              onChange={e => setAjustes(prev => ({ ...prev, [l.chave]: e.target.value }))}
                              style={{ width:60, padding:'4px 5px', fontSize:14, fontWeight:800, border:'2px solid var(--purple)', borderRadius:6, outline:'none', textAlign:'center', color:'var(--purple)' }} />
                            <span style={{ fontSize:10, color:'var(--gray-400)' }}>{l.labelResultado}</span>
                          </div>
                          {ajustes[l.chave] !== undefined && parseFloat(ajustes[l.chave]) !== l.receitasArr && (
                            <div style={{ fontSize:10, color:'var(--gold)', marginTop:2 }}>✏️ ajustado</div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export default function Planejamento({ onIrLogistica }) {
  const [abaPlano, setAbaPlano] = useState('itens') // 'itens' | 'preparacoes'
  const [preparacoesData, setPreparacoesData] = useState({ preps: [], composicoes: [] })
  const [embalagens, setEmbalagens] = useState([])
  const [loading, setLoading] = useState(true)
  const [importando, setImportando] = useState(false)
  const [diasBling, setDiasBling] = useState({})
  const [diasCorreio, setDiasCorreio] = useState({})
  const [pedidosPorDia, setPedidosPorDia] = useState({})
  const [numerosPorDia, setNumerosPorDia] = useState({})   // { data: ['20842', ...] } nº dos pedidos na planilha (picking)
  const [statusPicking, setStatusPicking] = useState(null) // { tipo, texto } geração do picking ao fechar o planejamento
  const [statusBling, setStatusBling] = useState(null)     // { tipo, texto } importação direto do Bling
  const [diasDelivery, setDiasDelivery] = useState({})
  const [diasOrdenados, setDiasOrdenados] = useState([])
  const [datasAtivas, setDatasAtivas] = useState([])
  const [csvRaw, setCsvRaw] = useState(null)
  const [observacao, setObservacao] = useState('')
  const [itensExtras, setItensExtras] = useState([]) // [{id, nome, cat, qtd, data}]
  const [novoExtra, setNovoExtra] = useState({ nome: '', cat: ORDEM_CATS[0], qtd: '', data: '' })
  const [sugestoes, setSugestoes] = useState([])
  const [sugestoesCadastrando, setSugestoeCadastrando] = useState(null) // [{id, sku, nome, qtd, data, cat, confirmado}]
  // Produto que é montado com outro (ex.: Lets Poke Bites = 1,5 MINI Doce de Leite):
  // { codigo: { para, fator, nome, nomePara } } — vem de embalagens.planejar_como/planejar_fator
  const [conversoes, setConversoes] = useState({})
  const [convertidos, setConvertidos] = useState([]) // resumo da última importação
  const fileRef = useRef()

  useEffect(() => {
    supabase.from('embalagens')
      .select('id, codigo, nome, categoria')
      .eq('visivel_producao', true)
      .order('categoria').order('nome')
      .then(({ data }) => { setEmbalagens(data || []); setLoading(false) })
    // select('*'): funciona antes e depois do SQL que cria planejar_como/planejar_fator
    supabase.from('embalagens').select('*').eq('ativo', true).then(({ data }) => {
      const todos = data || [], map = {}
      for (const e of todos) {
        const para = (e.planejar_como || '').trim(), fator = parseFloat(e.planejar_fator)
        if (!e.codigo || !para || !(fator > 0) || para === e.codigo) continue
        map[e.codigo] = { para, fator, nome: e.nome, nomePara: todos.find(x => x.codigo === para)?.nome || para }
      }
      setConversoes(map)
    })
    // Carrega fichas técnicas
    Promise.all([
      supabase.from('preparacoes').select('*').eq('ativo', true).order('tipo').order('nome'),
      supabase.from('produto_composicao').select('*, preparacoes(id,nome,tipo,unidade_rendimento,rendimento_estimado,rendimento_real_medio,perda_percentual,margem_seguranca)'),
    ]).then(([{ data: preps }, { data: comps }]) => {
      setPreparacoesData({ preps: preps || [], composicoes: comps || [] })
    })
  }, [])

  function handleFile(file) {
    setImportando(true); setStatusBling(null)
    const reader = new FileReader()
    reader.onload = e => { processarTexto(e.target.result); setImportando(false) }
    reader.readAsText(file, 'UTF-8')
  }

  // Direto do Bling: monta o mesmo texto do CSV de pedidos (src/lib/planejamentoBling.js) e segue igual à planilha
  async function importarDoBling() {
    setImportando(true)
    try {
      const r = await importarPedidosDoBling(texto => setStatusBling({ tipo: 'info', texto }))
      processarTexto(r.texto)
      setStatusBling({ tipo: r.erros ? 'warning' : 'ok', texto: `${r.pedidos} pedidos em aberto importados do Bling.` +
        (r.erros ? ` ${r.erros} não abriram no Bling (limite de consultas): importe de novo.` : '') })
    } catch (e) {
      setStatusBling({ tipo: 'danger', texto: `Não consegui importar do Bling: ${e.message}${e.reconectar ? ' (conecte o Bling em Logística › Expedição)' : ''}` })
    } finally { setImportando(false) }
  }

  function processarTexto(texto) {
    {
      setCsvRaw(texto)
      const parsed = parsearCSV(texto)
      // SKU do Bling com maiúsculas/minúsculas diferentes do cadastro (ex.: BITES_Doce_de_Leite × BITES_DOCE_DE_LEITE)
      // vale como o mesmo produto: troca pelo código cadastrado.
      const exatos = new Set(embalagens.map(e => e.codigo).filter(Boolean))
      const semCaixa = new Map(embalagens.filter(e => e.codigo).map(e => [e.codigo.toUpperCase(), e.codigo]))
      for (const p of parsed) {
        if (exatos.has(p.sku) || conversoes[p.sku]) continue
        const cad = semCaixa.get(String(p.sku).toUpperCase())
        if (cad) p.sku = cad
      }
      const novosBling = {}
      const novosCorreio = {} // { data: { sku: qtd } } — só pedidos Correio
      const resumoConv = {}   // { codigo: { vendidos, viraram } }
      for (const { sku, qtd, data, transportadora, servico } of parsed) {
        if (!novosBling[data]) novosBling[data] = {}
        // Produção planeja o item base (ex.: Lets Poke → MINI × 1,5); o Correio
        // continua com o produto vendido, que é o que vai na caixa.
        const conv = conversoes[sku]
        const skuProd = conv ? conv.para : sku
        const qtdProd = conv ? qtd * conv.fator : qtd
        novosBling[data][skuProd] = (novosBling[data][skuProd] || 0) + qtdProd
        if (conv) {
          const r = resumoConv[sku] || (resumoConv[sku] = { ...conv, vendidos: 0 })
          r.vendidos += qtd
        }
        // Identifica envio postal por Transportadora OU Serviço
        if (ehEnvio(transportadora, servico)) {
          if (!novosCorreio[data]) novosCorreio[data] = {}
          novosCorreio[data][sku] = (novosCorreio[data][sku] || 0) + qtd
        }
      }
      // Fração (ex.: 3 × 1,5 = 4,5) arredonda para cima, por dia
      for (const d of Object.keys(novosBling))
        for (const s of Object.keys(novosBling[d])) novosBling[d][s] = Math.ceil(novosBling[d][s] - 1e-9)
      setConvertidos(Object.values(resumoConv))
      setDiasCorreio(novosCorreio)

      // Conta pedidos distintos por data usando o parser robusto
      const countsPorDia = {}
      const numerosDia = {}
      const rows = parseCSVRobusto(texto)
      if (rows.length > 1) {
        const header = rows[0].map(h => h.replace(/^"|"$/g,'').trim())
        const idxPed  = header.indexOf('Número pedido')
        const idxData = header.indexOf('Data Prevista')
        if (idxPed >= 0 && idxData >= 0) {
          const pedsPorDia = {} // { data: Set<numPedido> }
          for (const cols of rows.slice(1)) {
            const numPed = cols[idxPed]?.trim()
            const dataBr = cols[idxData]?.trim()
            if (!numPed || !dataBr) continue
            const dataIso = parsearDataBr(dataBr)
            if (!dataIso) continue
            if (!pedsPorDia[dataIso]) pedsPorDia[dataIso] = new Set()
            pedsPorDia[dataIso].add(numPed)
          }
          for (const [d, set] of Object.entries(pedsPorDia)) { countsPorDia[d] = set.size; numerosDia[d] = [...set] }
        }
      }

      const datas = Object.keys(novosBling).sort()
      setDiasBling(novosBling)
      setPedidosPorDia(countsPorDia)
      setNumerosPorDia(numerosDia)
      setStatusPicking(null)
      setDiasOrdenados(datas)
      setDatasAtivas([])
      setDiasDelivery({})

      // Detecta SKUs não cadastrados — sugere como itens extras
      const skusCadastrados = new Set(embalagens.map(e => e.codigo))
      const novaSugestoes = []
      // Agrupa por SKU: soma qtd por data, guarda nome do produto
      const skuMap = {} // { sku: { data: { qtd, nome } } }
      for (const { sku, qtd, data, nome } of parsed) {
        if (skusCadastrados.has(sku) || conversoes[sku]) continue
        if (!skuMap[sku]) skuMap[sku] = {}
        if (!skuMap[sku][data]) skuMap[sku][data] = { qtd: 0, nome: nome || '' }
        skuMap[sku][data].qtd += qtd
        if (nome && nome !== sku) skuMap[sku][data].nome = nome
      }
      for (const [sku, porData] of Object.entries(skuMap)) {
        for (const [data, { qtd, nome }] of Object.entries(porData)) {
          // Usa o nome do produto se disponível, senão o SKU
          const nomeExibir = (nome && nome.trim() && nome !== sku) ? nome.trim() : sku
          novaSugestoes.push({
            id: `${sku}-${data}-${Date.now()}-${Math.random()}`,
            sku,
            nome: nomeExibir,
            qtd,
            data,
            cat: ORDEM_CATS[0],
            confirmado: false,
          })
        }
      }
      setSugestoes(novaSugestoes)
    }
  }

  function toggleData(d) {
    setDatasAtivas(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d].sort())
  }

  function limpar() {
    setDiasBling({}); setDiasDelivery({}); setDiasOrdenados([]); setDatasAtivas([]); setPedidosPorDia({}); setDiasCorreio({})
    setNumerosPorDia({}); setStatusPicking(null)
    setSugestoes([]); setItensExtras([]); setConvertidos([])
  }

  const [previsaoDelivery, setPrevisaoDelivery] = useState({}) // { sku: { seg: n, ter: n, ... } }

  const [estoqueDelivery, setEstoqueDelivery] = useState({})   // { data: { sku: geladeira + armazenagem } } (Logística › Delivery BV)

  // Carrega a previsão de delivery e as contagens recentes do Delivery BV juntas (o pré-preenchimento usa as duas)
  useEffect(() => {
    Promise.all([
      supabase.from('delivery_previsao').select('sku, dia_semana, quantidade'),
      supabase.from('delivery_contagens').select('data, sku, geladeira, armazenagem').gte('data', diaAnterior(isoLocal(new Date()), 15)),
    ]).then(([{ data }, { data: conts }]) => {
      const map = {}
      for (const r of (data || [])) {
        if (!map[r.sku]) map[r.sku] = {}
        map[r.sku][r.dia_semana] = r.quantidade
      }
      const est = {}
      for (const c of (conts || [])) (est[c.data] ??= {})[c.sku] = (c.geladeira || 0) + (c.armazenagem || 0)
      setEstoqueDelivery(est)
      setPrevisaoDelivery(map)
    })
  }, [])

  const DIAS_SEMANA_PT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab']
  const diasVisiveis = diasOrdenados.filter(d => datasAtivas.includes(d))
  const diaAtual = diasVisiveis[0] || null
  const diasResto = diasVisiveis.slice(1)

  function setDel(sku, val) {
    if (!diaAtual) return
    setDiasDelivery(prev => ({
      ...prev,
      [diaAtual]: { ...(prev[diaAtual] || {}), [sku]: parseInt(val) || 0 }
    }))
  }

  function adicionarExtra() {
    if (!novoExtra.nome.trim() || !novoExtra.qtd) return
    const dataExtra = novoExtra.data || diaAtual
    setItensExtras(prev => [...prev, {
      id: Date.now(),
      nome: novoExtra.nome.trim(),
      cat: novoExtra.cat,
      qtd: parseInt(novoExtra.qtd) || 0,
      data: dataExtra,
    }])
    setNovoExtra(p => ({ ...p, nome: '', qtd: '', data: '' }))
  }

  async function exportarPDFProducao() {
    gerarPDFProducao(diaAtual, itensDiaAtual, totalDiaAtual, observacao)
    try {
      const { data: plan, error } = await supabase.from('planejamentos')
        .insert({ data_producao: diaAtual }).select().single()
      if (error) throw error
      const itensParaSalvar = []
      for (const cat of catsDe(itensDiaAtual)) {
        for (const item of (itensDiaAtual[cat] || []).filter(i => i.total > 0)) {
          const emb = embalagens.find(e => e.nome === item.nome)
          if (!emb) continue
          itensParaSalvar.push({
            planejamento_id: plan.id, embalagem_id: emb.id,
            quantidade_bling: item.bling, quantidade_delivery: item.delivery, quantidade_total: item.total,
            quantidade_correio: diasCorreio[diaAtual]?.[emb.codigo] || 0,
          })
        }
      }
      if (itensParaSalvar.length) await supabase.from('planejamento_itens').insert(itensParaSalvar)

      await registrarAcao({
        acao: 'planejamento_salvo',
        descricao: `Planejamento de ${diaAtual} salvo — ${totalDiaAtual} unidades`,
        tabela: 'planejamentos',
        registroId: plan.id,
        dadosAnteriores: { ids_itens: itensParaSalvar.map(i => i.embalagem_id) },
        dadosNovos: { data_producao: diaAtual, total: totalDiaAtual },
      })
    } catch(e) { console.error('Erro ao salvar planejamento:', e) }
    gerarPicking(diaAtual)
  }

  // Ao fechar o planejamento: picking dos pedidos do dia (planilha) fica guardado na Expedição
  async function gerarPicking(dia) {
    const numeros = numerosPorDia[dia] || []
    if (!numeros.length) { setStatusPicking({ tipo: 'warning', texto: 'Picking não gerado: a planilha não tem a coluna "Número pedido" para este dia.' }); return }
    let quem = ''
    try { quem = JSON.parse(sessionStorage.getItem('usuario'))?.nome || '' } catch { /* sem usuário */ }
    setStatusPicking({ tipo: 'info', texto: `Gerando o picking de ${numeros.length} pedidos (buscando no Bling)… 0/${numeros.length}` })
    try {
      const r = await gerarPickingDoDia(dia, numeros, quem, (feitos, total) =>
        setStatusPicking({ tipo: 'info', texto: `Gerando o picking de ${total} pedidos (buscando no Bling)… ${feitos}/${total}` }))
      setStatusPicking({ tipo: r.faltando.length ? 'warning' : 'ok', texto:
        `Picking de ${headerDia(dia)} salvo na Expedição: ${r.total} pedido${r.total === 1 ? '' : 's'}.` +
        (r.faltando.length ? ` Não achei no Bling: ${r.faltando.join(', ')}.` : '') })
    } catch (e) {
      setStatusPicking({ tipo: 'danger', texto: `Picking não gerado: ${e.message}${e.reconectar ? ' (conecte o Bling em Logística › Expedição)' : ''}`, tentar: dia })
    }
  }

  // Delivery de um dia de produção = previsão (sexta = Sex+Sáb+Dom+Seg) − estoque da contagem do Delivery BV
  // da véspera (geladeira + armazenagem, lançada depois do restock). A contagem de quinta cobre os mesmos
  // Sex+Sáb+Dom+Seg da produção de sexta. Sem contagem na véspera (ex.: produção de segunda) ou SKU não
  // contado: previsão cheia. Devolve { porSku: { sku: { previsto, estoque, qtd } }, dataContagem }.
  function deliveryDoDia(dia) {
    const dow = DIAS_SEMANA_PT[new Date(dia + 'T12:00:00').getDay()]
    const diasSomar = dow === 'sex' ? ['sex', 'sab', 'dom', 'seg'] : [dow]
    const dataContagem = diaAnterior(dia)
    const est = estoqueDelivery[dataContagem]
    const porSku = {}
    const ocultos = skusOcultos(embalagens)   // sazonal fora de temporada não entra pela previsão
    for (const [sku, pDias] of Object.entries(previsaoDelivery)) {
      if (ocultos.has(sku)) continue
      const previsto = diasSomar.reduce((s, d) => s + (pDias[d] || 0), 0)
      const estoque = est?.[sku]
      porSku[sku] = { previsto, estoque, qtd: estoque == null ? previsto : Math.max(0, previsto - estoque) }
    }
    return { porSku, dataContagem: est ? dataContagem : null }
  }

  // Pré-preenche delivery ao selecionar datas (não sobrescreve valores já editados)
  useEffect(() => {
    if (!diaAtual || Object.keys(previsaoDelivery).length === 0) return
    setDiasDelivery(prev => {
      const novo = { ...prev }
      for (const dia of diasVisiveis) {
        if (novo[dia] && Object.keys(novo[dia]).length > 0) continue
        const previsaoDia = {}
        for (const [sku, { qtd }] of Object.entries(deliveryDoDia(dia).porSku)) if (qtd > 0) previsaoDia[sku] = qtd
        if (Object.keys(previsaoDia).length > 0) novo[dia] = previsaoDia
      }
      return novo
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasAtivas, previsaoDelivery, estoqueDelivery])

  // Monta dados do dia atual (CSV + extras manuais)
  const itensDiaAtual = {}
  if (diaAtual) {
    for (const cat of catsDe(embalagens)) {
      const itens = embalagens.filter(e => e.categoria === cat).map(e => ({
        nome: e.nome, sku: e.codigo,
        bling: diasBling[diaAtual]?.[e.codigo] || 0,
        delivery: diasDelivery[diaAtual]?.[e.codigo] || 0,
        total: (diasBling[diaAtual]?.[e.codigo] || 0) + (diasDelivery[diaAtual]?.[e.codigo] || 0),
      })).filter(i => i.total > 0)
      // Adiciona extras manuais na categoria correta — filtra pela data selecionada
      const extras = itensExtras.filter(x => x.cat === cat && x.qtd > 0 && x.data === diaAtual)
        .map(x => ({ nome: x.nome, sku: null, bling: 0, delivery: 0, total: x.qtd, extra: true, extraId: x.id }))
      const todos = [...itens, ...extras]
      if (todos.length) itensDiaAtual[cat] = todos
    }
    // Extras sem categoria reconhecida vão para "Outros"
    const semCat = itensExtras.filter(x => !catsDe(embalagens).includes(x.cat) && x.qtd > 0 && x.data === diaAtual)
    if (semCat.length) {
      itensDiaAtual['Outros'] = semCat.map(x => ({ nome: x.nome, sku: null, bling: 0, delivery: 0, total: x.qtd, extra: true, extraId: x.id }))
    }
  }
  const totalDiaAtual = Object.values(itensDiaAtual).flat().reduce((s, i) => s + i.total, 0)
  const temDados = diasOrdenados.length > 0
  const temPedido = sku => diasVisiveis.some(d => (diasBling[d]?.[sku] || 0) + (diasDelivery[d]?.[sku] || 0) > 0)

  if (loading) return <div className="loading"><RefreshCw size={16} className="spin" /> Carregando...</div>

  return (
    <>
      {/* Barra de ações */}
      <div className="card card-pad">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}>
          <div>
            <label className="form-label" style={{ marginBottom: 5, display: 'block' }}>Pedidos em aberto</label>
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn btn-primary" onClick={importarDoBling} disabled={importando}>
                {importando ? <><RefreshCw size={14} className="spin" /> Importando...</> : <><RefreshCw size={14} /> Importar do Bling</>}
              </button>
              <button className="btn btn-ghost" onClick={() => fileRef.current?.click()} disabled={importando} title="Reserva: planilha exportada do Bling">
                <Upload size={14} /> CSV
              </button>
            </div>
            <input ref={fileRef} type="file" accept=".csv" style={{ display: 'none' }}
              onChange={e => { if (e.target.files[0]) handleFile(e.target.files[0]); e.target.value = '' }} />
          </div>
          {statusBling && (
            <div className={`alert-banner ${statusBling.tipo}`} style={{ flexBasis: '100%', order: 99, fontSize: 12 }}>{statusBling.texto}</div>
          )}

          {temDados && (
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              {/* Campo de observação */}
              {diaAtual && (
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" style={{ marginBottom: 3 }}>Observação (aparece no PDF)</label>
                  <input className="form-input" value={observacao} onChange={e => setObservacao(e.target.value)}
                    placeholder="Ex: Produção reduzida, faltou Whey..."
                    style={{ width: 280, fontSize: 12 }} />
                </div>
              )}
              <button className="btn btn-ghost" onClick={limpar}><Trash2 size={14} /> Limpar</button>
              {diaAtual && totalDiaAtual > 0 && (
                <button className="btn btn-gold" onClick={exportarPDFProducao}>
                  <FileText size={14} /> PDF Produção
                </button>
              )}
              {diaAtual && csvRaw && onIrLogistica && (
                <button className="btn btn-outline" onClick={() => onIrLogistica(csvRaw)}>
                  🚚 Ir para Logística
                </button>
              )}
              {statusPicking && (
                <div className={`alert-banner ${statusPicking.tipo}`} style={{ flexBasis: '100%', fontSize: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ flex: 1 }}>📦 {statusPicking.texto}</span>
                  {statusPicking.tentar && <button className="btn btn-ghost btn-sm" onClick={() => gerarPicking(statusPicking.tentar)}>Tentar de novo</button>}
                </div>
              )}
              {diaAtual && (
                <button className="btn btn-primary" onClick={() => gerarPDFCompleto(diasVisiveis, diasBling, diasDelivery, embalagens, diaAtual, itensExtras, previsaoDelivery)}>
                  <FileText size={14} /> PDF Produção Completa
                </button>
              )}
              {datasAtivas.length > 0 && (
                <button className="btn btn-ghost" onClick={() => gerarPDFCorreio(datasAtivas, diasCorreio, embalagens)}
                  style={{borderColor:'var(--warning)',color:'var(--warning)'}}>
                  📮 PDF Envio
                </button>
              )}
            </div>
          )}
        </div>

        {temDados && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 14 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--gray-500)' }}>SELECIONE AS DATAS:</span>
            {diasOrdenados.map(d => {
              const ativa = datasAtivas.includes(d)
              const idx = datasAtivas.indexOf(d)
              const nPed = pedidosPorDia[d] || 0
              return (
                <button key={d} className={`btn btn-sm ${ativa ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => toggleData(d)} style={{ fontSize: 12, display:'flex', alignItems:'center', gap:5 }}>
                  {ativa && idx === 0 ? '🎯 ' : ''}{headerDia(d)}
                  {nPed > 0 && (
                    <span style={{
                      background: ativa ? 'rgba(255,255,255,.3)' : 'var(--purple-pale)',
                      color: ativa ? '#fff' : 'var(--purple)',
                      fontSize: 10, fontWeight: 700,
                      padding: '1px 5px', borderRadius: 999, lineHeight: 1.6,
                    }}>{nPed}</span>
                  )}
                </button>
              )
            })}
            {datasAtivas.length === 0 && (
              <span style={{ fontSize: 12, color: 'var(--danger)', fontWeight: 600 }}>
                Selecione pelo menos uma data para ver a tabela
              </span>
            )}
            {datasAtivas.length > 0 && (() => {
              const totalPed = datasAtivas.reduce((s,d) => s + (pedidosPorDia[d]||0), 0)
              return totalPed > 0 ? (
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--purple)', marginLeft: 4, padding:'4px 10px', background:'var(--purple-pale)', borderRadius:999 }}>
                  📦 {totalPed} pedido{totalPed!==1?'s':''} selecionado{totalPed!==1?'s':''}
                </span>
              ) : null
            })()}
          </div>
        )}

        {temDados && convertidos.length > 0 && (
          <div className="alert-banner info" style={{ marginTop: 14 }}>
            🔁 Convertido para a produção:{' '}
            {convertidos.map(c => (
              <span key={c.nome} style={{ display: 'inline-block', marginRight: 12 }}>
                <b>{c.vendidos}</b> {c.nome} → <b>{(c.vendidos * c.fator).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}</b> {c.nomePara}
                {' '}(× {c.fator.toLocaleString('pt-BR')})
              </span>
            ))}
            <span style={{ color: 'var(--gray-500)' }}> — soma em todas as datas do arquivo; por dia, fração arredonda para cima.</span>
          </div>
        )}

        {!temDados && (
          <div className="alert-banner info" style={{ marginTop: 14 }}>
            💡 Aceita dois formatos do Bling: relatório de produção (por SKU) ou relatório de vendas (por pedido).
            Importe o CSV e selecione as datas que quer incluir.
          </div>
        )}
      </div>

      {/* Sugestões de SKUs não cadastrados */}
      {sugestoes.length > 0 && (
        <div className="card card-pad" style={{ border: '2px solid var(--gold)', marginBottom: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <div>
              <div style={{ fontWeight: 800, fontSize: 14, color: 'var(--gold)' }}>
                ⚠️ {sugestoes.filter(s=>!s.confirmado&&!s.cadastrado).length} produto(s) não cadastrado(s) encontrado(s) no CSV
              </div>
              <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>
                <strong>Cadastrar</strong> → entra no sistema permanentemente e aparece na produção normalmente ·
                <strong> Confirmar</strong> → adiciona só para hoje como item extra
              </div>
            </div>
            {sugestoes.every(s=>s.confirmado||s.cadastrado) && (
              <span style={{ fontSize: 12, color: 'var(--ok)', fontWeight: 700 }}>✓ Todos resolvidos</span>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {sugestoes.map(s => (
              <div key={s.id} style={{
                display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap',
                padding: '10px 12px', borderRadius: 8,
                background: s.cadastrado ? '#f0fdf4' : s.confirmado ? '#fffbf0' : 'var(--white)',
                border: `1px solid ${s.cadastrado ? 'var(--ok)' : s.confirmado ? 'var(--gold)' : 'var(--gray-200)'}`,
                opacity: (s.confirmado || s.cadastrado) ? 0.75 : 1,
              }}>
                <span style={{ fontSize: 11, color: 'var(--gray-400)', fontFamily: 'monospace', flexShrink: 0 }}>
                  SKU: {s.sku}
                </span>
                <input className="form-input" value={s.nome}
                  disabled={s.confirmado || s.cadastrado}
                  onChange={e => setSugestoes(prev => prev.map(x => x.id===s.id ? {...x, nome:e.target.value} : x))}
                  placeholder="Nome do produto" style={{ flex: 1, minWidth: 160, fontSize: 13 }} />
                <select className="form-input" value={s.cat}
                  disabled={s.confirmado || s.cadastrado}
                  onChange={e => setSugestoes(prev => prev.map(x => x.id===s.id ? {...x, cat:e.target.value} : x))}
                  style={{ width: 160, fontSize: 13 }}>
                  {ORDEM_CATS.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <input type="number" className="form-input" value={s.qtd} min={1}
                  disabled={s.confirmado || s.cadastrado}
                  onChange={e => setSugestoes(prev => prev.map(x => x.id===s.id ? {...x, qtd:parseInt(e.target.value)||0} : x))}
                  style={{ width: 72, fontSize: 13 }} />
                <select className="form-input" value={s.data}
                  disabled={s.confirmado || s.cadastrado}
                  onChange={e => setSugestoes(prev => prev.map(x => x.id===s.id ? {...x, data:e.target.value} : x))}
                  style={{ width: 120, fontSize: 13 }}>
                  {diasOrdenados.map(d => <option key={d} value={d}>{headerDia(d)}</option>)}
                </select>

                {s.cadastrado ? (
                  <span style={{ fontSize: 12, color: 'var(--ok)', fontWeight: 700, flexShrink: 0 }}>✓ Cadastrado</span>
                ) : s.confirmado ? (
                  <button className="btn btn-ghost btn-sm" style={{ color:'var(--gray-400)', flexShrink:0 }}
                    onClick={() => {
                      setSugestoes(prev => prev.map(x => x.id===s.id ? {...x, confirmado:false} : x))
                      setItensExtras(prev => prev.filter(x => x.id !== s.id))
                    }}>↩ Desfazer</button>
                ) : (
                  <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                    {/* Cadastrar permanentemente */}
                    <button className="btn btn-sm btn-primary" style={{ fontSize: 12, padding: '5px 10px' }}
                      onClick={() => setSugestoeCadastrando(s)}>
                      + Cadastrar
                    </button>
                    {/* Só para hoje */}
                    <button className="btn btn-sm" style={{ background:'var(--gold)', color:'#fff', border:'none', fontSize: 12, padding: '5px 10px' }}
                      onClick={() => {
                        setSugestoes(prev => prev.map(x => x.id===s.id ? {...x, confirmado:true} : x))
                        setItensExtras(prev => [...prev, { id: s.id, nome: s.nome, cat: s.cat, qtd: s.qtd, data: s.data }])
                      }}>
                      Só hoje
                    </button>
                    <button className="btn btn-ghost btn-sm" style={{ color:'var(--danger)' }}
                      onClick={() => setSugestoes(prev => prev.filter(x => x.id !== s.id))}>✕</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Modal cadastro rápido de produto */}
      {sugestoesCadastrando && (
        <ModalCadastrarProduto
          sugestao={sugestoesCadastrando}
          embalagens={embalagens}
          onClose={() => setSugestoeCadastrando(null)}
          onSalvo={(s, embalagem) => {
            // Marca como cadastrado e adiciona ao embalagens local para reconhecimento imediato
            setSugestoes(prev => prev.map(x => x.id===s.id ? {...x, cadastrado:true} : x))
            setEmbalagens(prev => [...prev, embalagem])
            setSugestoeCadastrando(null)
          }}
        />
      )}

      {/* Tabs de navegação — só aparecem quando há dados e datas selecionadas */}
      {temDados && datasAtivas.length > 0 && (
        <div style={{ display: 'flex', gap: 4 }}>
          <button className={`tab${abaPlano === 'itens' ? ' active' : ''}`} onClick={() => setAbaPlano('itens')}>
            📋 Itens de Produção
          </button>
          <button className={`tab${abaPlano === 'preparacoes' ? ' active' : ''}`} onClick={() => setAbaPlano('preparacoes')}>
            🧪 Preparações Necessárias
          </button>
        </div>
      )}

      {/* Aviso sem data */}
      {temDados && datasAtivas.length === 0 && (
        <div className="card card-pad">
          <div className="alert-banner info">
            👆 Selecione pelo menos uma data acima para ver a tabela de planejamento.
          </div>
        </div>
      )}

      {/* De onde vem o Delivery do dia: contagem do Delivery BV da véspera ou previsão cheia */}
      {temDados && diaAtual && abaPlano === 'itens' && Object.keys(previsaoDelivery).length > 0 && (() => {
        const { porSku, dataContagem } = deliveryDoDia(diaAtual)
        const ls = Object.values(porSku)
        const previsto = ls.reduce((s, l) => s + l.previsto, 0)
        const aProduzir = ls.reduce((s, l) => s + l.qtd, 0)
        if (!dataContagem) return (
          <div className="alert-banner warning">
            Delivery de {headerDia(diaAtual)}: sem contagem do Delivery BV em {headerDia(diaAnterior(diaAtual))}, usando a previsão cheia ({previsto} un).
          </div>
        )
        return (
          <div className="alert-banner info">
            Delivery de {headerDia(diaAtual)}: previsão {previsto} un, descontado o estoque contado em {headerDia(dataContagem)} (geladeira + armazenagem) = {aProduzir} un a produzir.
            Passe o mouse no Delivery de cada produto para ver a conta.
          </div>
        )
      })()}

      {/* Tabela */}
      {temDados && datasAtivas.length > 0 && abaPlano === 'itens' && (
        <div className="card">
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left', padding: '10px 14px', background: 'var(--gray-50)', borderBottom: '2px solid var(--gray-200)', minWidth: 200 }}>
                    Produto
                  </th>
                  {diaAtual && (
                    <th colSpan={3} style={{ textAlign: 'center', padding: '10px 14px', background: 'var(--purple-pale)', borderBottom: '2px solid var(--purple)', color: 'var(--purple)', fontWeight: 800, whiteSpace: 'nowrap' }}>
                      🎯 {headerDia(diaAtual)}
                    </th>
                  )}
                  {diasResto.map(d => (
                    <th key={d} style={{ textAlign: 'center', padding: '10px 10px', background: 'var(--gray-50)', borderBottom: '2px solid var(--gray-200)', color: 'var(--gray-600)', fontWeight: 700, whiteSpace: 'nowrap', fontSize: 12 }}>
                      {headerDia(d)}
                    </th>
                  ))}
                </tr>
                <tr>
                  <th style={{ padding: '6px 14px', background: 'var(--gray-50)', borderBottom: '1px solid var(--gray-200)' }}></th>
                  {diaAtual && (
                    <>
                      <th style={{ textAlign: 'center', padding: '6px 10px', background: 'var(--purple-ghost)', borderBottom: '1px solid var(--gray-200)', fontSize: 11, color: 'var(--gray-500)', fontWeight: 700 }}>Bling</th>
                      <th style={{ textAlign: 'center', padding: '6px 10px', background: 'var(--purple-ghost)', borderBottom: '1px solid var(--gray-200)', fontSize: 11, color: 'var(--gray-500)', fontWeight: 700 }}>Delivery</th>
                      <th style={{ textAlign: 'center', padding: '6px 10px', background: 'var(--purple-ghost)', borderBottom: '1px solid var(--gray-200)', fontSize: 11, color: 'var(--purple)', fontWeight: 800 }}>Total</th>
                    </>
                  )}
                  {diasResto.map(d => (
                    <th key={d} style={{ textAlign: 'center', padding: '6px 10px', background: 'var(--gray-50)', borderBottom: '1px solid var(--gray-200)', fontSize: 11, color: 'var(--gray-400)', fontWeight: 700 }}>Total</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {catsDe(embalagens.filter(e => !ocultoSazonal(e) || temPedido(e.codigo))).map(cat => {
                  // Sazonal fora de temporada só aparece se veio pedido de verdade no CSV
                  const itens = embalagens.filter(e => e.categoria === cat && (!ocultoSazonal(e) || temPedido(e.codigo)))
                  if (!itens.length) return null
                  return [
                    <tr key={`cat-${cat}`}>
                      <td colSpan={4 + diasResto.length} style={{ background: 'var(--purple-pale)', padding: '7px 14px', fontWeight: 800, fontSize: 11, color: 'var(--purple)', textTransform: 'uppercase', letterSpacing: '.05em' }}>
                        {cat}
                      </td>
                    </tr>,
                    ...itens.map(e => {
                      const bAtual = diaAtual ? (diasBling[diaAtual]?.[e.codigo] || 0) : 0
                      const del = diaAtual ? (diasDelivery[diaAtual]?.[e.codigo] || 0) : 0
                      const tot = bAtual + del
                      const temResto = diasResto.some(d => (diasBling[d]?.[e.codigo] || 0) + (diasDelivery[d]?.[e.codigo] || 0) > 0)
                      if (e.extra) {
                        // Item extra manual
                        return (
                          <tr key={`extra-${e.extraId}`} style={{ background: '#fffbf0' }}>
                            <td style={{ padding: '9px 14px', fontWeight: 600, borderBottom: '1px solid var(--gray-100)' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span style={{ fontSize: 10, background: 'var(--gold)', color: '#fff', padding: '1px 5px', borderRadius: 4, fontWeight: 700, flexShrink: 0 }}>EXTRA</span>
                              {e.nome}
                              {(() => { const x = itensExtras.find(ix=>ix.id===e.extraId); return x?.data && x.data !== diaAtual ? <span style={{fontSize:10,color:'var(--gray-400)',marginLeft:4}}>({headerDia(x.data)})</span> : null })()}
                            </div>
                          </td>
                            {diaAtual && (
                              <>
                                <td style={{ textAlign: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', color: 'var(--gray-300)', background: 'var(--purple-ghost)' }}>—</td>
                                <td style={{ textAlign: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', background: 'var(--purple-ghost)' }}>
                                  <input type="number" min={0} value={e.total || ''}
                                    onChange={ev => setItensExtras(prev => prev.map(x => x.id === e.extraId ? { ...x, qtd: parseInt(ev.target.value) || 0 } : x))}
                                    style={{ width: 60, padding: '5px 6px', border: '1.5px solid var(--gold)', borderRadius: 6, fontSize: 13, fontWeight: 700, textAlign: 'center', background: '#fffbf0', outline: 'none' }} />
                                </td>
                                <td style={{ textAlign: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', fontWeight: 800, fontSize: 15, color: 'var(--gray-800)', background: 'var(--purple-ghost)' }}>
                                  {e.total > 0 ? e.total : '—'}
                                </td>
                              </>
                            )}
                            {diasResto.map(d => (
                              <td key={d} style={{ textAlign: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', color: 'var(--gray-800)', fontWeight: itensExtras.find(x=>x.id===e.extraId)?.data===d?700:300 }}>
                                {itensExtras.find(x=>x.id===e.extraId)?.data===d ? e.total : '—'}
                              </td>
                            ))}
                            <td style={{ padding: '0 6px' }}>
                              <button onClick={() => setItensExtras(prev => prev.filter(x => x.id !== e.extraId))}
                                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--danger)', fontSize: 14, padding: 2 }}>✕</button>
                            </td>
                          </tr>
                        )
                      }
                      return (
                        <tr key={e.codigo} style={{ opacity: tot === 0 && !temResto ? 0.4 : 1 }}>
                          <td style={{ padding: '9px 14px', fontWeight: tot > 0 ? 600 : 400, borderBottom: '1px solid var(--gray-100)' }}>{e.nome}</td>
                          {diaAtual && (
                            <>
                              <td style={{ textAlign: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', color: bAtual > 0 ? 'var(--purple)' : 'var(--gray-300)', fontWeight: bAtual > 0 ? 700 : 400, background: 'var(--purple-ghost)' }}>
                                {bAtual > 0 ? bAtual : '—'}
                              </td>
                              <td style={{ textAlign: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', background: 'var(--purple-ghost)' }}
                                title={(() => { const x = deliveryDoDia(diaAtual).porSku[e.codigo]; return x?.estoque != null ? `previsão ${x.previsto} − estoque ${x.estoque} = ${x.qtd}` : x?.previsto ? `previsão ${x.previsto} (sem contagem na véspera)` : undefined })()}>
                                <input type="number" min={0} value={del || ''} placeholder="0"
                                  onChange={ev => setDel(e.codigo, ev.target.value)}
                                  style={{ width: 60, padding: '5px 6px', border: `1.5px solid ${del > 0 ? 'var(--ok)' : 'var(--gray-200)'}`, borderRadius: 6, fontSize: 13, fontWeight: 700, textAlign: 'center', background: del > 0 ? 'var(--ok-pale)' : 'var(--white)', outline: 'none' }} />
                              </td>
                              <td style={{ textAlign: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', fontWeight: 800, fontSize: 15, color: tot > 0 ? 'var(--gray-800)' : 'var(--gray-300)', background: 'var(--purple-ghost)' }}>
                                {tot > 0 ? tot : '—'}
                              </td>
                            </>
                          )}
                          {diasResto.map(d => {
                            const bR = diasBling[d]?.[e.codigo] || 0
                            const dR = diasDelivery[d]?.[e.codigo] || 0
                            const totR = bR + dR
                            return (
                              <td key={d} style={{ textAlign: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', color: totR > 0 ? 'var(--gray-800)' : 'var(--gray-300)', fontWeight: totR > 0 ? 600 : 400 }}>
                                {totR > 0 ? totR : '—'}
                              </td>
                            )
                          })}
                        </tr>
                      )
                    })
                  ]
                })}
              </tbody>
            </table>
          </div>

          {/* Adicionar item extra */}
          {diaAtual && (
            <div style={{ padding: '12px 16px', borderTop: '1px solid var(--gray-100)', background: '#fffbf0', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--gold)', flexShrink: 0 }}>+ Item extra:</span>
              <input className="form-input" placeholder="Nome do produto"
                value={novoExtra.nome} onChange={e => setNovoExtra(p => ({ ...p, nome: e.target.value }))}
                style={{ flex: 1, minWidth: 160, fontSize: 13 }} />
              <select className="form-input" value={novoExtra.cat}
                onChange={e => setNovoExtra(p => ({ ...p, cat: e.target.value }))}
                style={{ width: 170, fontSize: 13 }}>
                {ORDEM_CATS.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <input type="number" className="form-input" placeholder="Qtd" min={1}
                value={novoExtra.qtd} onChange={e => setNovoExtra(p => ({ ...p, qtd: e.target.value }))}
                style={{ width: 72, fontSize: 13 }}
                onKeyDown={e => { if (e.key === 'Enter') adicionarExtra() }} />
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ fontSize: 11, color: 'var(--gray-500)', flexShrink: 0 }}>Data:</span>
                <select className="form-input" value={novoExtra.data || diaAtual}
                  onChange={e => setNovoExtra(p => ({ ...p, data: e.target.value }))}
                  style={{ width: 120, fontSize: 13 }}>
                  {diasVisiveis.map(d => (
                    <option key={d} value={d}>{headerDia(d)}{d === diaAtual ? ' (hoje)' : ''}</option>
                  ))}
                </select>
              </div>
              <button className="btn btn-gold" onClick={adicionarExtra}
                disabled={!novoExtra.nome.trim() || !novoExtra.qtd}>
                + Adicionar
              </button>
            </div>
          )}

          {/* Totais por dia */}
          {totalDiaAtual > 0 && (
            <div style={{ padding: '10px 20px', borderTop: '2px solid var(--purple-pale)', display: 'flex', gap: 0, overflowX: 'auto' }}>
              {/* Dia atual */}
              <div style={{ flex: '0 0 auto', padding: '6px 20px 6px 0', borderRight: '1px solid var(--gray-200)', marginRight: 20 }}>
                <div style={{ fontSize: 11, color: 'var(--purple)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.04em' }}>🎯 {headerDia(diaAtual)}</div>
                <div style={{ fontSize: 20, fontWeight: 800, color: 'var(--purple)' }}>{totalDiaAtual.toLocaleString('pt-BR')} un</div>
              </div>
              {/* Dias restantes */}
              {diasResto.map(d => {
                const totalD = Object.values(embalagens
                  .reduce((acc, e) => {
                    const bR = diasBling[d]?.[e.codigo] || 0
                    const dR = diasDelivery[d]?.[e.codigo] || 0
                    acc[e.codigo] = (bR + dR)
                    return acc
                  }, {})).reduce((s, v) => s + v, 0)
                + itensExtras.filter(x => x.data === d).reduce((s, x) => s + x.qtd, 0)
                if (!totalD) return null
                return (
                  <div key={d} style={{ flex: '0 0 auto', padding: '6px 20px 6px 0', marginRight: 20 }}>
                    <div style={{ fontSize: 11, color: 'var(--gray-500)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.04em' }}>{headerDia(d)}</div>
                    <div style={{ fontSize: 20, fontWeight: 800, color: 'var(--gray-700)' }}>{totalD.toLocaleString('pt-BR')} un</div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Aba Preparações Necessárias */}
      {temDados && datasAtivas.length > 0 && abaPlano === 'preparacoes' && (
        <AbaPreparacoes
          itensDiaAtual={itensDiaAtual}
          itensExtras={itensExtras}
          diasVisiveis={diasVisiveis}
          diasBling={diasBling}
          diasDelivery={diasDelivery}
          preparacoesData={preparacoesData}
          diaAtual={diaAtual}
        />
      )}
    </>
  )
}
