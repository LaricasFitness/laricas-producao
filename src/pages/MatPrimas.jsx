import { useState, useEffect, useRef } from 'react'
import { supabase } from '../supabase'
import { Plus, RefreshCw, Save, Pencil, Upload, FileText } from 'lucide-react'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import { mesFechado, avisoMesFechado, avisoContagemFechada } from '../lib/cmv'
import { perguntar } from '../lib/perguntar'
import { ultimaContagem, perguntarSeJaContada as perguntarContada, BarraContagem, Estrela, marcarContagemSemanal, modoContagemInicial, faltamNoFechamento, avisoFaltamNoFechamento } from '../lib/contagem'
import { lerBuscaNF, nfCombina, descreverBuscaNF } from '../lib/nf'
import { BotaoCadeado, conferido, descreverConferencia, erroCadeado } from '../lib/cadeado'
import { arquivoParaEnvio } from '../lib/arquivoEnvio'
import { useBloqueioConferencia, podeLancarConferencia, AvisoProducaoPendente } from '../lib/diasProducao'
import { somarEstoqueMP, useUmaVez } from '../lib/estoqueMP'

const CATEGORIAS = ['Lácteos','Chocolates','Proteínas','Farinhas','Adoçantes','Gorduras','Conservantes','Temperos','Frutas e Nuts','Outros']
const UNIDADES = ['g','ml','kg','l','un']

function fmt(n, dec=2) { return Number(n||0).toLocaleString('pt-BR',{minimumFractionDigits:dec,maximumFractionDigits:dec}) }
function fmtR(n) { return `R$ ${fmt(n,2)}` }

// ═══════════════════════════════════════════════════════════════
// Fonte única de verdade para os valores derivados de uma compra.
// Toda inclusão, edição, troca de produto ou exclusão passa por aqui.
// ═══════════════════════════════════════════════════════════════

// Preço médio da MP: média ponderada dos últimos 30 dias; sem compra
// na janela, média de todo o histórico. Nunca grava zero.
export async function recalcularCustoMP(mpId) {
  if (!mpId) return null
  const soma = rows => rows.reduce((a, r) => ({
    q: a.q + (parseFloat(r.quantidade) || 0),
    c: a.c + (parseFloat(r.custo_total) || 0),
  }), { q: 0, c: 0 })

  const desde30 = new Date(); desde30.setDate(desde30.getDate() - 30)
  const { data: rec } = await supabase.from('mp_compras')
    .select('quantidade, custo_total').eq('materia_prima_id', mpId)
    .gte('data_compra', desde30.toISOString().slice(0, 10))
  let t = soma(rec || [])

  if (t.q <= 0) {
    const { data: todas } = await supabase.from('mp_compras')
      .select('quantidade, custo_total').eq('materia_prima_id', mpId)
    t = soma(todas || [])
  }

  const preco = t.q > 0 ? t.c / t.q : null
  if (preco && preco > 0) {
    await supabase.from('materias_primas')
      .update({ custo_unitario: preco, atualizado_em: new Date().toISOString() })
      .eq('id', mpId)
  }
  return preco
}

// Última contagem física da MP (conferência ou inventário): { data, ts }, ou null — regra em lib/contagem.js
const ultimaContagemMP = mpId => ultimaContagem('mp', mpId)

// Quanto de uma compra lançada ainda está no saldo. A data da NF não diz quando a
// mercadoria chegou, então o critério é o MOMENTO do lançamento: compra lançada antes
// da última contagem foi absorvida por ela (o saldo virou o número contado).
async function parcelaNoSaldo(compra) {
  if (compra.entrou_no_saldo === false) return 0
  const cont = await ultimaContagemMP(compra.materia_prima_id)
  if (cont && new Date(compra.criado_em) <= new Date(cont.ts)) return 0
  return parseFloat(compra.quantidade) || 0
}

// Compra corrigida (ou apagada) depois de uma contagem: a contagem guardou uma foto do saldo do sistema
// (estoque_sistema) e do custo (custo_unitario) com o lançamento errado, e é essa foto que dá a diferença
// e o valor contado no histórico da conferência. Corrige a foto da primeira contagem que absorveu a
// compra: o saldo pela diferença de quantidade e o custo pelo preço médio daquele momento (mesma regra
// do recalcularCustoMP: compras dos 30 dias anteriores). Não mexe no número contado nem no estoque atual.
async function corrigirContagemPosterior(compra, qtdNova) {
  const mpId = compra.materia_prima_id
  if (!mpId || !compra.criado_em) return
  const { data: confs } = await supabase.from('conferencia_mp')
    .select('id, data_conferencia, estoque_sistema, criado_em').eq('materia_prima_id', mpId)
    .gt('criado_em', compra.criado_em).order('criado_em').limit(1)
  const c = confs?.[0]
  if (!c) return
  const de = new Date(c.data_conferencia + 'T12:00:00'); de.setDate(de.getDate() - 30)
  const { data: rec } = await supabase.from('mp_compras').select('quantidade, custo_total')
    .eq('materia_prima_id', mpId).gte('data_compra', de.toISOString().slice(0, 10)).lte('criado_em', c.criado_em)
  const q = (rec || []).reduce((t, r) => t + (parseFloat(r.quantidade) || 0), 0)
  const v = (rec || []).reduce((t, r) => t + (parseFloat(r.custo_total) || 0), 0)
  const upd = {}
  const delta = compra.entrou_no_saldo === false ? 0 : (parseFloat(qtdNova) || 0) - (parseFloat(compra.quantidade) || 0)
  if (delta) upd.estoque_sistema = (parseFloat(c.estoque_sistema) || 0) + delta
  if (q > 0 && v > 0) upd.custo_unitario = v / q
  if (Object.keys(upd).length) await supabase.from('conferencia_mp').update(upd).eq('id', c.id)
}

// NF com data igual ou anterior à última contagem: só quem recebeu sabe se a mercadoria
// já estava lá. Devolve o conjunto de MPs que NÃO somam ao saldo, ou null para voltar.
const perguntarSeJaContada = (itens, dataCompra) =>
  perguntarContada('mp', itens.map(it => ({ ...it, id: it.mp_id })), dataCompra)

// Número da NF sem pontuação nem zeros à esquerda (000.074.478 = 74478)
const nfNormal = n => String(n || '').replace(/\D/g, '').replace(/^0+/, '')

// Avisa se a mesma MP + NF + quantidade já foi lançada. true = pode seguir
async function confirmarSemDuplicata(itens) {
  const dup = []
  for (const it of itens) {
    if (!it.mp_id || !it.numero_nf) continue
    const { data } = await supabase.from('mp_compras')
      .select('id, numero_nf, data_compra, criado_em, materias_primas(nome)')
      .eq('materia_prima_id', it.mp_id).eq('quantidade', it.quantidade)
    const achada = (data || []).find(c => nfNormal(c.numero_nf) === nfNormal(it.numero_nf))
    if (achada) dup.push(`• ${achada.materias_primas?.nome} — NF ${it.numero_nf}, data ${new Date(achada.data_compra + 'T12:00:00').toLocaleDateString('pt-BR')}, lançada em ${new Date(achada.criado_em).toLocaleDateString('pt-BR')}`)
  }
  if (!dup.length) return true
  return window.confirm(`Estas compras já foram lançadas com a mesma NF e quantidade:\n\n${dup.join('\n')}\n\nLançar de novo mesmo assim?`)
}

// Pega erro de digitação antes de gravar: preço por kg/L/un ou quantidade muito
// diferentes das últimas 5 compras do insumo. Sem histórico, não alerta.
// itens: [{ mp_id, nome, unidade, quantidade (na unidade base), custo_total }]; ignorarId = compra em edição
const LIMITE_PRECO = 0.30, LIMITE_QTD = 3
const mediana = v => { const a = [...v].sort((x, y) => x - y), m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2 }
async function confirmarValoresNormais(itens, ignorarId = null) {
  const avisos = []
  for (const it of itens) {
    const qtd = parseFloat(it.quantidade) || 0, custo = parseFloat(it.custo_total) || 0
    if (!it.mp_id || qtd <= 0) continue
    const { data } = await supabase.from('mp_compras').select('id, quantidade, custo_total')
      .eq('materia_prima_id', it.mp_id).order('data_compra', { ascending: false }).limit(6)
    const hist = (data || []).filter(c => c.id !== ignorarId && parseFloat(c.quantidade) > 0).slice(0, 5)
    if (!hist.length) continue
    const grande = it.unidade === 'g' || it.unidade === 'ml'
    const f = grande ? 1000 : 1, un = it.unidade === 'g' ? 'kg' : it.unidade === 'ml' ? 'L' : (it.unidade || 'un')
    const precoRef = mediana(hist.map(c => parseFloat(c.custo_total) / parseFloat(c.quantidade)))
    const qtdRef = mediana(hist.map(c => parseFloat(c.quantidade)))
    if (custo > 0 && precoRef > 0) {
      const dif = custo / qtd / precoRef - 1
      if (Math.abs(dif) > LIMITE_PRECO) avisos.push(
        `${it.nome}: preço R$ ${fmt(custo / qtd * f, 2)}/${un} — nas últimas compras, R$ ${fmt(precoRef * f, 2)}/${un} (${dif > 0 ? '+' : ''}${fmt(dif * 100, 0)}%)`)
    }
    if (qtdRef > 0 && (qtd > qtdRef * LIMITE_QTD || qtd < qtdRef / LIMITE_QTD)) avisos.push(
      `${it.nome}: quantidade ${fmt(qtd / f, grande ? 2 : 0)} ${un} — costuma vir ${fmt(qtdRef / f, grande ? 2 : 0)} ${un}`)
  }
  if (!avisos.length) return true
  const resp = await perguntar({
    titulo: 'Confira antes de lançar',
    texto: 'Estes valores estão bem diferentes das últimas compras. Pode ser erro de digitação (vírgula, unidade, valor total × unitário):',
    itens: avisos,
    opcoes: [
      { valor: false, rotulo: 'Voltar e corrigir', classe: 'btn-primary' },
      { valor: true, rotulo: 'Está certo — lançar assim' },
    ],
  })
  return resp === true
}

// Soma (ou subtrai) quantidade no estoque da MP.
export async function ajustarEstoqueCompra(mpId, delta) {
  await somarEstoqueMP(mpId, delta)
}

// ═══════════════════════════════════════════════════════════════
// Conversão de unidade de compra → unidade base da MP.
// A quantidade gravada é SEMPRE na unidade base (g, ml ou un).
// ═══════════════════════════════════════════════════════════════
const DIMENSAO = { g: 'massa', kg: 'massa', ml: 'volume', l: 'volume', un: 'contagem' }
const FATOR = { g: 1, kg: 1000, ml: 1, l: 1000, un: 1 }
const EMBALAGENS = ['caixa', 'display', 'pacote', 'fardo', 'saco', 'bandeja', 'frasco', 'lata', 'galão', 'unidade']
const ROTULO_UN = { g: 'gramas (g)', kg: 'quilos (kg)', ml: 'mililitros (ml)', l: 'litros (L)', un: 'unidades (un)' }

function unidadesDiretas(base) {
  const dim = DIMENSAO[base] || 'contagem'
  return Object.keys(DIMENSAO).filter(u => DIMENSAO[u] === dim)
}

// Converte o que foi digitado para a unidade base da MP
function converterParaBase({ qtd, unidade, conteudo, unidadeConteudo }, base) {
  const q = parseFloat(qtd) || 0
  const fb = FATOR[base] || 1
  if (DIMENSAO[unidade]) return q * (FATOR[unidade] || 1) / fb
  const cont = parseFloat(conteudo) || 0
  return q * cont * (FATOR[unidadeConteudo] || 1) / fb
}

function ehEmbalagem(unidade) { return !DIMENSAO[unidade] }

// Traduz a unidade da NF-e (uCom) para uma opção do seletor
function unidadeDaNF(uCom, base) {
  const u = String(uCom || '').trim().toUpperCase()
  const mapa = {
    KG: 'kg', KGS: 'kg', G: 'g', GR: 'g', GRS: 'g', GRAMA: 'g',
    L: 'l', LT: 'l', LTS: 'l', LITRO: 'l', ML: 'ml',
    CX: 'caixa', CAIXA: 'caixa', PCT: 'pacote', PC: 'pacote', PACOTE: 'pacote',
    FD: 'fardo', FARDO: 'fardo', SC: 'saco', SACO: 'saco', BD: 'bandeja',
    FR: 'frasco', LATA: 'lata', LT_: 'lata', GL: 'galão', GALAO: 'galão',
  }
  const m = mapa[u]
  if (m && DIMENSAO[m] && DIMENSAO[m] !== DIMENSAO[base]) return 'unidade'  // dimensão incompatível
  if (m) return m
  if (['UN', 'UND', 'UNID', 'UNIDADE'].includes(u)) return DIMENSAO[base] === 'contagem' ? 'un' : 'unidade'
  return base
}

// Última forma de lançamento usada para a MP — vira o padrão da próxima
async function ultimaEntradaMP(mpId) {
  if (!mpId) return null
  const { data } = await supabase.from('mp_compras')
    .select('unidade_compra, conteudo_embalagem, unidade_conteudo')
    .eq('materia_prima_id', mpId).not('unidade_compra', 'is', null)
    .order('criado_em', { ascending: false }).limit(1)
  return data?.[0] || null
}

// Campos extras a gravar em mp_compras
function camposEntrada(e) {
  return {
    unidade_compra: e.unidade || null,
    qtd_compra: parseFloat(e.qtd) || null,
    conteudo_embalagem: ehEmbalagem(e.unidade) ? (parseFloat(e.conteudo) || null) : null,
    unidade_conteudo: ehEmbalagem(e.unidade) ? (e.unidadeConteudo || null) : null,
  }
}

// Descrição legível: "2 caixas × 12 L = 24.000 ml"
function descreverEntrada(c, base) {
  if (!c?.unidade_compra) return null
  const q = parseFloat(c.qtd_compra) || 0
  if (ehEmbalagem(c.unidade_compra)) {
    return `${fmt(q, q % 1 ? 2 : 0)} ${c.unidade_compra}${q !== 1 ? 's' : ''} × ${fmt(c.conteudo_embalagem, 2)} ${c.unidade_conteudo}`
  }
  return c.unidade_compra === base ? null : `${fmt(q, 3)} ${c.unidade_compra}`
}

// Campo de quantidade com seletor de unidade
function EntradaQuantidade({ base, valor, onChange, compacto }) {
  const set = (k, v) => onChange({ ...valor, [k]: v })
  const emb = ehEmbalagem(valor.unidade)
  const baseQtd = converterParaBase(valor, base)
  const diretas = unidadesDiretas(base)
  const opcoesEmb = DIMENSAO[base] === 'contagem' ? EMBALAGENS.filter(e => e !== 'unidade') : EMBALAGENS

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
        <input type="number" className="form-input" min={0} step="any" placeholder="Quantidade"
          value={valor.qtd} onChange={e => set('qtd', e.target.value)} style={{ fontSize: 13, textAlign: 'right' }} />
        <select className="form-input" value={valor.unidade} style={{ fontSize: 13 }}
          onChange={e => {
            const u = e.target.value
            onChange({ ...valor, unidade: u,
              unidadeConteudo: ehEmbalagem(u) ? (valor.unidadeConteudo || base) : valor.unidadeConteudo })
          }}>
          <optgroup label="Peso / volume direto">
            {diretas.map(u => <option key={u} value={u}>{ROTULO_UN[u]}</option>)}
          </optgroup>
          <optgroup label="Embalagem (informar conteúdo)">
            {opcoesEmb.map(u => <option key={u} value={u}>{u}</option>)}
          </optgroup>
        </select>
      </div>
      {emb && (
        <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr 1fr', gap: 6, alignItems: 'center', marginTop: 6 }}>
          <span style={{ fontSize: 12, color: 'var(--gray-500)', whiteSpace: 'nowrap' }}>Cada {valor.unidade} tem</span>
          <input type="number" className="form-input" min={0} step="any" placeholder="conteúdo"
            value={valor.conteudo} onChange={e => set('conteudo', e.target.value)}
            style={{ fontSize: 13, textAlign: 'right',
              borderColor: !(parseFloat(valor.conteudo) > 0) ? 'var(--warning)' : undefined }} />
          <select className="form-input" value={valor.unidadeConteudo || base} style={{ fontSize: 13 }}
            onChange={e => set('unidadeConteudo', e.target.value)}>
            {diretas.map(u => <option key={u} value={u}>{u}</option>)}
          </select>
        </div>
      )}
      {parseFloat(valor.qtd) > 0 && (!emb || parseFloat(valor.conteudo) > 0) && (
        <div style={{ fontSize: 11, color: 'var(--ok)', fontWeight: 700, marginTop: compacto ? 3 : 5 }}>
          = {fmt(baseQtd, baseQtd % 1 ? 2 : 0)} {base} no estoque
        </div>
      )}
      {emb && parseFloat(valor.qtd) > 0 && !(parseFloat(valor.conteudo) > 0) && (
        <div style={{ fontSize: 11, color: 'var(--warning)', fontWeight: 700, marginTop: 4 }}>
          Informe quanto tem em cada {valor.unidade}
        </div>
      )}
    </div>
  )
}

// Entrada válida para salvar?
function entradaValida(e, base) {
  if (!(parseFloat(e?.qtd) > 0)) return false
  if (ehEmbalagem(e.unidade) && !(parseFloat(e.conteudo) > 0)) return false
  return converterParaBase(e, base) > 0
}

const entradaVazia = base => ({ qtd: '', unidade: base || 'g', conteudo: '', unidadeConteudo: base || 'g' })

// Exclui uma compra revertendo estoque e recalculando o preço
async function excluirCompraMP(compra) {
  const parcela = await parcelaNoSaldo(compra)
  const { data: apagadas, error } = await supabase.from('mp_compras').delete().eq('id', compra.id).select('id')
  if (error) throw error
  // Já excluída (clique duplo, outra aba): não desconta o saldo de novo
  if (!apagadas?.length) return
  await ajustarEstoqueCompra(compra.materia_prima_id, -parcela)
  await recalcularCustoMP(compra.materia_prima_id)
  await corrigirContagemPosterior(compra, 0)
}

function gerarPDFSituacao(lista, filtrada, totalValor) {
  const doc = new jsPDF()
  const agora = new Date().toLocaleString('pt-BR', { timeZone:'America/Sao_Paulo' })

  // Header
  doc.setFillColor(46,24,60)
  doc.rect(0,0,210,18,'F')
  doc.setTextColor(214, 163, 59); doc.setFontSize(13); doc.setFont(undefined,'bold')
  doc.text('LARC — Situação de Insumos / Matérias-Primas', 14, 11)
  doc.setFontSize(8); doc.setFont(undefined,'normal'); doc.setTextColor(255,255,255)
  doc.text(`Gerado: ${agora}`, 130, 16)

  doc.setTextColor(46,24,60); doc.setFontSize(10); doc.setFont(undefined,'bold')
  doc.text(`Total em estoque: ${fmtR(totalValor)} · ${filtrada.length} insumos`, 14, 26)

  const body = filtrada.map(m => {
    const est = parseFloat(m.estoque_atual)||0
    const custo = parseFloat(m.custo_unitario)||0
    const valor = est*custo
    const min = parseFloat(m.estoque_minimo)||0
    const status = min===0?'—':est<=0?'🚨 Zerado':est<=min?'⚠️ Baixo':'✅ OK'
    return [
      m.nome,
      m.categoria,
      `${fmt(est,1)} ${m.unidade}`,
      custo>0?`${fmtR(custo)}/${m.unidade}`:'—',
      valor>0?fmtR(valor):'—',
      status,
    ]
  })

  autoTable(doc, {
    startY: 32,
    head: [['Insumo','Categoria','Estoque atual','Preço médio','Valor em estoque','Status']],
    body,
    styles: { fontSize:8, cellPadding:3 },
    headStyles: { fillColor:[141, 48, 80], textColor:255, fontStyle:'bold' },
    alternateRowStyles: { fillColor:[249,245,242] },
    columnStyles: {
      0: { cellWidth:'auto' },
      1: { cellWidth:28 },
      2: { cellWidth:28, halign:'right' },
      3: { cellWidth:32, halign:'right' },
      4: { cellWidth:32, halign:'right' },
      5: { cellWidth:22, halign:'center' },
    },
    margin: { left:14, right:14 },
  })

  const pageCount = doc.getNumberOfPages()
  for (let i=1;i<=pageCount;i++) {
    doc.setPage(i)
    doc.setFont(undefined,'normal'); doc.setFontSize(7); doc.setTextColor(150,150,150)
    doc.text('LARC — Insumos', 14, 289)
    doc.text(`Pág ${i}/${pageCount}`, 185, 289)
  }
  doc.save(`Insumos_Situacao_${new Date().toISOString().slice(0,10)}.pdf`)
}

// ── Parsers XML (NF-e e NFS-e) ────────────────────────────────────────────────
function parseNFSe(xmlText) {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xmlText, 'text/xml')
  const get = (tag) => doc.querySelector(tag)?.textContent?.trim() || ''
  const getAlt = (...tags) => { for (const t of tags) { const v = get(t); if (v) return v } return '' }
  const fornecedor = getAlt('PrestadorServico RazaoSocial','Prestador RazaoSocial','RazaoSocial')
  const valor = parseFloat(getAlt('Servico Valores ValorLiquidoNfse','ValorServicos') || '0')
  const numero = getAlt('InfNfse Numero','Numero','nNFSe')
  const dataEmissao = (getAlt('InfNfse DataEmissao','DataEmissao') || '').slice(0,10)
  const descricao = getAlt('Servico Discriminacao','Discriminacao')
  return {
    numero, data_emissao: dataEmissao, valor_total: valor,
    tipo_nota: 'NFSe', fornecedor,
    itens: [{ descricao: descricao || `NFS-e ${numero}`, quantidade: 1, unidade: 'SV', valor_unitario: valor, valor_total: valor }],
  }
}

function parseNFe(xmlText) {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xmlText, 'text/xml')
  const get = (tag) => doc.querySelector(tag)?.textContent?.trim() || ''
  const getAll = (tag) => [...doc.querySelectorAll(tag)]
  // Valor opcional: null quando a tag não existe (o rateio distingue "não informado" de zero)
  const opt = (el, tag) => { const t = el.querySelector(tag)?.textContent; return t ? parseFloat(t) : null }
  const fornecedor = get('emit xNome') || get('emit xFant')
  const itens = getAll('det').map(det => ({
    descricao: det.querySelector('xProd')?.textContent?.trim() || '',
    ncm: det.querySelector('NCM')?.textContent?.trim() || '',
    quantidade: parseFloat(det.querySelector('qCom')?.textContent || '0'),
    unidade: det.querySelector('uCom')?.textContent?.trim() || 'UN',
    valor_unitario: parseFloat(det.querySelector('vUnCom')?.textContent || '0'),
    valor_total: parseFloat(det.querySelector('vProd')?.textContent || '0'),
    // Rateios que o emitente já fez por item (prod/vFrete etc.) e impostos que viram custo
    frete: opt(det, 'prod vFrete'), seguro: opt(det, 'prod vSeg'), desconto: opt(det, 'prod vDesc'),
    outras_despesas: opt(det, 'prod vOutro'), ipi: opt(det, 'imposto IPI vIPI'), icms_st: opt(det, 'imposto ICMS vICMSST'),
  }))
  const tot = tag => parseFloat(get(`ICMSTot ${tag}`) || '0')
  return {
    numero: get('nNF'),
    data_emissao: (get('dhEmi') || get('dEmi')).slice(0,10),
    cnpj: get('emit CNPJ') || get('emit CPF'),
    tipo_nota: 'NFe', fornecedor, itens,
    totais: {
      valor_produtos: tot('vProd'), frete: tot('vFrete'), seguro: tot('vSeg'), desconto: tot('vDesc'),
      outras_despesas: tot('vOutro'), ipi: tot('vIPI'), icms_st: tot('vST'), valor_total_nota: tot('vNF'),
    },
  }
}

// ═══════════════════════════════════════════════════════════════
// Custo de cada item da nota com frete, seguro, outras despesas,
// IPI e ICMS-ST somados e desconto subtraído.
// Componente informado item a item (e que fecha com o total da nota)
// usa o valor do item; senão é rateado pelo VALOR do produto — mesmo
// critério da NF-e. Por quantidade não serve: as unidades não se
// comparam (25 kg de leite × 300 g de cravo).
// ═══════════════════════════════════════════════════════════════
const COMPONENTES_NF = [
  ['frete', 1], ['seguro', 1], ['outras_despesas', 1], ['ipi', 1], ['icms_st', 1], ['desconto', -1],
]
function custosRateados(itens, totais) {
  const base = itens.map(i => parseFloat(i.valor_total) || 0)
  const somaBase = base.reduce((s, v) => s + v, 0)
  const custos = [...base]
  for (const [c, sinal] of COMPONENTES_NF) {
    const total = parseFloat(totais?.[c]) || 0
    const porItem = itens.map(i => i[c])
    const informado = porItem.every(v => v !== null && v !== undefined && v !== '')
    const somaItens = informado ? porItem.reduce((s, v) => s + (parseFloat(v) || 0), 0) : null
    if (informado && Math.abs(somaItens - total) < 0.05) {
      porItem.forEach((v, k) => { custos[k] += sinal * (parseFloat(v) || 0) })
    } else if (total && somaBase > 0) {
      base.forEach((b, k) => { custos[k] += sinal * total * b / somaBase })
    }
  }
  return custos.map(c => Math.round(c * 100) / 100)
}

// Conferência aritmética da nota — o que não fecha precisa ser corrigido antes de lançar
function conferirNota(nf) {
  const t = nf.totais || {}, prob = []
  const n = v => parseFloat(v) || 0
  const somaItens = nf.itens.reduce((s, i) => s + n(i.valor_total), 0)
  if (Math.abs(somaItens - n(t.valor_produtos)) > 0.05)
    prob.push(`Soma dos itens (${fmtR(somaItens)}) ≠ valor total dos produtos (${fmtR(t.valor_produtos)})`)
  const calc = n(t.valor_produtos) + n(t.frete) + n(t.seguro) + n(t.outras_despesas) + n(t.ipi) + n(t.icms_st) - n(t.desconto)
  if (Math.abs(calc - n(t.valor_total_nota)) > 0.05)
    prob.push(`Produtos + frete + seguro + despesas + IPI + ST − desconto (${fmtR(calc)}) ≠ total da nota (${fmtR(t.valor_total_nota)})`)
  nf.itens.forEach((i, k) => {
    const esp = n(i.quantidade) * n(i.valor_unitario)
    if (Math.abs(esp - n(i.valor_total)) > Math.max(0.05, n(i.valor_total) * 0.01))
      prob.push(`Item ${k + 1} (${i.descricao}): quantidade × valor unitário (${fmtR(esp)}) ≠ total (${fmtR(i.valor_total)})`)
  })
  return prob
}

// ── Memória de vínculos: descrição do fornecedor → matéria-prima ──
// Na primeira nota de um fornecedor alguém escolhe a MP de cada item;
// nas seguintes o vínculo (e a conversão de unidade) já vem pronto.
const chaveFornecedor = nf => (nf.cnpj || '').replace(/\D/g, '') ||
  (nf.fornecedor || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().trim()
const chaveDescricao = d => (d || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()

async function carregarVinculosNF(nf) {
  const chave = chaveFornecedor(nf)
  if (!chave) return {}
  const { data, error } = await supabase.from('nf_vinculos').select('*').eq('fornecedor_chave', chave)
  if (error) return {}   // tabela ainda não criada
  const m = {}
  for (const v of (data || [])) m[v.descricao] = v
  return m
}

async function salvarVinculosNF(nf, linhas) {
  const chave = chaveFornecedor(nf)
  if (!chave || !linhas.length) return
  await supabase.from('nf_vinculos').upsert(linhas.map(l => ({
    fornecedor_chave: chave, fornecedor_nome: nf.fornecedor || null,
    descricao: chaveDescricao(l.descricao), materia_prima_id: l.mp_id,
    unidade_compra: l.entrada?.unidade || null,
    conteudo_embalagem: ehEmbalagem(l.entrada?.unidade) ? (parseFloat(l.entrada.conteudo) || null) : null,
    unidade_conteudo: ehEmbalagem(l.entrada?.unidade) ? (l.entrada.unidadeConteudo || null) : null,
    atualizado_em: new Date().toISOString(),
  })), { onConflict: 'fornecedor_chave,descricao' })
}

// ── Modal nota fiscal: XML ou foto ────────────────────────────────────────────
function ModalImportarXML(props) { return <ModalNotaFiscal modo="xml" {...props} /> }

function ModalNotaFiscal({ modo = 'xml', onClose, onSaved }) {
  const foto = modo === 'foto'
  const [nf, setNf] = useState(null)
  const [mps, setMps] = useState([])
  const [vinculos, setVinculos] = useState({}) // idx → { mp_id, entrada, uNF, qNF, memoria }
  const [saving, setSaving] = useState(false)
  const umaVez = useUmaVez()
  const [lendo, setLendo] = useState(false)
  const [erro, setErro] = useState('')
  const fileRef = useRef()

  useEffect(() => {
    supabase.from('materias_primas').select('id,nome,unidade,categoria').eq('ativo',true).order('categoria').order('nome')
      .then(({ data }) => setMps(data||[]))
  }, [])

  // Entrada inicial de um item vinculado: unidade da nota (ou a lembrada) e conteúdo da embalagem
  async function entradaPara(mpId, item, memoria) {
    const base = mps.find(m => m.id === mpId)?.unidade || 'g'
    const unidade = memoria?.unidade_compra || unidadeDaNF(item.unidade, base)
    const entrada = { qtd: String(item.quantidade ?? ''), unidade, conteudo: '', unidadeConteudo: base }
    if (ehEmbalagem(unidade)) {
      const u = memoria?.conteudo_embalagem ? memoria : await ultimaEntradaMP(mpId)
      if (u?.conteudo_embalagem) {
        entrada.conteudo = String(u.conteudo_embalagem)
        entrada.unidadeConteudo = u.unidade_conteudo || base
      }
    }
    return entrada
  }

  async function carregarNota(parsed) {
    setNf(parsed); setErro('')
    const memoria = await carregarVinculosNF(parsed)
    const v = {}
    for (const [i, item] of parsed.itens.entries()) {
      const mem = memoria[chaveDescricao(item.descricao)]
      const ativa = mem && mps.some(m => m.id === mem.materia_prima_id) ? mem : null
      v[i] = { mp_id: ativa?.materia_prima_id || '', entrada: ativa ? await entradaPara(ativa.materia_prima_id, item, ativa) : null,
        uNF: item.unidade, qNF: item.quantidade, memoria: !!ativa }
    }
    setVinculos(v)
  }

  function handleXML(file) {
    if (!file) return
    const reader = new FileReader()
    reader.onload = e => {
      const text = e.target.result
      try {
        const isNFSe = text.includes('NFSe') || text.includes('CompNfse') || text.includes('nfse')
        const parsed = isNFSe ? parseNFSe(text) : parseNFe(text)
        if (!parsed.itens?.length) { setErro('XML não reconhecido ou sem itens.'); return }
        if (!parsed.totais) {
          const v = parsed.valor_total || 0
          parsed.totais = { valor_produtos: v, frete: 0, seguro: 0, desconto: 0, outras_despesas: 0, ipi: 0, icms_st: 0, valor_total_nota: v }
        }
        carregarNota(parsed)
      } catch { setErro('Erro ao processar XML. Verifique o arquivo.') }
    }
    reader.readAsText(file)
  }

  async function handleFoto(file) {
    if (!file) return
    setLendo(true); setErro('')
    try {
      const corpo = await arquivoParaEnvio(file)
      const r = await fetch('/api/ler-nf', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.erro || `Falha na leitura (${r.status})`)
      const n = j.nf
      if (!n.itens?.length) throw new Error(n.problemas || 'Nenhum item encontrado na nota.')
      await carregarNota({
        numero: n.numero_nf, data_emissao: n.data_emissao, fornecedor: n.fornecedor, cnpj: n.cnpj_fornecedor,
        tipo_nota: 'NF (foto)', itens: n.itens, totais: n.totais, legivel: n.legivel, problemas: n.problemas,
      })
    } catch (e) { setErro(e.message || String(e)) }
    setLendo(false)
  }

  async function vincularMP(idx, mpId) {
    const entrada = mpId ? await entradaPara(mpId, nf.itens[idx], null) : null
    setVinculos(p => ({ ...p, [idx]: { ...p[idx], mp_id: mpId, entrada, memoria: false } }))
  }

  // Edição manual dos números lidos da foto
  const setItem = (idx, k, v) => setNf(p => ({ ...p, itens: p.itens.map((it, i) => i === idx ? { ...it, [k]: v } : it) }))
  const setTotal = (k, v) => setNf(p => ({ ...p, totais: { ...p.totais, [k]: v } }))
  const setCab = (k, v) => setNf(p => ({ ...p, [k]: v }))

  const baseDe = mpId => mps.find(m => m.id === mpId)?.unidade || 'g'
  const vinculoValido = v => v?.mp_id && v.entrada && entradaValida(v.entrada, baseDe(v.mp_id))

  const problemas = nf ? conferirNota(nf) : []
  const custos = nf ? custosRateados(nf.itens, nf.totais) : []
  const faltaCabecalho = nf && (!nf.numero || !/^\d{4}-\d{2}-\d{2}$/.test(nf.data_emissao || ''))

  async function salvar() {
    const validos = Object.entries(vinculos).filter(([, v]) => vinculoValido(v))
    if (!await confirmarSemDuplicata(validos.map(([, v]) => ({
      mp_id: v.mp_id, numero_nf: nf.numero, quantidade: converterParaBase(v.entrada, baseDe(v.mp_id)),
    })))) return
    if (!await confirmarValoresNormais(validos.map(([idx, v]) => ({
      mp_id: v.mp_id, nome: mps.find(m => m.id === v.mp_id)?.nome, unidade: baseDe(v.mp_id),
      quantidade: converterParaBase(v.entrada, baseDe(v.mp_id)), custo_total: custos[parseInt(idx)],
    })))) return
    const dataCompra = nf.data_emissao || new Date().toISOString().slice(0,10)
    if (await mesFechado(dataCompra)) { setErro(avisoMesFechado(dataCompra)); return }
    const foraDoSaldo = await perguntarSeJaContada(
      validos.map(([, v]) => ({ mp_id: v.mp_id, nome: mps.find(m => m.id === v.mp_id)?.nome })), dataCompra)
    if (!foraDoSaldo) return
    setSaving(true)
    try {
      for (const [idx, v] of validos) {
        const item = nf.itens[parseInt(idx)]
        const qtd = converterParaBase(v.entrada, baseDe(v.mp_id))
        await supabase.from('mp_compras').insert({
          materia_prima_id: v.mp_id,
          quantidade: qtd,
          custo_total: custos[parseInt(idx)],
          data_compra: dataCompra,
          fornecedor: nf.fornecedor || null,
          numero_nf: nf.numero || null,
          observacao: `${item.descricao} — ${foto ? 'lido da foto da NF' : 'importado via XML'}`,
          ...camposEntrada(v.entrada),
          ...(foraDoSaldo.has(v.mp_id) ? { entrou_no_saldo: false } : {}),
        })
        // Mesma regra de todos os outros lançamentos
        if (!foraDoSaldo.has(v.mp_id)) await ajustarEstoqueCompra(v.mp_id, qtd)
        await recalcularCustoMP(v.mp_id)
      }
      await salvarVinculosNF(nf, validos.map(([idx, v]) => ({ ...v, descricao: nf.itens[parseInt(idx)].descricao })))
      onSaved()
    } catch(e) { setErro('Erro ao salvar: ' + e.message) }
    setSaving(false)
  }

  const itensVinculados = Object.values(vinculos).filter(vinculoValido).length
  const itensIncompletos = Object.values(vinculos).filter(v => v.mp_id && !vinculoValido(v)).length
  const bloqueado = problemas.length > 0 || faltaCabecalho
  const numInput = (valor, onChange, w = 90) => (
    <input type="number" step="any" className="form-input" value={valor ?? ''} onChange={e => onChange(e.target.value)}
      style={{ width: w, fontSize: 12, padding: '3px 6px', textAlign: 'right' }} />
  )

  return (
    <div className="modal-overlay" onClick={e => e.target===e.currentTarget && onClose()}>
      <div className="modal" style={{maxWidth:720, maxHeight:'92vh', overflowY:'auto'}}>
        <div className="modal-header">
          <div className="modal-title">{foto ? '📷 Lançar compra pela foto da NF' : '📥 Importar XML de Compra'}</div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          {/* Upload */}
          {!nf && !lendo && (
            <div
              onClick={() => fileRef.current?.click()}
              style={{ border:'2px dashed var(--gray-200)', borderRadius:10, padding:40, textAlign:'center', cursor:'pointer', background:'var(--gray-50)' }}
              onDragOver={e=>{e.preventDefault()}}
              onDrop={e=>{e.preventDefault(); (foto ? handleFoto : handleXML)(e.dataTransfer.files[0])}}
            >
              <div style={{fontSize:32,marginBottom:8}}>{foto ? '📷' : '📄'}</div>
              <div style={{fontWeight:700,color:'var(--purple)'}}>
                {foto ? 'Tire uma foto da nota ou escolha a imagem' : 'Clique ou arraste o XML da NF-e / NFS-e'}
              </div>
              <div style={{fontSize:12,color:'var(--gray-400)',marginTop:4}}>
                {foto ? 'Nota inteira, bem iluminada e legível — JPG, PNG ou PDF' : 'Arquivos .xml de nota fiscal eletrônica'}
              </div>
              <input ref={fileRef} type="file" accept={foto ? 'image/*,application/pdf' : '.xml'} style={{display:'none'}}
                onChange={e=>(foto ? handleFoto : handleXML)(e.target.files[0])} />
            </div>
          )}

          {lendo && (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--purple)' }}>
              <RefreshCw size={22} className="spin" />
              <div style={{ fontWeight: 700, marginTop: 10 }}>Lendo a nota…</div>
              <div style={{ fontSize: 12, color: 'var(--gray-400)', marginTop: 4 }}>Pode levar até 1 minuto</div>
            </div>
          )}

          {erro && <div className="alert-banner danger" style={{marginTop:8}}>{erro}</div>}

          {/* Preview e vínculo */}
          {nf && (
            <>
              {/* Cabeçalho da NF */}
              <div style={{padding:'10px 14px',background:'var(--purple-pale)',borderRadius:8,marginBottom:12,fontSize:13}}>
                {foto ? (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 110px 140px', gap: 8 }}>
                    <div><div style={{ fontSize: 10, color: 'var(--gray-500)' }}>Fornecedor</div>
                      <input className="form-input" value={nf.fornecedor || ''} onChange={e => setCab('fornecedor', e.target.value)} style={{ fontSize: 12, padding: '4px 6px' }} /></div>
                    <div><div style={{ fontSize: 10, color: 'var(--gray-500)' }}>Nº NF</div>
                      <input className="form-input" value={nf.numero || ''} onChange={e => setCab('numero', e.target.value)} style={{ fontSize: 12, padding: '4px 6px' }} /></div>
                    <div><div style={{ fontSize: 10, color: 'var(--gray-500)' }}>Data de emissão</div>
                      <input type="date" className="form-input" value={nf.data_emissao || ''} onChange={e => setCab('data_emissao', e.target.value)} style={{ fontSize: 12, padding: '4px 6px' }} /></div>
                  </div>
                ) : (
                  <>
                    <div style={{fontWeight:800,color:'var(--purple)'}}>{nf.tipo_nota} nº {nf.numero} — {nf.fornecedor}</div>
                    <div style={{color:'var(--gray-500)',marginTop:2}}>
                      Data: {nf.data_emissao ? new Date(nf.data_emissao+'T12:00:00').toLocaleDateString('pt-BR') : '—'} ·
                      Total: <strong>{fmtR(nf.totais.valor_total_nota)}</strong> · {nf.itens.length} iten(s)
                    </div>
                  </>
                )}
              </div>

              {foto && nf.problemas && (
                <div className="alert-banner warning" style={{ marginBottom: 12 }}>
                  ⚠️ {nf.legivel ? 'Atenção na leitura' : 'Leitura incompleta'}: {nf.problemas}
                </div>
              )}

              {/* Totais da nota (editáveis na foto) */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, marginBottom: 12, fontSize: 11 }}>
                {[['valor_produtos', 'Produtos'], ['frete', 'Frete'], ['desconto', 'Desconto'], ['valor_total_nota', 'Total da nota'],
                  ['seguro', 'Seguro'], ['outras_despesas', 'Outras despesas'], ['ipi', 'IPI'], ['icms_st', 'ICMS-ST']].map(([k, l]) => (
                  <div key={k}>
                    <div style={{ color: 'var(--gray-500)' }}>{l}</div>
                    {foto ? numInput(nf.totais[k], v => setTotal(k, v), '100%')
                      : <div style={{ fontWeight: 700, fontSize: 12 }}>{fmtR(nf.totais[k])}</div>}
                  </div>
                ))}
              </div>

              {/* Conferência */}
              {problemas.length > 0 ? (
                <div className="alert-banner danger" style={{ marginBottom: 12, fontSize: 12 }}>
                  <b>A nota não fecha — corrija antes de lançar:</b>
                  {problemas.map(p => <div key={p}>• {p}</div>)}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: 'var(--ok)', fontWeight: 700, marginBottom: 12 }}>
                  ✓ Totais conferidos{(parseFloat(nf.totais.frete) || parseFloat(nf.totais.desconto) || parseFloat(nf.totais.outras_despesas) || parseFloat(nf.totais.ipi) || parseFloat(nf.totais.icms_st) || parseFloat(nf.totais.seguro))
                    ? ' — frete, despesas, impostos e desconto rateados pelo valor de cada item' : ''}
                </div>
              )}

              <div style={{fontWeight:700,fontSize:13,marginBottom:8}}>
                Vincule cada item da NF à matéria-prima correspondente:
              </div>

              {nf.itens.map((item, idx) => (
                <div key={idx} style={{
                  border:`1px solid ${vinculos[idx]?.mp_id && !vinculoValido(vinculos[idx]) ? 'var(--warning)' : 'var(--gray-200)'}`,
                  borderRadius:8, padding:'12px 14px', marginBottom:10,
                  background: vinculoValido(vinculos[idx]) ? '#f0faf0' : vinculos[idx]?.mp_id ? '#fffbf0' : '#fff',
                }}>
                  <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:8,gap:8}}>
                    <div style={{ flex: 1 }}>
                      <div style={{fontWeight:700,fontSize:13}}>{item.descricao}</div>
                      {foto ? (
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', fontSize: 11, color: 'var(--gray-500)', marginTop: 4 }}>
                          {numInput(item.quantidade, v => setItem(idx, 'quantidade', v), 70)} {item.unidade} ×
                          {numInput(item.valor_unitario, v => setItem(idx, 'valor_unitario', v), 80)} =
                          {numInput(item.valor_total, v => setItem(idx, 'valor_total', v), 90)}
                        </div>
                      ) : (
                        <div style={{fontSize:11,color:'var(--gray-400)'}}>
                          {fmt(item.quantidade,3)} {item.unidade} · {fmtR(item.valor_unitario)}/un · Total: {fmtR(item.valor_total)}
                        </div>
                      )}
                      {Math.abs(custos[idx] - (parseFloat(item.valor_total) || 0)) >= 0.01 && (
                        <div style={{ fontSize: 11, color: 'var(--purple)', fontWeight: 700, marginTop: 2 }}>
                          Custo lançado com rateio: {fmtR(custos[idx])}
                        </div>
                      )}
                    </div>
                    {vinculoValido(vinculos[idx]) && <span style={{color:'var(--ok)',fontSize:18}}>✓</span>}
                  </div>
                  <div>
                    <select className="form-input" value={vinculos[idx]?.mp_id||''} style={{fontSize:13,marginBottom:8}}
                      onChange={e => vincularMP(idx, e.target.value)}>
                      <option value="">— Ignorar este item —</option>
                      {CATEGORIAS.map(cat => {
                        const grupo = mps.filter(m=>m.categoria===cat)
                        if (!grupo.length) return null
                        return <optgroup key={cat} label={cat}>{grupo.map(m=><option key={m.id} value={m.id}>{m.nome} ({m.unidade})</option>)}</optgroup>
                      })}
                    </select>
                    {vinculos[idx]?.memoria && (
                      <div style={{ fontSize: 10, color: 'var(--gray-400)', marginTop: -4, marginBottom: 6 }}>
                        ↺ vínculo lembrado da última nota deste fornecedor
                      </div>
                    )}
                    {vinculos[idx]?.mp_id && vinculos[idx]?.entrada && (
                      <>
                        <div style={{fontSize:11,color:'var(--gray-500)',marginBottom:4}}>
                          Na nota: <strong>{fmt(item.quantidade,3)} {item.unidade}</strong> — confirme como converter:
                        </div>
                        <EntradaQuantidade base={baseDe(vinculos[idx].mp_id)} valor={vinculos[idx].entrada} compacto
                          onChange={en => setVinculos(p=>({...p,[idx]:{...p[idx], entrada: en}}))} />
                      </>
                    )}
                  </div>
                </div>
              ))}

              {itensVinculados === 0 && itensIncompletos === 0 && (
                <div style={{fontSize:12,color:'var(--warning)',fontStyle:'italic'}}>
                  ⚠️ Nenhum item vinculado ainda — vincule pelo menos um para salvar.
                </div>
              )}
              {itensIncompletos > 0 && (
                <div style={{fontSize:12,color:'var(--warning)',fontWeight:700}}>
                  ⚠️ {itensIncompletos} item(ns) vinculado(s) sem conteúdo da embalagem — não serão salvos até completar.
                </div>
              )}
              {faltaCabecalho && (
                <div style={{fontSize:12,color:'var(--danger)',fontWeight:700}}>⚠️ Informe o número e a data da nota.</div>
              )}
            </>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          {nf && !saving && (
            <button className="btn btn-ghost" onClick={()=>{setNf(null);setVinculos({});setErro('')}}>
              ↩ Trocar arquivo
            </button>
          )}
          {nf && (
            <button className="btn btn-primary" onClick={umaVez(salvar)} disabled={saving||itensVinculados===0||bloqueado}
              title={bloqueado ? 'Corrija a nota antes de lançar' : ''}>
              {saving ? <><RefreshCw size={14} className="spin"/> Salvando...</> : <><Save size={14}/> Confirmar e lançar {itensVinculados} item(s)</>}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Modal cadastro/edição de MP ───────────────────────────────────────────────
function ModalMP({ mp, onClose, onSaved }) {
  const isNew = !mp?.id
  const [form, setForm] = useState({
    nome: mp?.nome || '',
    categoria: mp?.categoria || 'Outros',
    unidade: mp?.unidade || 'g',
    estoque_minimo: mp?.estoque_minimo || '',
    fornecedor: mp?.fornecedor || '',
    observacao: mp?.observacao || '',
  })
  const [saving, setSaving] = useState(false)
  const set = (k,v) => setForm(p => ({...p,[k]:v}))

  async function salvar() {
    if (!form.nome.trim()) return
    setSaving(true)
    const payload = {
      nome: form.nome.trim(),
      categoria: form.categoria,
      unidade: form.unidade,
      estoque_minimo: parseFloat(form.estoque_minimo) || 0,
      fornecedor: form.fornecedor || null,
      observacao: form.observacao || null,
      atualizado_em: new Date().toISOString(),
    }
    if (isNew) {
      await supabase.from('materias_primas').insert(payload)
    } else {
      await supabase.from('materias_primas').update(payload).eq('id', mp.id)
    }
    setSaving(false)
    onSaved()
  }

  return (
    <div className="modal-overlay" onClick={e => e.target===e.currentTarget && onClose()}>
      <div className="modal" style={{maxWidth:480}}>
        <div className="modal-header">
          <div className="modal-title">{isNew ? '+ Nova Matéria-Prima' : `Editar — ${mp.nome}`}</div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          <div className="form-group">
            <label className="form-label">Nome *</label>
            <input className="form-input" value={form.nome} onChange={e=>set('nome',e.target.value)} autoFocus />
          </div>
          <div className="form-grid-2">
            <div className="form-group">
              <label className="form-label">Categoria</label>
              <select className="form-input" value={form.categoria} onChange={e=>set('categoria',e.target.value)}>
                {CATEGORIAS.map(c => <option key={c}>{c}</option>)}
              </select>
            </div>
            <div className="form-group">
              <label className="form-label">Unidade</label>
              <select className="form-input" value={form.unidade} onChange={e=>set('unidade',e.target.value)}>
                {UNIDADES.map(u => <option key={u}>{u}</option>)}
              </select>
            </div>
          </div>
          <div className="form-grid-2">
            <div className="form-group">
              <label className="form-label">Estoque mínimo ({form.unidade})</label>
              <input type="number" className="form-input" value={form.estoque_minimo} onChange={e=>set('estoque_minimo',e.target.value)} min={0} />
            </div>
            <div className="form-group">
              <label className="form-label">Fornecedor principal</label>
              <input className="form-input" value={form.fornecedor} onChange={e=>set('fornecedor',e.target.value)} />
            </div>
          </div>
          <div className="form-group">
            <label className="form-label">Observação</label>
            <input className="form-input" value={form.observacao} onChange={e=>set('observacao',e.target.value)} />
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn btn-primary" onClick={salvar} disabled={saving||!form.nome.trim()}>
            {saving ? <RefreshCw size={14} className="spin"/> : <Save size={14}/>} {isNew ? 'Criar' : 'Salvar'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Modal compra ──────────────────────────────────────────────────────────────
export function ModalCompra({ mp, onClose, onSaved }) {
  const [form, setForm] = useState({ custo_total:'', data_compra: new Date().toISOString().slice(0,10), fornecedor: mp?.fornecedor||'', numero_nf:'', observacao:'' })
  const [entrada, setEntrada] = useState(entradaVazia(mp.unidade))
  const [saving, setSaving] = useState(false)
  const umaVez = useUmaVez()
  const set = (k,v) => setForm(p=>({...p,[k]:v}))

  // Usa a última forma de lançamento dessa MP como padrão
  useEffect(() => {
    ultimaEntradaMP(mp.id).then(u => {
      if (u) setEntrada(e => ({ ...e, unidade: u.unidade_compra,
        conteudo: u.conteudo_embalagem ? String(u.conteudo_embalagem) : '',
        unidadeConteudo: u.unidade_conteudo || mp.unidade }))
    })
  }, [mp.id])

  const qtdBase = converterParaBase(entrada, mp.unidade)
  const custoTotal = parseFloat(form.custo_total) || 0
  const custoUnit = qtdBase > 0 && custoTotal > 0 ? custoTotal / qtdBase : 0
  const valido = entradaValida(entrada, mp.unidade) && custoTotal > 0

  async function salvar() {
    if (!valido) return
    if (await mesFechado(form.data_compra)) { alert(avisoMesFechado(form.data_compra)); return }
    if (!await confirmarSemDuplicata([{ mp_id: mp.id, numero_nf: form.numero_nf, quantidade: qtdBase }])) return
    if (!await confirmarValoresNormais([{ mp_id: mp.id, nome: mp.nome, unidade: mp.unidade, quantidade: qtdBase, custo_total: custoTotal }])) return
    const foraDoSaldo = await perguntarSeJaContada([{ mp_id: mp.id, nome: mp.nome }], form.data_compra)
    if (!foraDoSaldo) return
    setSaving(true)
    const qtd = qtdBase
    const custo = custoTotal

    // Insere compra — quantidade sempre na unidade base
    await supabase.from('mp_compras').insert({
      materia_prima_id: mp.id,
      quantidade: qtd,
      custo_total: custo,
      data_compra: form.data_compra,
      fornecedor: form.fornecedor || null,
      numero_nf: form.numero_nf || null,
      observacao: form.observacao || null,
      ...camposEntrada(entrada),
      ...(foraDoSaldo.has(mp.id) ? { entrou_no_saldo: false } : {}),
    })

    if (!foraDoSaldo.has(mp.id)) await ajustarEstoqueCompra(mp.id, qtd)
    await recalcularCustoMP(mp.id)
    setSaving(false)
    onSaved()
  }

  return (
    <div className="modal-overlay" onClick={e => e.target===e.currentTarget && onClose()}>
      <div className="modal" style={{maxWidth:460}}>
        <div className="modal-header">
          <div className="modal-title">💰 Registrar Compra — {mp.nome}</div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          <div className="form-group">
            <label className="form-label">Quantidade comprada *</label>
            <EntradaQuantidade base={mp.unidade} valor={entrada} onChange={setEntrada} />
          </div>
          <div className="form-group">
            <label className="form-label">Custo total da compra (R$) *</label>
            <input type="number" className="form-input" value={form.custo_total} onChange={e=>set('custo_total',e.target.value)} min={0} step={0.01} />
          </div>
          {custoUnit > 0 && (
            <div style={{padding:'8px 12px', background:'var(--purple-pale)', borderRadius:6, fontSize:13, marginBottom:12, color:'var(--purple)', fontWeight:700}}>
              Custo unitário: {fmtR(custoUnit)} / {mp.unidade}
              {ehEmbalagem(entrada.unidade) && parseFloat(entrada.qtd) > 0 && (
                <span style={{fontWeight:400, marginLeft:8}}>· {fmtR(custoTotal/parseFloat(entrada.qtd))} por {entrada.unidade}</span>
              )}
            </div>
          )}
          <div className="form-grid-2">
            <div className="form-group">
              <label className="form-label">Data da compra</label>
              <input type="date" className="form-input" value={form.data_compra} onChange={e=>set('data_compra',e.target.value)} />
            </div>
            <div className="form-group">
              <label className="form-label">NF / Pedido</label>
              <input className="form-input" value={form.numero_nf} onChange={e=>set('numero_nf',e.target.value)} />
            </div>
          </div>
          <div className="form-group">
            <label className="form-label">Fornecedor</label>
            <input className="form-input" value={form.fornecedor} onChange={e=>set('fornecedor',e.target.value)} />
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn btn-primary" onClick={umaVez(salvar)} disabled={saving||!valido}>
            {saving ? <RefreshCw size={14} className="spin"/> : <Save size={14}/>} Registrar
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Modal inventário ──────────────────────────────────────────────────────────
function ModalInventario({ mp, onClose, onSaved }) {
  const [qtd, setQtd] = useState('')
  const [obs, setObs] = useState('')
  const [saving, setSaving] = useState(false)

  async function salvar() {
    if (!qtd) return
    setSaving(true)
    const quantidade = parseFloat(qtd)
    await supabase.from('mp_inventarios').insert({
      materia_prima_id: mp.id,
      quantidade,
      responsavel: 'Usuário',
      observacao: obs || null,
    })
    await supabase.from('materias_primas').update({
      estoque_atual: quantidade,
      atualizado_em: new Date().toISOString(),
    }).eq('id', mp.id)
    setSaving(false)
    onSaved()
  }

  return (
    <div className="modal-overlay" onClick={e => e.target===e.currentTarget && onClose()}>
      <div className="modal" style={{maxWidth:400}}>
        <div className="modal-header">
          <div className="modal-title">📋 Inventário — {mp.nome}</div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          <div style={{fontSize:13,color:'var(--gray-500)',marginBottom:12}}>
            Estoque atual no sistema: <strong>{fmt(mp.estoque_atual,3)} {mp.unidade}</strong>
          </div>
          <div className="form-group">
            <label className="form-label">Quantidade contada ({mp.unidade}) *</label>
            <input type="number" className="form-input" value={qtd} onChange={e=>setQtd(e.target.value)} min={0} step={0.001} autoFocus />
          </div>
          <div className="form-group">
            <label className="form-label">Observação</label>
            <input className="form-input" value={obs} onChange={e=>setObs(e.target.value)} placeholder="Ex: contagem semanal" />
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn btn-primary" onClick={salvar} disabled={saving||!qtd}>
            {saving ? <RefreshCw size={14} className="spin"/> : <Save size={14}/>} Salvar contagem
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Dashboard de situação ─────────────────────────────────────────────────────
// Mercadoria para revenda (Wafer): aparece só na opção Revenda das telas de estoque; a matéria-prima, sem ela
const CAT_REVENDA = 'Mercadoria para revenda'
const ehRevendaMP = x => (x?.materias_primas?.categoria ?? x?.categoria) === CAT_REVENDA
const daVisao = revenda => x => ehRevendaMP(x) === !!revenda

export function DashMP({ revenda = false } = {}) {
  const [lista, setLista] = useState([])
  const [loading, setLoading] = useState(true)
  const [modal, setModal] = useState(null) // {tipo:'compra'|'inventario'|'editar'|'xml', mp}
  const [filtro, setFiltro] = useState('')
  const [catFiltro, setCatFiltro] = useState('Todas')
  const [statusFiltro, setStatusFiltro] = useState('todos')
  const [ordem, setOrdem] = useState('nome')

  async function load() {
    setLoading(true)
    const { data } = await supabase.from('materias_primas').select('*').eq('ativo',true).order('categoria').order('nome')
    setLista((data||[]).filter(daVisao(revenda)))
    setLoading(false)
  }
  useEffect(()=>{ load() },[revenda])

  function afterSave() { setModal(null); load() }

  const cats = ['Todas', ...new Set((lista||[]).map(m=>m.categoria))]

  const abaixoDoMinimo = m =>
    parseFloat(m.estoque_minimo||0) > 0 &&
    parseFloat(m.estoque_atual||0) <= parseFloat(m.estoque_minimo||0)
  const negativo = m => parseFloat(m.estoque_atual||0) < 0

  const filtrada = lista.filter(m => {
    const matchCat = catFiltro==='Todas' || m.categoria===catFiltro
    const matchNome = !filtro || m.nome.toLowerCase().includes(filtro.toLowerCase())
    const matchStatus =
      statusFiltro === 'todos'    ? true :
      statusFiltro === 'abaixo'   ? abaixoDoMinimo(m) :
      statusFiltro === 'negativo' ? negativo(m) :
      statusFiltro === 'ok'       ? !abaixoDoMinimo(m) : true
    return matchCat && matchNome && matchStatus
  })

  const valorDe = m => (parseFloat(m.estoque_atual)||0) * (parseFloat(m.custo_unitario)||0)
  const totalValor = lista.reduce((s,m) => s + valorDe(m), 0)
  const semEstoque = lista.filter(abaixoDoMinimo).length
  const negativos  = lista.filter(negativo).length

  // Ordena por valor para ver quem concentra o dinheiro
  const ordenada = ordem === 'valor'
    ? [...filtrada].sort((a,b) => valorDe(b) - valorDe(a))
    : filtrada

  function statusMP(m) {
    const est = parseFloat(m.estoque_atual)||0
    const min = parseFloat(m.estoque_minimo)||0
    if (min === 0) return { cor:'var(--gray-300)', icon:'—' }
    if (est <= 0) return { cor:'var(--danger)', icon:'🚨' }
    if (est <= min) return { cor:'var(--warning)', icon:'⚠️' }
    return { cor:'var(--ok)', icon:'✅' }
  }

  return (
    <>
      {modal?.tipo==='editar'    && <ModalMP mp={modal.mp} onClose={()=>setModal(null)} onSaved={afterSave} />}
      {modal?.tipo==='compra'    && <ModalCompra mp={modal.mp} onClose={()=>setModal(null)} onSaved={afterSave} />}
      {modal?.tipo==='inventario'&& <ModalInventario mp={modal.mp} onClose={()=>setModal(null)} onSaved={afterSave} />}
      {modal?.tipo==='xml'       && <ModalImportarXML onClose={()=>setModal(null)} onSaved={afterSave} />}

      {/* KPIs */}
      <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:12,marginBottom:12}}>
        {[
          {label:'Total em estoque',valor:fmtR(totalValor),sub:`${lista.length} insumos cadastrados`,cor:'var(--purple)'},
          {label:'Abaixo do mínimo',valor:semEstoque,sub:'insumos com estoque crítico',cor:semEstoque>0?'var(--danger)':'var(--ok)'},
          {label:'Estoque negativo',valor:negativos,sub:negativos>0?'compra não lançada ou consumo a maior':'nenhum insumo negativo',cor:negativos>0?'var(--danger)':'var(--ok)'},
        ].map(k=>(
          <div key={k.label} className="card card-pad" style={{textAlign:'center'}}>
            <div style={{fontSize:11,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase',letterSpacing:'.04em'}}>{k.label}</div>
            <div style={{fontSize:22,fontWeight:800,color:k.cor,margin:'4px 0'}}>{k.valor}</div>
            <div style={{fontSize:11,color:'var(--gray-400)'}}>{k.sub}</div>
          </div>
        ))}
      </div>

      {/* Filtros + ações */}
      <div className="card">
        <div style={{padding:'12px 20px',borderBottom:'1px solid var(--gray-200)',display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
          <input className="form-input" placeholder="Filtrar por nome..." value={filtro} onChange={e=>setFiltro(e.target.value)} style={{width:200,fontSize:13}} />
          <select className="form-input" value={catFiltro} onChange={e=>setCatFiltro(e.target.value)} style={{width:150,fontSize:13}}>
            {cats.map(c=><option key={c}>{c}</option>)}
          </select>
          <select className="form-input" value={statusFiltro} onChange={e=>setStatusFiltro(e.target.value)} style={{width:180,fontSize:13}}>
            <option value="todos">Todos os status</option>
            <option value="abaixo">⚠️ Abaixo do mínimo ({semEstoque})</option>
            <option value="negativo">🚨 Estoque negativo ({negativos})</option>
            <option value="ok">✅ Acima do mínimo</option>
          </select>
          <select className="form-input" value={ordem} onChange={e=>setOrdem(e.target.value)} style={{width:160,fontSize:13}}>
            <option value="nome">Ordem alfabética</option>
            <option value="valor">Maior valor em estoque</option>
          </select>
          <div style={{flex:1}}/>
          <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={13}/></button>
          <button className="btn btn-ghost btn-sm" onClick={()=>gerarPDFSituacao(lista, filtrada, totalValor)}>
            <FileText size={13}/> PDF
          </button>
          <button className="btn btn-ghost btn-sm" onClick={()=>setModal({tipo:'xml'})}>
            <Upload size={13}/> Importar XML
          </button>
          <button className="btn btn-primary btn-sm" onClick={()=>setModal({tipo:'editar',mp:null})}>
            <Plus size={13}/> Nova MP
          </button>
        </div>

        {loading ? <div className="loading"><RefreshCw size={14} className="spin"/></div> : (
          <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
            <thead>
              <tr style={{background:'var(--gray-50)',borderBottom:'2px solid var(--gray-200)'}}>
                <th style={{padding:'9px 14px',textAlign:'left'}}>Insumo</th>
                <th style={{padding:'9px 10px',textAlign:'left'}}>Categoria</th>
                <th style={{padding:'9px 10px',textAlign:'right'}}>Estoque atual</th>
                <th style={{padding:'9px 10px',textAlign:'right'}}>Preço médio</th>
                <th style={{padding:'9px 10px',textAlign:'right'}}>Valor em estoque</th>
                <th style={{padding:'9px 10px',textAlign:'right'}}>% do total</th>
                <th style={{padding:'9px 10px',textAlign:'center'}}>Status</th>
                <th style={{padding:'9px 10px',textAlign:'center'}}>Ações</th>
              </tr>
            </thead>
            <tbody>
              {ordenada.length===0 && (
                <tr><td colSpan={8} style={{padding:32,textAlign:'center',color:'var(--gray-300)'}}>
                  {lista.length===0 ? 'Nenhum insumo cadastrado ainda' : 'Nenhum resultado para o filtro'}
                </td></tr>
              )}
              {ordenada.map((m,i)=>{
                const est = parseFloat(m.estoque_atual)||0
                const custo = parseFloat(m.custo_unitario)||0
                const valor = est*custo
                const {cor,icon} = statusMP(m)
                return (
                  <tr key={m.id} style={{borderTop:'1px solid var(--gray-100)',background:i%2===0?'#fff':'#fafafa'}}>
                    <td style={{padding:'9px 14px'}}>
                      <div style={{fontWeight:700}}>{m.nome}</div>
                      {m.fornecedor && <div style={{fontSize:11,color:'var(--gray-400)'}}>{m.fornecedor}</div>}
                    </td>
                    <td style={{padding:'9px 10px',fontSize:12,color:'var(--gray-500)'}}>{m.categoria}</td>
                    <td style={{padding:'9px 10px',textAlign:'right',fontWeight:700,color: est<=0?'var(--danger)':'var(--gray-700)'}}>
                      {fmt(est,1)} <span style={{fontSize:11,color:'var(--gray-400)'}}>{m.unidade}</span>
                      {est < 0 && (
                        <div style={{fontSize:10,color:'var(--danger)',fontWeight:700}}
                          title="Saiu mais do que entrou. Falta lançar compra ou refazer o inventário.">
                          ⚠️ negativo
                        </div>
                      )}
                      {est >= 0 && parseFloat(m.estoque_minimo||0) > 0 && est <= parseFloat(m.estoque_minimo) && (
                        <div style={{fontSize:10,color:'var(--warning)'}}>mín. {fmt(m.estoque_minimo,0)}</div>
                      )}
                    </td>
                    <td style={{padding:'9px 10px',textAlign:'right',color:'var(--gray-600)'}}>
                      {custo>0 ? `${fmtR(custo)}/${m.unidade}` : '—'}
                    </td>
                    <td style={{padding:'9px 10px',textAlign:'right',fontWeight:700,color:'var(--purple)'}}>
                      {valor>0 ? fmtR(valor) : '—'}
                    </td>
                    <td style={{padding:'9px 10px',width:140}}>
                      {(() => {
                        const p = totalValor > 0 ? valor / totalValor * 100 : 0
                        if (!(p > 0)) return <span style={{color:'var(--gray-300)',fontSize:12}}>—</span>
                        return (
                          <div style={{display:'flex',alignItems:'center',gap:6,justifyContent:'flex-end'}}>
                            <div style={{width:56,height:6,background:'var(--gray-100)',borderRadius:3}}>
                              <div style={{height:'100%',width:`${Math.min(100,p)}%`,background:'var(--purple)',borderRadius:3}}/>
                            </div>
                            <span style={{fontSize:11,fontWeight:700,minWidth:38,textAlign:'right'}}>{fmt(p,1)}%</span>
                          </div>
                        )
                      })()}
                    </td>
                    <td style={{padding:'9px 10px',textAlign:'center',fontSize:16}}>{icon}</td>
                    <td style={{padding:'9px 10px',textAlign:'center'}}>
                      <div style={{display:'flex',gap:4,justifyContent:'center'}}>
                        <button className="btn btn-ghost btn-sm" title="Registrar compra" onClick={()=>setModal({tipo:'compra',mp:m})}>💰</button>
                        <button className="btn btn-ghost btn-sm" title="Fazer inventário" onClick={()=>setModal({tipo:'inventario',mp:m})}>📋</button>
                        <button className="btn btn-ghost btn-sm" title="Editar" onClick={()=>setModal({tipo:'editar',mp:m})}><Pencil size={12}/></button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
            {ordenada.length>0 && (() => {
              const valorFiltrado = ordenada.reduce((s,m)=>s+valorDe(m),0)
              const parcial = ordenada.length !== lista.length
              return (
                <tfoot>
                  <tr style={{borderTop:'2px solid var(--gray-200)',background:'var(--gray-50)'}}>
                    <td colSpan={4} style={{padding:'9px 14px',fontWeight:800}}>
                      {parcial ? `Selecionados (${ordenada.length} de ${lista.length})` : 'Total em estoque'}
                    </td>
                    <td style={{padding:'9px 10px',textAlign:'right',fontWeight:800,color:'var(--purple)'}}>
                      {fmtR(valorFiltrado)}
                    </td>
                    <td style={{padding:'9px 10px',textAlign:'right',fontWeight:800}}>
                      {totalValor>0 ? `${fmt(valorFiltrado/totalValor*100,1)}%` : '—'}
                    </td>
                    <td colSpan={2}/>
                  </tr>
                  {parcial && (
                    <tr style={{background:'var(--gray-50)',fontSize:12,color:'var(--gray-500)'}}>
                      <td colSpan={4} style={{padding:'6px 14px'}}>Total geral do estoque</td>
                      <td style={{padding:'6px 10px',textAlign:'right',fontWeight:700}}>{fmtR(totalValor)}</td>
                      <td colSpan={3}/>
                    </tr>
                  )}
                </tfoot>
              )
            })()}
          </table>
        )}
      </div>
    </>
  )
}

// ── Modal compra avulsa (sem XML) ─────────────────────────────────────────────
function ModalCompraAvulsa({ mps, onClose, onSaved }) {
  const [itens, setItens] = useState([{ mp_id:'', entrada: entradaVazia('g'), custo_total:'' }])
  const [form, setForm] = useState({
    data_compra: new Date().toISOString().slice(0,10),
    fornecedor: '',
    numero_nf: '',
    observacao: '',
  })
  const [saving, setSaving] = useState(false)
  const umaVez = useUmaVez()
  const set = (k,v) => setForm(p=>({...p,[k]:v}))
  const setItem = (idx,k,v) => setItens(p=>p.map((it,i)=>i===idx?{...it,[k]:v}:it))
  const addItem = () => setItens(p=>[...p,{mp_id:'',entrada:entradaVazia('g'),custo_total:''}])
  const remItem = (idx) => setItens(p=>p.filter((_,i)=>i!==idx))

  // Ao escolher a MP, ajusta a unidade base e sugere a última forma de lançamento
  async function escolherMP(idx, mpId) {
    const mp = mps.find(m=>m.id===mpId)
    const base = mp?.unidade || 'g'
    setItem(idx, 'mp_id', mpId)
    setItem(idx, 'entrada', entradaVazia(base))
    const u = await ultimaEntradaMP(mpId)
    if (u) setItens(p=>p.map((it,i)=>i===idx && it.mp_id===mpId ? {...it, entrada:{
      ...it.entrada, unidade:u.unidade_compra,
      conteudo:u.conteudo_embalagem ? String(u.conteudo_embalagem) : '',
      unidadeConteudo:u.unidade_conteudo || base }} : it))
  }

  const baseDe = it => mps.find(m=>m.id===it.mp_id)?.unidade || 'g'
  const itemValido = it => it.mp_id && entradaValida(it.entrada, baseDe(it)) && parseFloat(it.custo_total) > 0
  const totalGeral = itens.reduce((s,it)=>s+(parseFloat(it.custo_total)||0),0)

  async function salvar() {
    const validos = itens.filter(itemValido)
    if (!validos.length) return
    if (!await confirmarSemDuplicata(validos.map(it => ({
      mp_id: it.mp_id, numero_nf: form.numero_nf, quantidade: converterParaBase(it.entrada, baseDe(it)),
    })))) return
    if (!await confirmarValoresNormais(validos.map(it => ({
      mp_id: it.mp_id, nome: mps.find(m => m.id === it.mp_id)?.nome, unidade: baseDe(it),
      quantidade: converterParaBase(it.entrada, baseDe(it)), custo_total: parseFloat(it.custo_total),
    })))) return
    if (await mesFechado(form.data_compra)) { alert(avisoMesFechado(form.data_compra)); return }
    const foraDoSaldo = await perguntarSeJaContada(
      validos.map(it => ({ mp_id: it.mp_id, nome: mps.find(m => m.id === it.mp_id)?.nome })), form.data_compra)
    if (!foraDoSaldo) return
    setSaving(true)
    for (const it of validos) {
      const qtd = converterParaBase(it.entrada, baseDe(it))
      const custo = parseFloat(it.custo_total)
      // Insere compra — quantidade sempre na unidade base
      await supabase.from('mp_compras').insert({
        materia_prima_id: it.mp_id,
        quantidade: qtd,
        custo_total: custo,
        data_compra: form.data_compra,
        fornecedor: form.fornecedor||null,
        numero_nf: form.numero_nf||null,
        observacao: form.observacao||null,
        ...camposEntrada(it.entrada),
        ...(foraDoSaldo.has(it.mp_id) ? { entrou_no_saldo: false } : {}),
      })
      if (!foraDoSaldo.has(it.mp_id)) await ajustarEstoqueCompra(it.mp_id, qtd)
      await recalcularCustoMP(it.mp_id)
    }
    setSaving(false)
    onSaved()
  }

  return (
    <div className="modal-overlay" onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div className="modal" style={{maxWidth:600,maxHeight:'92vh',overflowY:'auto'}}>
        <div className="modal-header">
          <div className="modal-title">💰 Registrar Compra</div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          {/* Dados gerais */}
          <div className="form-grid-2" style={{marginBottom:12}}>
            <div className="form-group">
              <label className="form-label">Data da compra</label>
              <input type="date" className="form-input" value={form.data_compra} onChange={e=>set('data_compra',e.target.value)} />
            </div>
            <div className="form-group">
              <label className="form-label">Fornecedor</label>
              <input className="form-input" value={form.fornecedor} onChange={e=>set('fornecedor',e.target.value)} placeholder="Nome do fornecedor" />
            </div>
          </div>
          <div className="form-grid-2" style={{marginBottom:16}}>
            <div className="form-group">
              <label className="form-label">NF / Pedido</label>
              <input className="form-input" value={form.numero_nf} onChange={e=>set('numero_nf',e.target.value)} />
            </div>
            <div className="form-group">
              <label className="form-label">Observação</label>
              <input className="form-input" value={form.observacao} onChange={e=>set('observacao',e.target.value)} />
            </div>
          </div>

          {/* Itens */}
          <div style={{fontWeight:700,fontSize:13,marginBottom:8}}>Itens da compra</div>
          {itens.map((it,idx)=>{
            const mp = mps.find(m=>m.id===it.mp_id)
            const qBase = mp ? converterParaBase(it.entrada, mp.unidade) : 0
            const custoUnit = qBase>0 && parseFloat(it.custo_total)>0 ? parseFloat(it.custo_total)/qBase : null
            return (
              <div key={idx} style={{border:'1px solid var(--gray-200)',borderRadius:8,padding:'12px 14px',marginBottom:8}}>
                <div style={{display:'grid',gridTemplateColumns:'1fr auto',gap:8,alignItems:'start',marginBottom:8}}>
                  <div>
                    <select className="form-input" value={it.mp_id} onChange={e=>escolherMP(idx,e.target.value)} style={{fontSize:13}}>
                      <option value="">Selecione o insumo...</option>
                      {CATEGORIAS.map(cat=>{
                        const grupo = mps.filter(m=>m.categoria===cat)
                        if (!grupo.length) return null
                        return <optgroup key={cat} label={cat}>{grupo.map(m=><option key={m.id} value={m.id}>{m.nome} ({m.unidade})</option>)}</optgroup>
                      })}
                    </select>
                  </div>
                  <button className="btn btn-ghost btn-sm" onClick={()=>remItem(idx)}
                    style={{color:'var(--danger)',marginTop:2}} disabled={itens.length===1}>✕</button>
                </div>
                {mp ? (
                  <div style={{display:'grid',gridTemplateColumns:'1fr 140px',gap:8,alignItems:'start'}}>
                    <EntradaQuantidade base={mp.unidade} valor={it.entrada} compacto
                      onChange={v=>setItem(idx,'entrada',v)} />
                    <input type="number" className="form-input" placeholder="Custo total R$"
                      value={it.custo_total} onChange={e=>setItem(idx,'custo_total',e.target.value)}
                      min={0} step={0.01} style={{fontSize:13,textAlign:'right'}} />
                  </div>
                ) : (
                  <div style={{fontSize:12,color:'var(--gray-400)'}}>Escolha o insumo para informar quantidade e custo</div>
                )}
                {custoUnit!==null && (
                  <div style={{fontSize:11,color:'var(--purple)',fontWeight:700,marginTop:4}}>
                    → {fmtR(custoUnit)}/{mp?.unidade}
                    {ehEmbalagem(it.entrada.unidade) && parseFloat(it.entrada.qtd)>0 && (
                      <span style={{fontWeight:400}}> · {fmtR(parseFloat(it.custo_total)/parseFloat(it.entrada.qtd))} por {it.entrada.unidade}</span>
                    )}
                  </div>
                )}
              </div>
            )
          })}
          <button className="btn btn-ghost btn-sm" onClick={addItem}><Plus size={12}/> Adicionar item</button>

          {totalGeral > 0 && (
            <div style={{marginTop:12,padding:'10px 14px',background:'var(--purple-pale)',borderRadius:8,display:'flex',justifyContent:'space-between',fontWeight:700}}>
              <span>Total da compra</span>
              <span style={{color:'var(--purple)',fontSize:15}}>{fmtR(totalGeral)}</span>
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn btn-primary" onClick={umaVez(salvar)}
            disabled={saving||!itens.some(itemValido)}>
            {saving?<><RefreshCw size={14} className="spin"/> Salvando...</>:<><Save size={14}/> Registrar compra</>}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Modal editar compra ───────────────────────────────────────────────────────
function ModalEditarCompra({ compra, onClose, onSaved }) {
  const travado = conferido(compra)
  const baseOrig = compra.materias_primas?.unidade || 'g'
  // Reabre a compra na mesma forma em que foi lançada; sem registro, usa a unidade base
  const [entrada, setEntrada] = useState(compra.unidade_compra ? {
    qtd: String(compra.qtd_compra ?? ''),
    unidade: compra.unidade_compra,
    conteudo: compra.conteudo_embalagem ? String(compra.conteudo_embalagem) : '',
    unidadeConteudo: compra.unidade_conteudo || baseOrig,
  } : { qtd: String(compra.quantidade), unidade: baseOrig, conteudo: '', unidadeConteudo: baseOrig })
  const [form, setForm] = useState({
    materia_prima_id: compra.materia_prima_id,
    custo_total: String(compra.custo_total),
    data_compra: compra.data_compra,
    fornecedor: compra.fornecedor || '',
    numero_nf: compra.numero_nf || '',
    observacao: compra.observacao || '',
  })
  const [mpsLista, setMpsLista] = useState([])
  const [saving, setSaving] = useState(false)
  const umaVez = useUmaVez()
  const [erro, setErro] = useState('')
  const set = (k,v) => setForm(p=>({...p,[k]:v}))

  useEffect(() => {
    supabase.from('materias_primas').select('id,nome,unidade,categoria,custo_unitario')
      .eq('ativo', true).order('categoria').order('nome')
      .then(({ data }) => setMpsLista(data || []))
  }, [])

  const mpAntigo = compra.materia_prima_id
  const mpNovo = form.materia_prima_id

  useEffect(() => {
    const b = mpsLista.find(m => m.id === mpNovo)?.unidade
    if (!b) return
    setEntrada(e => {
      const unidadeCompat = ehEmbalagem(e.unidade) || DIMENSAO[e.unidade] === DIMENSAO[b]
      const contCompat = !ehEmbalagem(e.unidade) || DIMENSAO[e.unidadeConteudo] === DIMENSAO[b]
      return unidadeCompat && contCompat ? e : entradaVazia(b)
    })
  }, [mpNovo, mpsLista])
  const trocouProduto = mpNovo !== mpAntigo
  const mpNovoInfo = mpsLista.find(m => m.id === mpNovo)
  const unidade = mpNovoInfo?.unidade || compra.materias_primas?.unidade

  const qtdAnterior = parseFloat(compra.quantidade)||0
  const baseNova = mpNovoInfo?.unidade || baseOrig
  const qtdNova = converterParaBase(entrada, baseNova)
  const entradaOk = entradaValida(entrada, baseNova)
  const custoNovo = parseFloat(form.custo_total)||0
  const custoUnit = qtdNova > 0 ? custoNovo/qtdNova : 0
  const custoUnitAntigo = qtdAnterior > 0 ? (parseFloat(compra.custo_total)||0)/qtdAnterior : 0
  const diffQtd = qtdNova - qtdAnterior

  async function salvar() {
    if (!entradaOk || !form.custo_total || !mpNovo) return
    // Mês fechado no CMV: nem a compra original nem a nova data podem cair nele
    for (const d of [compra.data_compra, form.data_compra]) {
      if (await mesFechado(d)) { setErro(avisoMesFechado(d)); return }
    }
    if (!await confirmarValoresNormais([{ mp_id: mpNovo, nome: mpNovoInfo?.nome || compra.materias_primas?.nome,
      unidade: baseNova, quantidade: qtdNova, custo_total: custoNovo }], compra.id)) return
    setSaving(true); setErro('')
    try {
      // 1) Atualiza o lançamento primeiro — o recálculo de preço lê mp_compras
      const { error } = await supabase.from('mp_compras').update({
        materia_prima_id: mpNovo,
        quantidade: qtdNova,
        custo_total: custoNovo,
        ...camposEntrada(entrada),
        data_compra: form.data_compra,
        fornecedor: form.fornecedor || null,
        numero_nf: form.numero_nf || null,
        observacao: form.observacao || null,
      }).eq('id', compra.id)
      if (error) throw error

      // 2) Estoque.
      //    Mesma MP: aplica só a diferença, num passo. Dois passos quebram
      //    quando parte da MP já foi consumida — o piso em zero do primeiro
      //    passo descarta estoque e o segundo não o recupera.
      //    Troca de MP: cada uma recebe seu próprio ajuste.
      //    Compra já absorvida por uma contagem, ou que não somou, não mexe no
      //    saldo: a contagem é que reflete o físico — ver parcelaNoSaldo.
      const efAntigo = await parcelaNoSaldo(compra)
      const efNovo = efAntigo > 0 ? qtdNova : 0
      if (trocouProduto) {
        await ajustarEstoqueCompra(mpAntigo, -efAntigo)
        await ajustarEstoqueCompra(mpNovo, efNovo)
      } else {
        await ajustarEstoqueCompra(mpAntigo, efNovo - efAntigo)
      }

      // 3) Preço médio das duas MPs afetadas
      await recalcularCustoMP(mpAntigo)
      if (trocouProduto) await recalcularCustoMP(mpNovo)

      // 4) Contagem feita depois da compra: corrige a foto do saldo e do custo que ela guardou
      await corrigirContagemPosterior(compra, trocouProduto ? 0 : qtdNova)

      setSaving(false)
      onSaved()
    } catch (e) {
      setErro(erroCadeado(e) || 'Erro ao salvar: ' + (e.message || e)); setSaving(false)
    }
  }

  async function excluir() {
    if (await mesFechado(compra.data_compra)) { alert(avisoMesFechado(compra.data_compra)); return }
    if (!window.confirm(`Excluir esta compra de ${compra.materias_primas?.nome}?\n\nO preço médio será recalculado. O saldo em estoque só é ajustado se a compra tiver sido lançada depois da última contagem física.`)) return
    setSaving(true)
    try { await excluirCompraMP(compra) }
    catch (e) { setErro(erroCadeado(e) || 'Erro ao excluir: ' + (e.message || e)); setSaving(false); return }
    setSaving(false)
    onSaved()
  }

  const CATS_ORDEM = [...new Set(mpsLista.map(m => m.categoria).filter(Boolean))]

  return (
    <div className="modal-overlay" onClick={e=>e.target===e.currentTarget&&!saving&&onClose()}>
      <div className="modal" style={{maxWidth:520,maxHeight:'92vh',overflowY:'auto'}}>
        <div className="modal-header">
          <div>
            <div className="modal-title">🧾 Compra de insumo</div>
            <div style={{fontSize:12,color:'var(--gray-400)',marginTop:2}}>
              {new Date(compra.data_compra+'T12:00:00').toLocaleDateString('pt-BR',{day:'2-digit',month:'long',year:'numeric'})}
              {compra.criado_em && ` · lançada em ${new Date(compra.criado_em).toLocaleDateString('pt-BR')}`}
            </div>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={onClose} disabled={saving}>✕</button>
        </div>
        <div className="modal-body">
          {travado && (
            <div className="alert-banner ok" style={{marginBottom:14}}>
              🔒 {descreverConferencia(compra)}. Lançamento fechado: não pode ser editado nem excluído.
              Um administrador pode abrir o cadeado em Estoque › Compras.
            </div>
          )}

          {/* Resumo do lançamento original */}
          <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:8,marginBottom:14}}>
            {[
              ['Quantidade', descreverEntrada(compra, baseOrig)
                ? `${descreverEntrada(compra, baseOrig)} = ${fmt(qtdAnterior,0)} ${baseOrig}`
                : `${fmt(qtdAnterior,1)} ${baseOrig}`],
              ['Custo total', fmtR(parseFloat(compra.custo_total)||0)],
              ['Custo unitário', `${fmtR(custoUnitAntigo)}/${compra.materias_primas?.unidade||''}`],
            ].map(([l,v]) => (
              <div key={l} style={{padding:'8px 10px',background:'var(--gray-50)',borderRadius:6}}>
                <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>{l}</div>
                <div style={{fontSize:13,fontWeight:800,marginTop:2}}>{v}</div>
              </div>
            ))}
          </div>

          <div className="form-group">
            <label className="form-label">Matéria-prima *</label>
            <select className="form-input" value={form.materia_prima_id}
              onChange={e=>set('materia_prima_id',e.target.value)}
              style={{borderColor: trocouProduto ? 'var(--warning)' : undefined}}>
              {CATS_ORDEM.map(cat => (
                <optgroup key={cat} label={cat}>
                  {mpsLista.filter(m=>m.categoria===cat).map(m =>
                    <option key={m.id} value={m.id}>{m.nome} ({m.unidade})</option>)}
                </optgroup>
              ))}
              {!mpsLista.some(m=>m.id===mpAntigo) && (
                <option value={mpAntigo}>{compra.materias_primas?.nome} (inativa)</option>
              )}
            </select>
          </div>

          {trocouProduto && (
            <div style={{padding:'10px 12px',background:'#fff8f0',border:'1px solid var(--warning)',
              borderRadius:6,fontSize:12,color:'var(--gray-600)',marginBottom:12,lineHeight:1.6}}>
              <div style={{fontWeight:800,color:'var(--warning)',marginBottom:2}}>Troca de produto</div>
              <div>• <strong>{compra.materias_primas?.nome}</strong>: sai {fmt(qtdAnterior,1)} {compra.materias_primas?.unidade} do estoque e o preço médio é recalculado sem esta compra.</div>
              <div>• <strong>{mpNovoInfo?.nome}</strong>: entra {fmt(qtdNova,1)} {unidade} no estoque e o preço médio passa a considerar esta compra.</div>
              {mpNovoInfo && compra.materias_primas?.unidade && mpNovoInfo.unidade !== compra.materias_primas.unidade && (
                <div style={{marginTop:4,color:'var(--danger)',fontWeight:700}}>
                  ⚠️ As unidades são diferentes ({compra.materias_primas.unidade} → {mpNovoInfo.unidade}). Confira a quantidade.
                </div>
              )}
            </div>
          )}

          <div className="form-group">
            <label className="form-label">Quantidade comprada *</label>
            <EntradaQuantidade base={baseNova} valor={entrada} onChange={setEntrada} />
          </div>
          <div className="form-group">
            <label className="form-label">Custo total (R$) *</label>
            <input type="number" className="form-input" value={form.custo_total}
              onChange={e=>set('custo_total',e.target.value)} min={0} step={0.01}/>
          </div>
          {custoUnit > 0 && (
            <div style={{padding:'8px 12px',background:'var(--purple-pale)',borderRadius:6,fontSize:13,marginBottom:12,color:'var(--purple)',fontWeight:700}}>
              Custo unitário: {fmtR(custoUnit)}/{unidade}
              {!trocouProduto && diffQtd !== 0 && (
                <span style={{marginLeft:12,color:diffQtd>0?'var(--ok)':'var(--danger)',fontWeight:700}}>
                  {diffQtd>0?'+':''}{fmt(diffQtd,1)} {unidade} no estoque
                </span>
              )}
            </div>
          )}
          <div className="form-grid-2">
            <div className="form-group">
              <label className="form-label">Data da compra</label>
              <input type="date" className="form-input" value={form.data_compra}
                onChange={e=>set('data_compra',e.target.value)}/>
            </div>
            <div className="form-group">
              <label className="form-label">NF / Pedido</label>
              <input className="form-input" value={form.numero_nf}
                onChange={e=>set('numero_nf',e.target.value)}/>
            </div>
          </div>
          <div className="form-group">
            <label className="form-label">Fornecedor</label>
            <input className="form-input" value={form.fornecedor}
              onChange={e=>set('fornecedor',e.target.value)}/>
          </div>
          <div className="form-group">
            <label className="form-label">Observação</label>
            <input className="form-input" value={form.observacao}
              onChange={e=>set('observacao',e.target.value)}/>
          </div>
          {erro && (
            <div style={{padding:'8px 12px',background:'#fff0f0',border:'1px solid var(--danger)',
              borderRadius:6,fontSize:12,color:'var(--danger)'}}>{erro}</div>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn btn-ghost btn-sm" onClick={umaVez(excluir)} disabled={saving||travado}
            style={{color:'var(--danger)',marginRight:'auto'}}>Excluir compra</button>
          <button className="btn btn-ghost" onClick={onClose} disabled={saving}>{travado ? 'Fechar' : 'Cancelar'}</button>
          <button className="btn btn-primary" onClick={umaVez(salvar)}
            disabled={saving||travado||!entradaOk||!form.custo_total||!form.materia_prima_id}>
            {saving?<><RefreshCw size={14} className="spin"/> Salvando...</>:<><Save size={14}/> Salvar alterações</>}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Histórico de compras ──────────────────────────────────────────────────────
export function HistoricoCompras({ revenda = false } = {}) {
  const [compras, setCompras] = useState([])
  const [mps, setMps] = useState([])
  const [loading, setLoading] = useState(true)
  const [mes, setMes] = useState(new Date().toISOString().slice(0,7))
  const [xmlModal, setXmlModal] = useState(false)
  const [fotoModal, setFotoModal] = useState(false)
  const [compraModal, setCompraModal] = useState(false)
  const umaVez = useUmaVez()
  const [editModal, setEditModal] = useState(null) // compra a editar
  // Busca por NF: procura em todas as datas, não só no mês escolhido
  const [buscaTxt, setBuscaTxt] = useState('')
  const [filtroCadeado, setFiltroCadeado] = useState('todos') // todos | aberto | fechado
  const [todasComNF, setTodasComNF] = useState(null) // carregadas na 1ª busca
  const busca = lerBuscaNF(buscaTxt)

  useEffect(() => {
    if (!busca || todasComNF) return
    supabase.from('mp_compras')
      .select('*, materias_primas(nome,unidade,categoria)')
      .not('numero_nf', 'is', null)
      .order('data_compra',{ascending:false})
      .order('criado_em',{ascending:false})
      .then(({ data }) => setTodasComNF((data || []).filter(daVisao(revenda))))
  }, [!!busca, todasComNF])

  async function load() {
    setLoading(true)
    setTodasComNF(null) // recarrega a busca depois de editar/excluir
    const ini = mes+'-01'
    const fim = new Date(mes.slice(0,4), mes.slice(5,7), 0).toISOString().slice(0,10)
    const [{ data: comprasData }, { data: mpsData }] = await Promise.all([
      supabase.from('mp_compras')
        .select('*, materias_primas(nome,unidade,categoria)')
        .gte('data_compra',ini).lte('data_compra',fim)
        .order('data_compra',{ascending:false})
        .order('criado_em',{ascending:false}),
      supabase.from('materias_primas').select('id,nome,unidade,categoria,fornecedor').eq('ativo',true).order('categoria').order('nome'),
    ])
    setCompras((comprasData||[]).filter(daVisao(revenda)))
    setMps((mpsData||[]).filter(daVisao(revenda)))
    setLoading(false)
  }
  useEffect(()=>{ load() },[mes, revenda])

  async function excluirCompra(c) {
    if (conferido(c)) { alert(descreverConferencia(c) + '. Abra o cadeado antes de excluir.'); return }
    if (await mesFechado(c.data_compra)) { alert(avisoMesFechado(c.data_compra)); return }
    if (!window.confirm(`Excluir compra de ${c.materias_primas?.nome} (${fmt(c.quantidade,1)} ${c.materias_primas?.unidade} — ${fmtR(c.custo_total)})?\n\nO preço médio será recalculado. O saldo em estoque só é ajustado se a compra tiver sido lançada depois da última contagem física.`)) return
    try { await excluirCompraMP(c) }
    catch (e) { alert(erroCadeado(e) || 'Erro ao excluir: ' + (e.message || e)) }
    load()
  }

  const lista = (busca ? (todasComNF || []).filter(c => nfCombina(c.numero_nf, busca)) : compras)
    .filter(c => filtroCadeado === 'todos' || conferido(c) === (filtroCadeado === 'fechado'))
  const totalMes = lista.reduce((s,c)=>s+(parseFloat(c.custo_total)||0),0)

  return (
    <div className="card">
      {xmlModal && <ModalImportarXML onClose={()=>setXmlModal(false)} onSaved={()=>{setXmlModal(false);load()}} />}
      {fotoModal && <ModalNotaFiscal modo="foto" onClose={()=>setFotoModal(false)} onSaved={()=>{setFotoModal(false);load()}} />}
      {compraModal && <ModalCompraAvulsa mps={mps} onClose={()=>setCompraModal(false)} onSaved={()=>{setCompraModal(false);load()}} />}
      {editModal && <ModalEditarCompra compra={editModal} onClose={()=>setEditModal(null)} onSaved={()=>{setEditModal(null);load()}} />}
      <div style={{padding:'12px 20px',borderBottom:'1px solid var(--gray-200)',display:'flex',gap:8,alignItems:'center'}}>
        <div style={{fontWeight:800,fontSize:15}}>📦 Histórico de Compras</div>
        <div style={{flex:1}}/>
        <input className="form-input" value={buscaTxt} placeholder="🔎 Nº da NF ou bipe o código de barras"
          onChange={e => setBuscaTxt(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') e.target.select() }}
          style={{ width: 250, fontSize: 13 }} />
        <input type="month" className="form-input" value={mes} onChange={e=>setMes(e.target.value)} disabled={!!busca}
          title={busca ? 'A busca por NF procura em todos os meses' : undefined} style={{width:160,fontSize:13,opacity:busca?.5:1}} />
        <select className="form-input" value={filtroCadeado} onChange={e => setFiltroCadeado(e.target.value)} title="Cadeado da compra (conferida ou não)" style={{ width: 210, fontSize: 13 }}>
              <option value="todos">Cadeado: todos</option>
              <option value="aberto">🔓 Abertos (não conferidos)</option>
              <option value="fechado">🔒 Fechados (conferidos)</option>
            </select>
        <button className="btn btn-ghost btn-sm" onClick={()=>setXmlModal(true)}><Upload size={13}/> Importar XML</button>
        <button className="btn btn-ghost btn-sm" onClick={()=>setCompraModal(true)}><Plus size={13}/> Registrar manual</button>
        <button className="btn btn-primary btn-sm" onClick={()=>setFotoModal(true)}>📷 Lançar pela foto da NF</button>
        <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={13}/></button>
      </div>
      {busca && (
        <div className="alert-banner info" style={{margin:'12px 20px 0'}}>
          🔎 {descreverBuscaNF(busca)} — em todos os meses
          {todasComNF && <b>· {lista.length} {lista.length===1?'item':'itens'}</b>}
          <button className="btn btn-ghost btn-xs" style={{marginLeft:'auto'}} onClick={()=>setBuscaTxt('')}>Limpar busca</button>
        </div>
      )}
      {(loading || (busca && !todasComNF)) ? <div className="loading"><RefreshCw size={14} className="spin"/></div> : (
        <>
          {lista.length===0 ? (
            <div style={{padding:32,textAlign:'center',color:'var(--gray-300)'}}>
              {busca ? 'Nenhuma compra com essa nota fiscal' : filtroCadeado !== 'todos' ? `Nenhuma compra com o cadeado ${filtroCadeado} neste mês` : 'Nenhuma compra registrada neste mês'}
            </div>
          ) : (
            <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
              <thead>
                <tr style={{background:'var(--gray-50)',borderBottom:'2px solid var(--gray-200)'}}>
                  <th style={{padding:'9px 14px',textAlign:'left'}}>Data</th>
                  <th style={{padding:'9px 10px',textAlign:'left'}}>Insumo</th>
                  <th style={{padding:'9px 10px',textAlign:'left'}}>Fornecedor</th>
                  <th style={{padding:'9px 10px',textAlign:'right'}}>Quantidade</th>
                  <th style={{padding:'9px 10px',textAlign:'right'}}>Custo unit.</th>
                  <th style={{padding:'9px 10px',textAlign:'right'}}>Total</th>
                  <th style={{padding:'9px 10px',textAlign:'left'}}>NF</th>
                  <th style={{padding:'9px 10px',width:100}}></th>
                </tr>
              </thead>
              <tbody>
                {lista.map((c,i)=>(
                  <tr key={c.id} style={{borderTop:'1px solid var(--gray-100)',background:i%2===0?'#fff':'#fafafa'}}>
                    <td style={{padding:'9px 14px',color:'var(--gray-500)',fontSize:12}}>
                      {new Date(c.data_compra+'T12:00:00').toLocaleDateString('pt-BR')}
                    </td>
                    <td style={{padding:'9px 10px',fontWeight:600}}>
                      {c.materias_primas?.nome}
                      <div style={{fontSize:11,color:'var(--gray-400)'}}>{c.materias_primas?.categoria}</div>
                    </td>
                    <td style={{padding:'9px 10px',color:'var(--gray-500)',fontSize:12}}>{c.fornecedor||'—'}</td>
                    <td style={{padding:'9px 10px',textAlign:'right'}}>
                      {fmt(c.quantidade,1)} {c.materias_primas?.unidade}
                      {descreverEntrada(c, c.materias_primas?.unidade) && (
                        <div style={{fontSize:10,color:'var(--gray-400)'}}>
                          {descreverEntrada(c, c.materias_primas?.unidade)}
                        </div>
                      )}
                    </td>
                    <td style={{padding:'9px 10px',textAlign:'right',color:'var(--gray-600)',fontSize:12}}>{fmtR(c.custo_unitario)}/{c.materias_primas?.unidade}</td>
                    <td style={{padding:'9px 10px',textAlign:'right',fontWeight:700,color:'var(--purple)'}}>{fmtR(c.custo_total)}</td>
                    <td style={{padding:'9px 10px',fontSize:12,color:'var(--gray-400)'}}>{c.numero_nf||'—'}</td>
                    <td style={{padding:'9px 10px',textAlign:'center'}}>
                      <div style={{display:'flex',gap:4,justifyContent:'flex-end'}}>
                        {!conferido(c) && <>
                          <button className="btn btn-ghost btn-sm" onClick={()=>setEditModal(c)}
                            title="Editar" style={{fontSize:11}}>
                            <Pencil size={11}/>
                          </button>
                          <button className="btn btn-ghost btn-sm" onClick={umaVez(()=>excluirCompra(c))}
                            style={{color:'var(--danger)',fontSize:11}} title="Excluir e reverter estoque">
                            ✕
                          </button>
                        </>}
                        <BotaoCadeado tabela="mp_compras" registro={c} onMudou={load} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr style={{borderTop:'2px solid var(--gray-200)',background:'var(--gray-50)'}}>
                  <td colSpan={5} style={{padding:'9px 14px',fontWeight:800}}>{busca ? 'Total da busca' : 'Total do mês'}</td>
                  <td style={{padding:'9px 10px',textAlign:'right',fontWeight:800,color:'var(--purple)'}}>{fmtR(totalMes)}</td>
                  <td colSpan={2}/>
                </tr>
              </tfoot>
            </table>
          )}
        </>
      )}
    </div>
  )
}

// ── Componente principal ──────────────────────────────────────────────────────
export default function MatPrimas() {
  const [sub, setSub] = useState('situacao')
  return (
    <>
      <div className="tabs" style={{marginBottom:0}}>
        <button className={`tab${sub==='situacao'?' active':''}`} onClick={()=>setSub('situacao')}>📊 Situação</button>
        <button className={`tab${sub==='evolucao'?' active':''}`} onClick={()=>setSub('evolucao')}>📈 Evolução de Preços</button>
        <button className={`tab${sub==='custo_prep'?' active':''}`} onClick={()=>setSub('custo_prep')}>🧪 Custo de Preparações</button>
        <button className={`tab${sub==='consumo'?' active':''}`} onClick={()=>setSub('consumo')}>📉 Consumo</button>
        <button className={`tab${sub==='overhead'?' active':''}`} onClick={()=>setSub('overhead')}>🏭 Overhead Mensal</button>
      </div>
      {sub==='situacao'   && <DashMP />}
      {sub==='evolucao'   && <EvolucaoPrecos />}
      {sub==='custo_prep'  && <CustoPreparacoes />}
      {sub==='consumo'     && <HistoricoConsumo />}
      {sub==='overhead'    && <OverheadMensal />}
    </>
  )
}

// ── Evolução de Preços ────────────────────────────────────────────────────────
export function EvolucaoPrecos() {
  const [mps, setMps] = useState([])
  const [compras, setCompras] = useState([])
  const [loading, setLoading] = useState(true)
  const [busca, setBusca] = useState('')
  const [catFiltro, setCatFiltro] = useState('Todas')
  const [alertasOnly, setAlertasOnly] = useState(false)
  const [compraSel, setCompraSel] = useState(null)
  const [verTodas, setVerTodas] = useState({})   // mp.id → mostra todas as compras na tabela
  const [escala, setEscala] = useState(() => {   // 'grande' = kg/L, 'cem' = 100 g/ml, 'base' = g/ml
    try { return localStorage.getItem('precos_escala') || 'grande' } catch { return 'grande' }
  })
  function mudarEscala(v) {
    setEscala(v)
    try { localStorage.setItem('precos_escala', v) } catch { /* só preferência do aparelho */ }
  }

  // Preço guardado por g/ml/un → na escala escolhida (un fica sempre por unidade)
  function naEscala(mp) {
    const base = mp.unidade
    if (base !== 'g' && base !== 'ml') return { f: 1, un: base, dec: 2 }
    if (escala === 'base') return { f: 1, un: base, dec: 4 }
    if (escala === 'cem') return { f: 100, un: `100 ${base}`, dec: 2 }
    return { f: 1000, un: base === 'g' ? 'kg' : 'L', dec: 2 }
  }
  const precoFmt = (valor, mp) => { const e = naEscala(mp); return `R$ ${fmt(valor * e.f, e.dec)}` }

  async function load() {
    setLoading(true)
    const [{ data: mpsData }, { data: comprasData }] = await Promise.all([
      supabase.from('materias_primas').select('*').eq('ativo',true).order('categoria').order('nome'),
      supabase.from('mp_compras').select('*, materias_primas(nome,unidade,categoria)')
        .order('data_compra', {ascending:true}),
    ])
    setMps(mpsData||[])
    setCompras(comprasData||[])
    setLoading(false)
  }
  useEffect(()=>{ load() },[])

  // PM dos últimos 60 dias por MP
  function pm60(mpId) {
    const corte = new Date(); corte.setDate(corte.getDate()-60)
    const recentes = compras.filter(c => c.materia_prima_id===mpId && new Date(c.data_compra) >= corte)
    if (!recentes.length) return null
    const totalQtd = recentes.reduce((s,c)=>s+parseFloat(c.quantidade||0),0)
    const totalCusto = recentes.reduce((s,c)=>s+parseFloat(c.custo_total||0),0)
    return totalQtd > 0 ? totalCusto/totalQtd : null
  }

  // Última compra de cada MP
  function ultimaCompra(mpId) {
    const hist = compras.filter(c=>c.materia_prima_id===mpId)
    if (!hist.length) return null
    return hist[hist.length-1]
  }

  // Classifica preço em faixa
  function faixa(custo, pm) {
    if (!pm || !custo) return null
    const ratio = custo/pm
    if (ratio <= 0.95) return 'economica'
    if (ratio <= 1.05) return 'ideal'
    return 'caro'
  }

  const FAIXA = {
    ideal:     { label:'✅ Ideal',     cor:'var(--ok)',      bg:'#f0faf0', desc:'Dentro do PM ±5%' },
    economica: { label:'💚 Econômico', cor:'#0a7c4e',        bg:'#e6f9f0', desc:'Abaixo do PM > 5%' },
    caro:      { label:'🚨 Caro',      cor:'var(--danger)',  bg:'#fff0f0', desc:'Acima do PM > 5%' },
  }

  // Agrupa histórico por MP
  const historicosPorMp = {}
  for (const c of compras) {
    const id = c.materia_prima_id
    if (!historicosPorMp[id]) historicosPorMp[id] = []
    historicosPorMp[id].push(c)
  }

  // Filtra MPs
  const semAcento = t => (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
  const cats = ['Todas', ...new Set(mps.map(m=>m.categoria))]
  let mpsFiltradas = mps.filter(m => {
    const matchCat = catFiltro==='Todas' || m.categoria===catFiltro
    if (!matchCat || !semAcento(m.nome).includes(semAcento(busca))) return false
    if (alertasOnly) {
      const ult = ultimaCompra(m.id)
      const pm = pm60(m.id)
      const f = faixa(ult ? parseFloat(ult.custo_unitario) : null, pm)
      return f === 'caro'
    }
    return true
  }).filter(m => (historicosPorMp[m.id]||[]).length > 0)

  // KPIs
  const totalMps = mps.filter(m=>(historicosPorMp[m.id]||[]).length>0).length
  const caros = mps.filter(m => {
    const ult = ultimaCompra(m.id)
    const pm = pm60(m.id)
    return faixa(ult ? parseFloat(ult.custo_unitario) : null, pm) === 'caro'
  }).length
  const economicos = mps.filter(m => {
    const ult = ultimaCompra(m.id)
    const pm = pm60(m.id)
    return faixa(ult ? parseFloat(ult.custo_unitario) : null, pm) === 'economica'
  }).length

  return (
    <div style={{display:'flex',flexDirection:'column',gap:12}}>
      {compraSel && (
        <ModalEditarCompra compra={compraSel}
          onClose={() => setCompraSel(null)}
          onSaved={() => { setCompraSel(null); load() }} />
      )}
      {/* KPIs */}
      <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:12}}>
        {[
          {label:'Com histórico de preço',valor:totalMps,sub:'insumos com compras registradas',cor:'var(--purple)'},
          {label:'🚨 Preço acima do PM',valor:caros,sub:'última compra > 5% acima da média 60d',cor:caros>0?'var(--danger)':'var(--ok)'},
          {label:'💚 Preço econômico',valor:economicos,sub:'última compra > 5% abaixo da média 60d',cor:'#0a7c4e'},
        ].map(k=>(
          <div key={k.label} className="card card-pad" style={{textAlign:'center'}}>
            <div style={{fontSize:11,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase',letterSpacing:'.04em'}}>{k.label}</div>
            <div style={{fontSize:22,fontWeight:800,color:k.cor,margin:'4px 0'}}>{k.valor}</div>
            <div style={{fontSize:11,color:'var(--gray-400)'}}>{k.sub}</div>
          </div>
        ))}
      </div>

      {/* Legenda das faixas */}
      <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
        {Object.entries(FAIXA).map(([k,f])=>(
          <div key={k} style={{padding:'6px 12px',background:f.bg,border:`1.5px solid ${f.cor}`,borderRadius:20,fontSize:12,fontWeight:700,color:f.cor}}>
            {f.label} <span style={{fontWeight:400,color:'var(--gray-500)'}}>— {f.desc}</span>
          </div>
        ))}
      </div>

      {/* Filtros */}
      <div className="card" style={{padding:'12px 20px',display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
        <input className="form-input" placeholder="Buscar insumo..." value={busca} onChange={e=>setBusca(e.target.value)} style={{flex:'1 1 220px',fontSize:13}} />
        <select className="form-input" value={catFiltro} onChange={e=>setCatFiltro(e.target.value)} style={{width:160,fontSize:13}}>
          {cats.map(c=><option key={c}>{c}</option>)}
        </select>
        <label style={{display:'flex',alignItems:'center',gap:6,fontSize:12,color:'var(--gray-500)',whiteSpace:'nowrap'}}>
          Ver preço por
          <select className="form-input" value={escala} onChange={e=>mudarEscala(e.target.value)} style={{width:130,fontSize:13}}>
            <option value="grande">kg / L</option>
            <option value="cem">100 g / 100 ml</option>
            <option value="base">g / ml</option>
          </select>
        </label>
        <label style={{display:'flex',alignItems:'center',gap:6,fontSize:13,cursor:'pointer',fontWeight:600,color:'var(--danger)'}}>
          <input type="checkbox" checked={alertasOnly} onChange={e=>setAlertasOnly(e.target.checked)} style={{accentColor:'var(--danger)'}}/>
          Apenas alertas 🚨
        </label>
        <div style={{flex:1}}/>
        <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={13}/></button>
      </div>

      {/* Cards por MP */}
      {loading ? <div className="loading"><RefreshCw size={14} className="spin"/></div> : (
        mpsFiltradas.length === 0 ? (
          <div className="card card-pad" style={{textAlign:'center',color:'var(--gray-300)'}}>
            {alertasOnly ? 'Nenhum insumo com preço acima do PM nos últimos 60 dias'
              : busca ? 'Nenhuma compra encontrada para essa busca' : 'Nenhum insumo com histórico de compras ainda'}
          </div>
        ) : (
          mpsFiltradas.map(mp => {
            const hist = historicosPorMp[mp.id] || []
            const pm = pm60(mp.id)
            const ult = ultimaCompra(mp.id)
            const ultCusto = ult ? parseFloat(ult.custo_unitario) : null
            const f = faixa(ultCusto, pm)
            const fInfo = f ? FAIXA[f] : null
            const varPct = pm && ultCusto ? ((ultCusto-pm)/pm*100) : null

            // Mini gráfico de barras com histórico
            const maxCusto = Math.max(...hist.map(c=>parseFloat(c.custo_unitario)||0))
            const e = naEscala(mp)
            const recentes = [...hist].reverse()
            const linhasCompra = verTodas[mp.id] ? recentes : recentes.slice(0, 5)

            return (
              <div key={mp.id} className="card" style={{border: fInfo ? `2px solid ${fInfo.cor}` : undefined}}>
                {/* Header */}
                <div style={{padding:'12px 20px',borderBottom:'1px solid var(--gray-100)',display:'flex',justifyContent:'space-between',alignItems:'center'}}>
                  <div>
                    <div style={{fontWeight:800,fontSize:14}}>{mp.nome}</div>
                    <div style={{fontSize:11,color:'var(--gray-400)'}}>{mp.categoria} · {mp.unidade}</div>
                  </div>
                  <div style={{display:'flex',gap:16,alignItems:'center'}}>
                    {pm && (
                      <div style={{textAlign:'right'}}>
                        <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>PM 60 dias</div>
                        <div style={{fontSize:16,fontWeight:800,color:'var(--gray-700)'}}>{precoFmt(pm, mp)}<span style={{fontSize:11}}>/{e.un}</span></div>
                      </div>
                    )}
                    {ultCusto && (
                      <div style={{textAlign:'right'}}>
                        <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>Última compra</div>
                        <div style={{fontSize:16,fontWeight:800,color:fInfo?.cor||'var(--gray-700)'}}>{precoFmt(ultCusto, mp)}<span style={{fontSize:11}}>/{e.un}</span></div>
                      </div>
                    )}
                    {fInfo && (
                      <div style={{padding:'6px 12px',background:fInfo.bg,border:`2px solid ${fInfo.cor}`,borderRadius:20,fontSize:12,fontWeight:800,color:fInfo.cor,whiteSpace:'nowrap'}}>
                        {fInfo.label}
                        {varPct !== null && <span style={{marginLeft:6,fontSize:11}}>{varPct>0?'+':''}{varPct.toFixed(1)}%</span>}
                      </div>
                    )}
                  </div>
                </div>

                {/* Histórico de compras */}
                <div style={{padding:'12px 20px'}}>
                  <div style={{fontSize:11,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase',marginBottom:10}}>
                    Histórico de compras ({hist.length} registros)
                    <span style={{textTransform:'none',fontWeight:400,marginLeft:6,color:'var(--gray-300)'}}>
                      · clique numa barra para ver detalhes e editar
                    </span>
                  </div>
                  <div style={{display:'flex',gap:6,alignItems:'flex-end',overflowX:'auto',paddingBottom:4}}>
                    {hist.map((c,i) => {
                      const custo = parseFloat(c.custo_unitario)||0
                      const altPct = maxCusto > 0 ? (custo/maxCusto)*100 : 0
                      const f = faixa(custo, pm)
                      const corBarra = f ? FAIXA[f].cor : 'var(--purple)'
                      const isUlt = i === hist.length-1
                      return (
                        <div key={c.id} onClick={() => setCompraSel(c)}
                          title={`${new Date(c.data_compra+'T12:00:00').toLocaleDateString('pt-BR')} · ${fmt(c.quantidade,1)} ${mp.unidade} · ${fmtR(c.custo_total)}${c.fornecedor ? ' · ' + c.fornecedor : ''}\nClique para ver detalhes e editar`}
                          style={{display:'flex',flexDirection:'column',alignItems:'center',minWidth:52,flex:'0 0 52px',
                            cursor:'pointer',borderRadius:6,padding:'2px 0',transition:'background .15s'}}
                          onMouseEnter={e => e.currentTarget.style.background = 'var(--purple-pale)'}
                          onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
                          <div style={{fontSize:9,color:'var(--gray-500)',marginBottom:2,fontWeight:isUlt?700:400}}>
                            {precoFmt(custo, mp)}
                          </div>
                          <div style={{
                            width:36, height: Math.max(8, altPct*0.8),
                            background: corBarra,
                            borderRadius:'4px 4px 0 0',
                            opacity: isUlt ? 1 : 0.55,
                            border: isUlt ? `2px solid ${corBarra}` : 'none',
                          }}/>
                          <div style={{fontSize:9,color:'var(--gray-400)',marginTop:3,textAlign:'center',lineHeight:1.2}}>
                            {new Date(c.data_compra+'T12:00:00').toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit'})}
                          </div>
                          {c.fornecedor && (
                            <div style={{fontSize:8,color:'var(--gray-300)',textAlign:'center',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',maxWidth:52}}>
                              {c.fornecedor}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>

                  {/* Faixas de referência */}
                  {pm && (
                    <div style={{display:'flex',gap:8,marginTop:10,flexWrap:'wrap'}}>
                      <div style={{fontSize:11,padding:'3px 10px',background:'#e6f9f0',borderRadius:12,color:'#0a7c4e',fontWeight:700}}>
                        💚 Econômico: abaixo de {precoFmt(pm*0.95, mp)}/{e.un}
                      </div>
                      <div style={{fontSize:11,padding:'3px 10px',background:'#f0faf0',borderRadius:12,color:'var(--ok)',fontWeight:700}}>
                        ✅ Ideal: {precoFmt(pm*0.95, mp)} – {precoFmt(pm*1.05, mp)}/{e.un}
                      </div>
                      <div style={{fontSize:11,padding:'3px 10px',background:'#fff0f0',borderRadius:12,color:'var(--danger)',fontWeight:700}}>
                        🚨 Caro: acima de {precoFmt(pm*1.05, mp)}/{e.un}
                      </div>
                    </div>
                  )}
                  {!pm && (
                    <div style={{fontSize:11,color:'var(--gray-300)',fontStyle:'italic',marginTop:6}}>
                      Sem compras nos últimos 60 dias para calcular PM de referência
                    </div>
                  )}

                  {/* Últimas compras */}
                  <div style={{fontSize:11,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase',margin:'14px 0 6px'}}>
                    Últimas compras
                  </div>
                  <div className="tbl-wrap">
                    <table style={{fontSize:12}}>
                      <thead><tr>
                        <th>Data</th>
                        <th>Fornecedor</th>
                        <th>NF</th>
                        <th style={{textAlign:'right'}}>Quantidade</th>
                        <th style={{textAlign:'right'}}>Preço / {e.un}</th>
                        <th style={{textAlign:'right'}}>Total</th>
                      </tr></thead>
                      <tbody>
                        {linhasCompra.map(c => {
                          const qCompra = parseFloat(c.qtd_compra) || 0
                          const emb = ehEmbalagem(c.unidade_compra) && c.unidade_compra && qCompra > 0
                          return (
                            <tr key={c.id} onClick={() => setCompraSel(c)} style={{cursor:'pointer'}} title="Clique para ver detalhes e editar">
                              <td style={{whiteSpace:'nowrap'}}>{new Date(c.data_compra+'T12:00:00').toLocaleDateString('pt-BR')}</td>
                              <td style={{color:'var(--gray-500)'}}>{c.fornecedor||'—'}</td>
                              <td style={{color:'var(--gray-400)'}}>{c.numero_nf||'—'}</td>
                              <td style={{textAlign:'right'}}>
                                {e.f > 1
                                  ? `${fmt((parseFloat(c.quantidade)||0) / 1000, 2)} ${mp.unidade === 'g' ? 'kg' : 'L'}`
                                  : `${fmt(c.quantidade, parseFloat(c.quantidade) % 1 ? 1 : 0)} ${mp.unidade}`}
                                {emb && <div style={{fontSize:10,color:'var(--gray-400)'}}>{descreverEntrada(c, mp.unidade)}</div>}
                              </td>
                              <td style={{textAlign:'right',fontWeight:700,color:'var(--purple)'}}>
                                {precoFmt(parseFloat(c.custo_unitario)||0, mp)}
                                {emb && <div style={{fontSize:10,fontWeight:400,color:'var(--gray-400)'}}>{fmtR(parseFloat(c.custo_total)/qCompra)}/{c.unidade_compra}</div>}
                              </td>
                              <td style={{textAlign:'right',fontWeight:600}}>{fmtR(c.custo_total)}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                  {recentes.length > 5 && (
                    <button className="btn btn-ghost btn-xs" style={{marginTop:6}}
                      onClick={() => setVerTodas(p => ({ ...p, [mp.id]: !p[mp.id] }))}>
                      {verTodas[mp.id] ? 'Ver só as 5 últimas' : `Ver todas as ${recentes.length} compras`}
                    </button>
                  )}
                </div>
              </div>
            )
          })
        )
      )}
    </div>
  )
}

// ── Custo de Preparações ──────────────────────────────────────────────────────
export function CustoPreparacoes() {
  const [data, setData] = useState([])
  const [loading, setLoading] = useState(true)
  const [expandido, setExpandido] = useState(null)
  const [filtro, setFiltro] = useState('')

  async function load() {
    setLoading(true)
    const [{ data: preps }, { data: comps }, { data: mps }] = await Promise.all([
      supabase.from('preparacoes').select('*').eq('ativo', true).order('tipo').order('nome'),
      supabase.from('preparacao_composicao').select('*, materias_primas(id,nome,custo_unitario,unidade)'),
      supabase.from('materias_primas').select('id,nome,custo_unitario,unidade').eq('ativo', true),
    ])

    const mpMap = {}
    for (const m of (mps||[])) mpMap[m.id] = m
    const prepMap = {}
    for (const p of (preps||[])) prepMap[p.id] = p

    // Custo por g recursivo (suporta sub-preparações)
    const cache = {}
    function custoPorG(prepId, vis = new Set()) {
      if (cache[prepId] !== undefined) return cache[prepId]
      if (vis.has(prepId)) return 0
      const v = new Set([...vis, prepId])
      const prep = prepMap[prepId]
      if (!prep) return 0
      const ings = (comps||[]).filter(c => c.preparacao_id === prepId)
      const custo = ings.reduce((s, ing) => {
        if (ing.sub_preparacao_id) return s + (parseFloat(ing.quantidade)||0) * custoPorG(ing.sub_preparacao_id, v)
        const mp = ing.materias_primas || mpMap[ing.materia_prima_id]
        return s + (parseFloat(ing.quantidade)||0) * (parseFloat(mp?.custo_unitario)||0)
      }, 0)
      const rendRealP = parseFloat(prep.rendimento_real_medio)||null
      const rendLiq = rendRealP
        ? rendRealP
        : (parseFloat(prep.rendimento_estimado)||1) * (1 - (parseFloat(prep.perda_percentual)||0)/100)
      cache[prepId] = rendLiq > 0 ? custo/rendLiq : 0
      return cache[prepId]
    }
    for (const p of (preps||[])) custoPorG(p.id)

    const resultado = (preps||[]).map(prep => {
      const ings = (comps||[]).filter(c => c.preparacao_id === prep.id)
      const rendBruto = ings.reduce((s,i) => s + (parseFloat(i.quantidade)||0), 0)
      const perda = parseFloat(prep.perda_percentual)||0
      // Rendimento real é medido líquido; só o estimado leva a perda de processo
      const rendReal = parseFloat(prep.rendimento_real_medio)||null
      const rendLiq = rendReal ? rendReal : rendBruto * (1 - perda/100)
      const usaReal = !!rendReal

      let custoReceita = 0
      let semPreco = 0
      const detalhes = ings.map(ing => {
        let custo_unitario = 0
        let temMP = false
        let isSubPrep = false
        let subPrepNome = null

        if (ing.sub_preparacao_id) {
          custo_unitario = custoPorG(ing.sub_preparacao_id)
          isSubPrep = true
          subPrepNome = prepMap[ing.sub_preparacao_id]?.nome || '—'
          temMP = true // tem vínculo (sub-prep)
        } else {
          const mp = ing.materias_primas || mpMap[ing.materia_prima_id]
          custo_unitario = parseFloat(mp?.custo_unitario)||0
          temMP = !!ing.materia_prima_id
          if (ing.materia_prima_id && custo_unitario === 0) semPreco++
          if (!ing.materia_prima_id && !ing.sub_preparacao_id) semPreco++
        }

        const qtd = parseFloat(ing.quantidade)||0
        const custo = custo_unitario * qtd
        custoReceita += custo
        return { nome: ing.ingrediente, qtd, unidade: ing.unidade, custo_unitario, custo, temMP, isSubPrep, subPrepNome }
      }).sort((a,b) => b.custo - a.custo)

      const custoG = rendLiq > 0 ? custoReceita / rendLiq : 0
      return { prep, ings: detalhes, rendBruto, rendLiq, custoReceita, custoG, semPreco, usaReal }
    })

    setData(resultado)
    setLoading(false)
  }

  useEffect(() => { load() }, [])

  const TIPO_ICON = { massa:'🍞', recheio:'🥄', creme:'🍮', cobertura:'🍫', cha:'🍵', outro:'📦' }
  const filtrados = data.filter(d => !filtro || d.prep.nome.toLowerCase().includes(filtro.toLowerCase()))

  // KPIs
  const comCusto = data.filter(d => d.custoReceita > 0).length
  const semDados = data.filter(d => d.semPreco > 0).length

  return (
    <div style={{display:'flex',flexDirection:'column',gap:12}}>
      {/* KPIs */}
      <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:12}}>
        {[
          {label:'Preparações calculadas',valor:comCusto,sub:`de ${data.length} preparações`,cor:'var(--ok)'},
          {label:'Com dados incompletos',valor:semDados,sub:'MPs sem preço ou não vinculadas',cor:semDados>0?'var(--warning)':'var(--ok)'},
          {label:'Total de preparações',valor:data.length,sub:'massas, recheios, cremes, coberturas',cor:'var(--purple)'},
        ].map(k=>(
          <div key={k.label} className="card card-pad" style={{textAlign:'center'}}>
            <div style={{fontSize:11,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase',letterSpacing:'.04em'}}>{k.label}</div>
            <div style={{fontSize:22,fontWeight:800,color:k.cor,margin:'4px 0'}}>{k.valor}</div>
            <div style={{fontSize:11,color:'var(--gray-400)'}}>{k.sub}</div>
          </div>
        ))}
      </div>

      {/* Tabela */}
      <div className="card">
        <div style={{padding:'12px 20px',borderBottom:'1px solid var(--gray-200)',display:'flex',gap:8,alignItems:'center'}}>
          <div style={{fontWeight:800,fontSize:15}}>🧪 Custo por Preparação</div>
          <div style={{flex:1}}/>
          <input className="form-input" placeholder="Filtrar..." value={filtro}
            onChange={e=>setFiltro(e.target.value)} style={{width:200,fontSize:13}}/>
          <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={13}/></button>
        </div>

        {loading ? <div className="loading"><RefreshCw size={14} className="spin"/></div> : (
          <div style={{display:'flex',flexDirection:'column'}}>
            {filtrados.map((d,i) => {
              const exp = expandido === d.prep.id
              const temCusto = d.custoReceita > 0
              return (
                <div key={d.prep.id} style={{borderTop:i>0?'1px solid var(--gray-100)':undefined}}>
                  <div
                    onClick={() => setExpandido(exp ? null : d.prep.id)}
                    style={{
                      padding:'11px 20px',
                      display:'grid',
                      gridTemplateColumns:'28px 1fr 130px 130px 130px 80px',
                      gap:10, alignItems:'center',
                      background:i%2===0?'#fff':'#fafafa',
                      cursor:'pointer',
                    }}>
                    <div style={{fontSize:16}}>{TIPO_ICON[d.prep.tipo]||'📦'}</div>
                    <div>
                      <div style={{fontWeight:700,fontSize:13}}>{d.prep.nome}</div>
                      <div style={{fontSize:11,color:'var(--gray-400)'}}>{d.prep.tipo} · {d.ings.length} ingredientes</div>
                    </div>
                    <div>
                      <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>Custo/receita</div>
                      <div style={{fontWeight:800,color:temCusto?'var(--purple)':'var(--gray-300)',fontSize:14}}>
                        {temCusto ? fmtR(d.custoReceita) : '—'}
                      </div>
                    </div>
                    <div>
                      <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>Rend. líquido</div>
                      <div style={{fontWeight:600, color: d.usaReal ? 'var(--ok)' : undefined}}>
                        {d.rendLiq > 0 ? `${Number(d.rendLiq).toLocaleString('pt-BR',{maximumFractionDigits:1})} ${d.prep.unidade_rendimento}` : '—'}
                      </div>
                      <div style={{fontSize:10, color: d.usaReal ? 'var(--ok)' : 'var(--gray-400)'}}>
                        {d.usaReal ? '📊 real medido' : '📐 estimado'}
                      </div>
                    </div>
                    <div>
                      <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>
                        Custo/{d.prep.unidade_rendimento}
                      </div>
                      <div style={{fontWeight:800,color:temCusto?'var(--ok)':'var(--gray-300)',fontSize:14}}>
                        {temCusto && d.custoG > 0 ? fmtR(d.custoG) : '—'}
                      </div>
                    </div>
                    <div style={{textAlign:'right'}}>
                      {d.semPreco > 0 && (
                        <span style={{fontSize:11,padding:'2px 8px',borderRadius:10,background:'#fffbf0',color:'var(--warning)',fontWeight:700,border:'1px solid var(--warning)'}}>
                          ⚠️ {d.semPreco} sem preço
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Detalhe ingredientes */}
                  {exp && (
                    <div style={{background:'#f8f5ff',borderTop:'1px solid var(--gray-100)',padding:'0 20px 14px'}}>
                      <table style={{width:'100%',borderCollapse:'collapse',fontSize:12,marginTop:10}}>
                        <thead>
                          <tr style={{background:'var(--gray-50)'}}>
                            <th style={{padding:'6px 12px',textAlign:'left',fontWeight:600,color:'var(--gray-500)'}}>Ingrediente</th>
                            <th style={{padding:'6px 10px',textAlign:'right',fontWeight:600,color:'var(--gray-500)'}}>Qtd/receita</th>
                            <th style={{padding:'6px 10px',textAlign:'right',fontWeight:600,color:'var(--gray-500)'}}>Preço/un</th>
                            <th style={{padding:'6px 10px',textAlign:'right',fontWeight:600,color:'var(--purple)'}}>Custo</th>
                            <th style={{padding:'6px 10px',textAlign:'right',fontWeight:600,color:'var(--gray-500)'}}>% do total</th>
                            <th style={{padding:'6px 10px',textAlign:'center',fontWeight:600,color:'var(--gray-500)'}}>MP</th>
                          </tr>
                        </thead>
                        <tbody>
                          {d.ings.map((ing,ii) => {
                            const pct = d.custoReceita > 0 ? (ing.custo/d.custoReceita*100) : 0
                            return (
                              <tr key={ii} style={{borderTop:'1px solid var(--gray-100)',background:ii%2===0?'#fff':'#f8f5ff'}}>
                                <td style={{padding:'6px 12px',fontWeight:600}}>{ing.nome}</td>
                                <td style={{padding:'6px 10px',textAlign:'right',color:'var(--gray-500)'}}>
                                  {Number(ing.qtd).toLocaleString('pt-BR',{maximumFractionDigits:2})} {ing.unidade}
                                </td>
                                <td style={{padding:'6px 10px',textAlign:'right',color:'var(--gray-500)'}}>
                                  {ing.isSubPrep
                                    ? <span style={{color:'var(--purple)',fontStyle:'italic',fontSize:11}}>🧪 {ing.subPrepNome}</span>
                                    : ing.custo_unitario > 0 ? `${fmtR(ing.custo_unitario)}/${ing.unidade}` : <span style={{color:'var(--warning)'}}>sem preço</span>
                                  }
                                </td>
                                <td style={{padding:'6px 10px',textAlign:'right',fontWeight:700,color:ing.custo>0?'var(--purple)':'var(--gray-300)'}}>
                                  {ing.custo > 0 ? fmtR(ing.custo) : '—'}
                                </td>
                                <td style={{padding:'6px 10px',textAlign:'right'}}>
                                  {pct > 0 && (
                                    <div style={{display:'flex',alignItems:'center',gap:6,justifyContent:'flex-end'}}>
                                      <div style={{width:40,height:6,background:'var(--gray-100)',borderRadius:3}}>
                                        <div style={{height:'100%',width:`${Math.min(100,pct)}%`,background:'var(--purple)',borderRadius:3}}/>
                                      </div>
                                      <span style={{fontSize:11,color:'var(--gray-500)',minWidth:32,textAlign:'right'}}>{pct.toFixed(0)}%</span>
                                    </div>
                                  )}
                                </td>
                                <td style={{padding:'6px 10px',textAlign:'center',fontSize:12}}>
                                  {ing.temMP ? <span style={{color:'var(--ok)'}}>✓</span> : <span style={{color:'var(--warning)'}}>—</span>}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                        <tfoot>
                          <tr style={{borderTop:'2px solid var(--gray-200)',background:'var(--purple-pale)'}}>
                            <td colSpan={3} style={{padding:'8px 12px',fontWeight:800}}>Total da receita</td>
                            <td style={{padding:'8px 10px',textAlign:'right',fontWeight:800,color:'var(--purple)',fontSize:14}}>{fmtR(d.custoReceita)}</td>
                            <td style={{padding:'8px 10px',textAlign:'right',fontSize:11,color:'var(--gray-500)'}}>
                              {fmtR(d.custoG)}/{d.prep.unidade_rendimento} líquido
                            </td>
                            <td/>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

// ── Overhead Mensal ───────────────────────────────────────────────────────────
export function OverheadMensal() {
  const [itens, setItens] = useState([])
  const [rotulos, setRotulos] = useState([])
  const [producao, setProducao] = useState([])
  const [loading, setLoading] = useState(true)
  const [mes, setMes] = useState(new Date().toISOString().slice(0,7))

  async function load() {
    setLoading(true)
    const mesIni = mes + '-01'
    const mesFim = new Date(mes.slice(0,4), mes.slice(5,7), 0).toISOString().slice(0,10)

    const [{ data: overheadData }, { data: rotulosData }, { data: prodData }] = await Promise.all([
      supabase.from('overhead_producao').select('*').eq('ativo',true).order('categoria').order('ordem'),
      supabase.from('embalagens').select('id,equivalencia_overhead').eq('tipo','rotulo').eq('ativo',true),
      supabase.from('producao_diaria')
        .select('quantidade, embalagem_id')
        .gte('data_producao', mesIni)
        .lte('data_producao', mesFim)
        .not('registrado_por', 'ilike', '%(auto-embalagem)%'),
    ])

    // Mapa de equivalência
    const equivMap = {}
    for (const r of (rotulosData||[])) equivMap[r.id] = parseFloat(r.equivalencia_overhead)||1
    const rotuloIds = new Set(Object.keys(equivMap))

    // Volume do mês (só rótulos, com equivalência)
    const volumeMes = (prodData||[]).reduce((s,r) => {
      if (!rotuloIds.has(r.embalagem_id)) return s
      return s + (parseFloat(r.quantidade)||0) * (equivMap[r.embalagem_id]||1)
    }, 0)

    setItens(overheadData||[])
    setRotulos(rotulosData||[])
    setProducao(prodData||[])
    setLoading(false)

    return { volumeMes, overheadData }
  }

  const [volumeMes, setVolumeMes] = useState(0)

  useEffect(() => {
    async function run() {
      setLoading(true)
      const mesIni = mes + '-01'
      const mesFim = new Date(mes.slice(0,4), mes.slice(5,7), 0).toISOString().slice(0,10)

      const [{ data: overheadData }, { data: rotulosData }, { data: prodData }] = await Promise.all([
        supabase.from('overhead_producao').select('*').eq('ativo',true).order('categoria').order('ordem'),
        supabase.from('embalagens').select('id,equivalencia_overhead').eq('tipo','rotulo').eq('ativo',true),
        supabase.from('producao_diaria')
          .select('quantidade, embalagem_id')
          .gte('data_producao', mesIni)
          .lte('data_producao', mesFim)
          .not('registrado_por', 'ilike', '%(auto-embalagem)%'),
      ])

      const equivMap = {}
      for (const r of (rotulosData||[])) equivMap[r.id] = parseFloat(r.equivalencia_overhead)||1
      const rotuloIds = new Set(Object.keys(equivMap))

      const vol = (prodData||[]).reduce((s,r) => {
        if (!rotuloIds.has(r.embalagem_id)) return s
        return s + (parseFloat(r.quantidade)||0) * (equivMap[r.embalagem_id]||1)
      }, 0)

      setItens(overheadData||[])
      setVolumeMes(vol)
      setLoading(false)
    }
    run()
  }, [mes])

  const totalOverhead = itens.reduce((s,it) => s + (parseFloat(it.valor_mensal)||0), 0)
  const overheadPorUn = volumeMes > 0 ? totalOverhead / volumeMes : 0

  // Agrupa por categoria
  const porCat = {}
  for (const it of itens) {
    if (!porCat[it.categoria]) porCat[it.categoria] = []
    porCat[it.categoria].push(it)
  }

  const labelMes = new Date(mes + '-15').toLocaleDateString('pt-BR', { month:'long', year:'numeric' })

  return (
    <div style={{display:'flex',flexDirection:'column',gap:12}}>
      {/* Filtro mês */}
      <div className="card" style={{padding:'12px 20px',display:'flex',gap:12,alignItems:'center'}}>
        <div style={{fontWeight:800,fontSize:15}}>🏭 Análise de Overhead Mensal</div>
        <div style={{flex:1}}/>
        <input type="month" className="form-input" value={mes}
          onChange={e=>setMes(e.target.value)} style={{width:180,fontSize:13}}/>
      </div>

      {/* KPIs */}
      <div style={{display:'grid',gridTemplateColumns:'repeat(4,1fr)',gap:12}}>
        {[
          { label:'Total overhead/mês', valor: fmtR(totalOverhead), sub:'cadastrado em Admin → Overhead', cor:'var(--purple)' },
          { label:'Volume produzido', valor: `${Math.round(volumeMes).toLocaleString('pt-BR')} un`, sub:'equivalentes no mês', cor:'var(--gray-700)' },
          { label:'Overhead/unidade', valor: volumeMes>0 ? fmtR(overheadPorUn) : '—', sub:'custo de produção por unidade equiv.', cor:'var(--ok)' },
          { label:'% sobre faturamento', valor: '—', sub:'configure preço médio para calcular', cor:'var(--gray-400)' },
        ].map(k=>(
          <div key={k.label} className="card card-pad" style={{textAlign:'center'}}>
            <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase',letterSpacing:'.04em'}}>{k.label}</div>
            <div style={{fontSize:18,fontWeight:800,color:k.cor,margin:'4px 0'}}>{k.valor}</div>
            <div style={{fontSize:10,color:'var(--gray-400)'}}>{k.sub}</div>
          </div>
        ))}
      </div>

      {/* Detalhamento por categoria */}
      {loading ? <div className="loading"><RefreshCw size={14} className="spin"/></div> : (
        <div className="card">
          <div style={{padding:'12px 20px',borderBottom:'1px solid var(--gray-200)',fontWeight:800,fontSize:14,color:'var(--purple)',textTransform:'capitalize'}}>
            {labelMes}
          </div>
          {Object.entries(porCat).map(([cat, catItens]) => {
            const totalCat = catItens.reduce((s,it)=>s+(parseFloat(it.valor_mensal)||0),0)
            const pctTotal = totalOverhead > 0 ? totalCat/totalOverhead*100 : 0
            return (
              <div key={cat}>
                {/* Header categoria */}
                <div style={{padding:'8px 20px',background:'var(--gray-50)',borderTop:'1px solid var(--gray-200)',
                  display:'flex',justifyContent:'space-between',alignItems:'center'}}>
                  <div style={{fontWeight:800,fontSize:12,color:'var(--gray-600)',textTransform:'uppercase',letterSpacing:'.05em'}}>{cat}</div>
                  <div style={{display:'flex',gap:16,alignItems:'center'}}>
                    <div style={{fontSize:11,color:'var(--gray-400)'}}>
                      {pctTotal.toFixed(1)}% do total
                    </div>
                    <div style={{fontWeight:800,fontSize:13,color:'var(--purple)'}}>
                      {fmtR(totalCat)}
                    </div>
                  </div>
                </div>
                {/* Barra proporcional */}
                <div style={{height:3,background:'var(--gray-100)',margin:'0 20px'}}>
                  <div style={{height:'100%',width:`${pctTotal}%`,background:'var(--purple)',borderRadius:2}}/>
                </div>
                {/* Itens */}
                {catItens.map((it,i) => {
                  const pctIt = totalOverhead > 0 ? (parseFloat(it.valor_mensal)||0)/totalOverhead*100 : 0
                  const overheadIt = volumeMes > 0 ? (parseFloat(it.valor_mensal)||0)/volumeMes : 0
                  return (
                    <div key={it.id} style={{
                      padding:'9px 20px 9px 32px',
                      borderTop:'1px solid var(--gray-100)',
                      display:'grid',
                      gridTemplateColumns:'1fr 100px 100px 80px',
                      gap:12, alignItems:'center',
                      background:i%2===0?'#fff':'#fafafa',
                    }}>
                      <div style={{fontWeight:600,fontSize:13}}>{it.descricao}</div>
                      <div style={{textAlign:'right',fontWeight:700,color:'var(--purple)'}}>
                        {fmtR(parseFloat(it.valor_mensal)||0)}
                      </div>
                      <div style={{textAlign:'right',fontSize:12,color:'var(--gray-500)'}}>
                        {volumeMes>0 ? `${fmtR(overheadIt)}/un` : '—'}
                      </div>
                      <div style={{textAlign:'right',fontSize:11,color:'var(--gray-400)'}}>
                        {pctIt.toFixed(1)}%
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          })}

          {/* Total geral */}
          <div style={{padding:'12px 20px',borderTop:'2px solid var(--gray-200)',background:'var(--purple)',
            display:'grid',gridTemplateColumns:'1fr 100px 100px 80px',gap:12,alignItems:'center'}}>
            <div style={{fontWeight:800,color:'#fff',fontSize:14}}>Total Overhead</div>
            <div style={{textAlign:'right',fontWeight:800,color:'var(--gold)',fontSize:16}}>{fmtR(totalOverhead)}</div>
            <div style={{textAlign:'right',fontWeight:700,color:'rgba(255,255,255,.8)',fontSize:13}}>
              {volumeMes>0 ? `${fmtR(overheadPorUn)}/un` : '—'}
            </div>
            <div style={{textAlign:'right',color:'rgba(255,255,255,.6)',fontSize:11}}>100%</div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Histórico de Consumo ──────────────────────────────────────────────────────
export function HistoricoConsumo() {
  const [consumos, setConsumos] = useState([])
  const [mps, setMps] = useState([])
  const [loading, setLoading] = useState(true)
  const [mes, setMes] = useState(new Date().toISOString().slice(0,7))
  const [mpFiltro, setMpFiltro] = useState('todas')
  const [visao, setVisao] = useState('insumo') // 'insumo' | 'produto'

  async function load() {
    setLoading(true)
    const ini = mes + '-01'
    const fim = new Date(mes.slice(0,4), mes.slice(5,7), 0).toISOString().slice(0,10)
    const [{ data: consumosData }, { data: mpsData }] = await Promise.all([
      supabase.from('mp_consumos')
        .select('*, materias_primas(nome, unidade, categoria)')
        .gte('data_consumo', ini)
        .lte('data_consumo', fim)
        .order('data_consumo', { ascending: false })
        .order('criado_em', { ascending: false })
        .limit(3000),
      supabase.from('materias_primas').select('id,nome,unidade,categoria').eq('ativo',true).order('categoria').order('nome'),
    ])
    setConsumos(consumosData||[])
    setMps(mpsData||[])
    setLoading(false)
  }

  useEffect(() => { load() }, [mes])

  const filtrados = consumos.filter(c =>
    mpFiltro === 'todas' || c.materia_prima_id === mpFiltro
  )

  // Agrupa por MP para resumo
  const porMP = {}
  for (const c of filtrados) {
    const id = c.materia_prima_id
    if (!porMP[id]) porMP[id] = { nome: c.materias_primas?.nome, unidade: c.materias_primas?.unidade, total: 0, registros: 0 }
    porMP[id].total += parseFloat(c.quantidade)||0
    porMP[id].registros++
  }
  const resumo = Object.values(porMP).sort((a,b) => b.total - a.total)
  const totalRegistros = filtrados.length

  return (
    <div style={{display:'flex',flexDirection:'column',gap:12}}>
      {/* Filtros */}
      <div className="card" style={{padding:'12px 20px',display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
        <div style={{fontWeight:800,fontSize:15}}>📉 Histórico de Consumo</div>
        <div style={{display:'flex',gap:4,marginLeft:12}}>
          <button className={`btn btn-sm ${visao==='insumo'?'btn-primary':'btn-ghost'}`} onClick={()=>setVisao('insumo')}>
            🧂 Por insumo
          </button>
          <button className={`btn btn-sm ${visao==='produto'?'btn-primary':'btn-ghost'}`} onClick={()=>setVisao('produto')}>
            📦 Por produto
          </button>
        </div>
        <div style={{flex:1}}/>
        <select className="form-input" value={mpFiltro} onChange={e=>setMpFiltro(e.target.value)} style={{width:220,fontSize:13}}>
          <option value="todas">Todos os insumos</option>
          {mps.map(m=><option key={m.id} value={m.id}>{m.nome} ({m.unidade})</option>)}
        </select>
        <input type="month" className="form-input" value={mes} onChange={e=>setMes(e.target.value)} style={{width:160,fontSize:13}}/>
        <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={13}/></button>
      </div>

      {loading ? <div className="loading"><RefreshCw size={14} className="spin"/></div> : (
        <>
          {/* Visão POR PRODUTO */}
          {visao === 'produto' && (() => {
            const comSku = filtrados.filter(c => c.sku_produto)
            const semSku = filtrados.filter(c => !c.sku_produto)
            const porProduto = {}
            for (const c of comSku) {
              const k = c.sku_produto
              if (!porProduto[k]) porProduto[k] = { sku:k, desc:c.descricao, qtdProd:0, mps:{}, datas:new Set() }
              porProduto[k].datas.add(c.data_consumo)
              const mpNome = c.materias_primas?.nome || '—'
              if (!porProduto[k].mps[mpNome]) porProduto[k].mps[mpNome] = { qtd:0, unidade:c.materias_primas?.unidade }
              porProduto[k].mps[mpNome].qtd += parseFloat(c.quantidade)||0
            }
            // Quantidade produzida: maior valor por data (evita somar duplicado do mesmo lote)
            for (const c of comSku) {
              const k = c.sku_produto
              porProduto[k].qtdProd += 0 // preenchido abaixo
            }
            const porProdData = {}
            for (const c of comSku) {
              const key = c.sku_produto + '|' + c.data_consumo
              porProdData[key] = Math.max(porProdData[key]||0, parseFloat(c.quantidade_produzida)||0)
            }
            for (const [key, q] of Object.entries(porProdData)) {
              const sku = key.split('|')[0]
              if (porProduto[sku]) porProduto[sku].qtdProd += q
            }
            const lista = Object.values(porProduto).sort((a,b)=>b.qtdProd-a.qtdProd)

            return (
              <>
                {semSku.length > 0 && (
                  <div style={{padding:'10px 14px',background:'#fff8f0',borderRadius:8,border:'1px solid var(--warning)',fontSize:12,color:'var(--gray-600)'}}>
                    ⚠️ {semSku.length} lançamento(s) sem produto identificado — são anteriores à rastreabilidade granular
                    (ativada em 20/08) ou compensações manuais. Aparecem só na visão por insumo.
                  </div>
                )}
                {lista.length === 0 ? (
                  <div className="card" style={{padding:32,textAlign:'center',color:'var(--gray-300)'}}>
                    Nenhum consumo com produto identificado neste mês.
                  </div>
                ) : lista.map(p => (
                  <div key={p.sku} className="card">
                    <div style={{padding:'10px 20px',borderBottom:'1px solid var(--gray-200)',
                      display:'flex',justifyContent:'space-between',alignItems:'center',background:'var(--purple-pale)'}}>
                      <div>
                        <div style={{fontWeight:800,fontSize:13,color:'var(--purple)'}}>{p.sku}</div>
                        <div style={{fontSize:11,color:'var(--gray-400)'}}>
                          {p.qtdProd.toLocaleString('pt-BR')} un produzidas · {p.datas.size} dia(s) · {Object.keys(p.mps).length} insumos
                        </div>
                      </div>
                    </div>
                    <table style={{width:'100%',borderCollapse:'collapse',fontSize:12}}>
                      <tbody>
                        {Object.entries(p.mps).sort((a,b)=>b[1].qtd-a[1].qtd).map(([nome,v],i)=>(
                          <tr key={nome} style={{borderTop:'1px solid var(--gray-100)',background:i%2===0?'#fff':'#fafafa'}}>
                            <td style={{padding:'6px 20px'}}>{nome}</td>
                            <td style={{padding:'6px 20px',textAlign:'right',fontWeight:700,color:'var(--danger)',width:160}}>
                              {v.qtd>=1000?`${(v.qtd/1000).toFixed(2)} kg`:`${v.qtd.toFixed(1)} ${v.unidade||''}`}
                            </td>
                            <td style={{padding:'6px 20px',textAlign:'right',color:'var(--gray-400)',width:120}}>
                              {p.qtdProd>0?`${(v.qtd/p.qtdProd).toFixed(2)} ${v.unidade||''}/un`:'—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </>
            )
          })()}

          {/* Resumo por MP */}
          {visao === 'insumo' && resumo.length > 0 && (
            <div className="card">
              <div style={{padding:'10px 20px',borderBottom:'1px solid var(--gray-200)',fontWeight:700,fontSize:13}}>
                Resumo por insumo — {totalRegistros} lançamentos
              </div>
              <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                <thead>
                  <tr style={{background:'var(--gray-50)',borderBottom:'1px solid var(--gray-200)'}}>
                    <th style={{padding:'8px 14px',textAlign:'left'}}>Insumo</th>
                    <th style={{padding:'8px 10px',textAlign:'right'}}>Total consumido</th>
                    <th style={{padding:'8px 10px',textAlign:'center'}}>Lançamentos</th>
                  </tr>
                </thead>
                <tbody>
                  {resumo.map((r,i)=>(
                    <tr key={i} style={{borderTop:'1px solid var(--gray-100)',background:i%2===0?'#fff':'#fafafa'}}>
                      <td style={{padding:'8px 14px',fontWeight:600}}>{r.nome}</td>
                      <td style={{padding:'8px 10px',textAlign:'right',fontWeight:700,color:'var(--purple)'}}>
                        {r.total>=1000?`${(r.total/1000).toFixed(2)} kg`:`${r.total.toFixed(1)} ${r.unidade}`}
                      </td>
                      <td style={{padding:'8px 10px',textAlign:'center',color:'var(--gray-500)'}}>{r.registros}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Lançamentos detalhados */}
          {visao === 'insumo' && (
          <div className="card">
            <div style={{padding:'10px 20px',borderBottom:'1px solid var(--gray-200)',fontWeight:700,fontSize:13}}>
              Lançamentos detalhados
            </div>
            {filtrados.length === 0 ? (
              <div style={{padding:32,textAlign:'center',color:'var(--gray-300)'}}>
                {consumos.length === 0
                  ? 'Nenhum consumo registrado neste mês — ative a baixa automática em Admin → Sistema'
                  : 'Nenhum resultado para o filtro'}
              </div>
            ) : (
              <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                <thead>
                  <tr style={{background:'var(--gray-50)',borderBottom:'1px solid var(--gray-200)'}}>
                    <th style={{padding:'8px 14px',textAlign:'left'}}>Data</th>
                    <th style={{padding:'8px 14px',textAlign:'left'}}>Insumo</th>
                    <th style={{padding:'8px 10px',textAlign:'right'}}>Qtd consumida</th>
                    <th style={{padding:'8px 10px',textAlign:'left'}}>Origem</th>
                    <th style={{padding:'8px 14px',textAlign:'left'}}>Descrição</th>
                  </tr>
                </thead>
                <tbody>
                  {filtrados.map((c,i)=>(
                    <tr key={c.id} style={{borderTop:'1px solid var(--gray-100)',background:i%2===0?'#fff':'#fafafa'}}>
                      <td style={{padding:'8px 14px',color:'var(--gray-500)',fontSize:12}}>
                        {new Date(c.data_consumo+'T12:00:00').toLocaleDateString('pt-BR')}
                      </td>
                      <td style={{padding:'8px 14px',fontWeight:600}}>
                        {c.materias_primas?.nome}
                        <div style={{fontSize:10,color:'var(--gray-400)'}}>{c.materias_primas?.categoria}</div>
                      </td>
                      <td style={{padding:'8px 10px',textAlign:'right',fontWeight:700,color:'var(--danger)'}}>
                        -{parseFloat(c.quantidade)>=1000
                          ?`${(parseFloat(c.quantidade)/1000).toFixed(2)} kg`
                          :`${parseFloat(c.quantidade).toFixed(1)} ${c.materias_primas?.unidade}`}
                      </td>
                      <td style={{padding:'8px 10px'}}>
                        <span style={{
                          fontSize:11,padding:'2px 8px',borderRadius:10,fontWeight:700,
                          background: c.origem==='producao'?'var(--purple-pale)':'var(--gray-100)',
                          color: c.origem==='producao'?'var(--purple)':'var(--gray-500)',
                        }}>
                          {c.origem==='producao'?'🏭 Produção':c.origem==='manual'?'✏️ Manual':'🔧 Ajuste'}
                        </span>
                      </td>
                      <td style={{padding:'8px 14px',fontSize:12,color:'var(--gray-400)'}}>{c.descricao||'—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          )}
        </>
      )}
    </div>
  )
}


// ── Conferência de Matéria-Prima ──────────────────────────────────────────────
export function ConferenciaMP() {
  const [mps, setMps] = useState([])
  const [contagens, setContagens] = useState({})
  const [responsavel, setResponsavel] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [historico, setHistorico] = useState([])
  const [aba, setAba] = useState('conferir')
  const [catFiltro, setCatFiltro] = useState('todas')
  const [editando, setEditando] = useState(null)
  const [editQtd, setEditQtd] = useState('')
  const [dataFiltro, setDataFiltro] = useState('todas')
  const [ord, setOrd] = useState({ campo: 'data', dir: 'desc' })
  const bloqueio = useBloqueioConferencia() // fechamento da semana/mês exige a produção lançada

  // Clicar no mesmo campo inverte; em outro, começa decrescente
  const ordenarPor = campo => setOrd(o =>
    o.campo === campo ? { campo, dir: o.dir === 'asc' ? 'desc' : 'asc' } : { campo, dir: 'desc' })

  const [modo, setModo] = useState(null) // 'semana' (só os principais) | 'mes' (todos)

  async function load() {
    setLoading(true)
    const sel = 'id,nome,unidade,categoria,estoque_atual,custo_unitario'
    let { data, error } = await supabase.from('materias_primas').select(sel + ',contagem_semanal')
      .eq('ativo', true).order('categoria').order('nome')
    if (error) ({ data } = await supabase.from('materias_primas').select(sel)   // antes do estoque_embalagem.sql
      .eq('ativo', true).order('categoria').order('nome'))
    // mercadoria para revenda (Wafer) tem contagem própria: Estoque › Conferência › Revenda
    data = (data||[]).filter(m => m.categoria !== 'Mercadoria para revenda')
    setMps(data)
    setModo(m => m || modoContagemInicial((data||[]).some(x => x.contagem_semanal)))
    setLoading(false)
  }

  async function alternarSemanal(m) {
    try {
      await marcarContagemSemanal('materias_primas', m.id, !m.contagem_semanal)
      setMps(p => p.map(x => x.id === m.id ? { ...x, contagem_semanal: !m.contagem_semanal } : x))
    } catch (e) { alert(e.message) }
  }

  async function loadHistorico() {
    const { data } = await supabase.from('conferencia_mp')
      .select('*, materias_primas(nome,unidade,categoria)')
      .order('criado_em', { ascending: false })
      .limit(200)
    setHistorico(data||[])
  }

  useEffect(() => { load(); loadHistorico() }, [])

  async function confirmar() {
    const lancados = mps.filter(m => contagens[m.id] !== undefined && contagens[m.id] !== '')
    if (!lancados.length) { alert('Nenhuma contagem lançada.'); return }
    const faltam = await faltamNoFechamento('conferencia_mp', 'materia_prima_id', mps, new Set(lancados.map(m => m.id)))
    if (faltam.length) { alert(avisoFaltamNoFechamento(faltam)); return }
    if (!(await podeLancarConferencia())) { bloqueio.recarregar(); return }
    setSaving(true)
    const hoje = new Date().toISOString().slice(0,10)

    for (const mp of lancados) {
      const contado = parseFloat(contagens[mp.id])
      const sistema = parseFloat(mp.estoque_atual)||0

      const { error } = await supabase.from('conferencia_mp').insert({
        materia_prima_id: mp.id,
        data_conferencia: hoje,
        estoque_sistema: sistema,
        estoque_contado: contado,
        custo_unitario: parseFloat(mp.custo_unitario)||0,
        responsavel: responsavel || null,
        observacao: `Conferência física — sistema: ${sistema}, contado: ${contado}`,
      })
      if (error) { console.error('Erro conferência MP:', error); continue }

      await supabase.from('materias_primas')
        .update({ estoque_atual: contado, atualizado_em: new Date().toISOString() })
        .eq('id', mp.id)
    }

    setSaving(false)
    setContagens({})
    await load()
    await loadHistorico()
    setAba('historico')
  }

  async function excluir(c) {
    if (await mesFechado(c.data_conferencia)) { alert(avisoContagemFechada(c.data_conferencia)); return }
    if (!window.confirm(`Excluir conferência de ${c.materias_primas?.nome}?\n\nO estoque voltará para ${fmt(c.estoque_sistema,1)} ${c.materias_primas?.unidade}.`)) return
    await supabase.from('materias_primas')
      .update({ estoque_atual: c.estoque_sistema, atualizado_em: new Date().toISOString() })
      .eq('id', c.materia_prima_id)
    await supabase.from('conferencia_mp').delete().eq('id', c.id)
    await load(); await loadHistorico()
  }

  async function salvarEdicao() {
    if (!editando || editQtd === '') return
    if (await mesFechado(editando.data_conferencia)) { alert(avisoContagemFechada(editando.data_conferencia)); return }
    const nova = parseFloat(editQtd)
    await supabase.from('conferencia_mp').update({ estoque_contado: nova }).eq('id', editando.id)
    await supabase.from('materias_primas')
      .update({ estoque_atual: nova, atualizado_em: new Date().toISOString() })
      .eq('id', editando.materia_prima_id)
    setEditando(null); setEditQtd('')
    await load(); await loadHistorico()
  }

  // Histórico: filtro por data e peso de cada insumo no valor contado
  const datasConferencia = [...new Set(historico.map(h => h.data_conferencia))].sort().reverse()
  const histFiltrado = dataFiltro === 'todas' ? historico
    : historico.filter(h => h.data_conferencia === dataFiltro)
  const valorContadoDe = h => (parseFloat(h.estoque_contado)||0) * (parseFloat(h.custo_unitario)||0)
  const totalContado = histFiltrado.reduce((s,h) => s + valorContadoDe(h), 0)

  const CAMPOS_ORD = {
    data:        h => h.data_conferencia,
    nome:        h => (h.materias_primas?.nome || '').toLowerCase(),
    sistema:     h => parseFloat(h.estoque_sistema)||0,
    contado:     h => parseFloat(h.estoque_contado)||0,
    diferenca:   h => (parseFloat(h.estoque_contado)||0) - (parseFloat(h.estoque_sistema)||0),
    impacto:     h => ((parseFloat(h.estoque_contado)||0) - (parseFloat(h.estoque_sistema)||0)) * (parseFloat(h.custo_unitario)||0),
    valor:       h => valorContadoDe(h),
    responsavel: h => (h.responsavel || '').toLowerCase(),
  }
  const histOrdenado = [...histFiltrado].sort((a, b) => {
    const f = CAMPOS_ORD[ord.campo] || CAMPOS_ORD.data
    const va = f(a), vb = f(b)
    const cmp = typeof va === 'string' ? va.localeCompare(vb) : va - vb
    return ord.dir === 'asc' ? cmp : -cmp
  })

  // Cabeçalho clicável com indicador de direção
  const Th = ({ campo, children, alinha = 'left', largura }) => (
    <th onClick={() => ordenarPor(campo)} title="Clique para ordenar"
      style={{ padding: alinha === 'left' ? '9px 14px' : '9px 10px', textAlign: alinha,
        width: largura, cursor: 'pointer', userSelect: 'none',
        color: ord.campo === campo ? 'var(--purple)' : undefined }}>
      {children}
      <span style={{ marginLeft: 4, opacity: ord.campo === campo ? 1 : .25, fontSize: 10 }}>
        {ord.campo === campo ? (ord.dir === 'asc' ? '↑' : '↓') : '↕'}
      </span>
    </th>
  )

  const cats = ['todas', ...new Set(mps.map(m => m.categoria).filter(Boolean))]
  const filtradas = mps.filter(m => (catFiltro === 'todas' || m.categoria === catFiltro) && (modo !== 'semana' || m.contagem_semanal))
  const lancados = mps.filter(m => contagens[m.id] !== undefined && contagens[m.id] !== '')
  const comDiferenca = lancados.filter(m => parseFloat(contagens[m.id]) !== (parseFloat(m.estoque_atual)||0))
  const impactoFinanceiro = lancados.reduce((s,m) => {
    const diff = parseFloat(contagens[m.id]) - (parseFloat(m.estoque_atual)||0)
    return s + diff * (parseFloat(m.custo_unitario)||0)
  }, 0)

  return (
    <div style={{display:'flex',flexDirection:'column',gap:12}}>
      <div style={{display:'flex',gap:6}}>
        <button className={`btn btn-sm ${aba==='conferir'?'btn-primary':'btn-ghost'}`} onClick={()=>setAba('conferir')}>
          🔍 Conferir estoque
        </button>
        <button className={`btn btn-sm ${aba==='historico'?'btn-primary':'btn-ghost'}`} onClick={()=>setAba('historico')}>
          📋 Histórico
        </button>
      </div>

      {aba === 'conferir' && (
        <>
          <AvisoProducaoPendente bloqueio={bloqueio} />
          <div className="card card-pad" style={{display:'flex',gap:12,alignItems:'center',flexWrap:'wrap'}}>
            <div>
              <div style={{fontWeight:800,fontSize:14}}>🔍 Conferência de Matéria-Prima</div>
              <div style={{fontSize:12,color:'var(--gray-400)',marginTop:2}}>
                Digite a contagem física. Só os itens preenchidos serão ajustados.
              </div>
            </div>
            <div style={{flex:1}}/>
            <select className="form-input" value={catFiltro} onChange={e=>setCatFiltro(e.target.value)} style={{width:180,fontSize:13}}>
              {cats.map(c=><option key={c} value={c}>{c==='todas'?'Todas as categorias':c}</option>)}
            </select>
            <input className="form-input" placeholder="Responsável" value={responsavel}
              onChange={e=>setResponsavel(e.target.value)} style={{width:180,fontSize:13}}/>
            <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={13}/></button>
          </div>
          <BarraContagem modo={modo} onModo={setModo} principais={mps.filter(m => m.contagem_semanal).length} total={mps.length} />

          {lancados.length > 0 && (
            <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:12}}>
              {[
                {label:'Itens conferidos',valor:lancados.length,cor:'var(--purple)'},
                {label:'Com divergência',valor:comDiferenca.length,cor:comDiferenca.length>0?'var(--danger)':'var(--ok)'},
                {label:'Impacto financeiro',valor:`${impactoFinanceiro>=0?'+':'−'}${fmtR(Math.abs(impactoFinanceiro))}`,
                  cor:Math.abs(impactoFinanceiro)<1?'var(--ok)':impactoFinanceiro<0?'var(--danger)':'var(--warning)'},
              ].map(k=>(
                <div key={k.label} className="card card-pad" style={{textAlign:'center'}}>
                  <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>{k.label}</div>
                  <div style={{fontSize:20,fontWeight:800,color:k.cor,margin:'4px 0'}}>{k.valor}</div>
                </div>
              ))}
            </div>
          )}

          {loading ? <div className="loading"><RefreshCw size={14} className="spin"/></div> : (
            <div className="card">
              {[...new Set(filtradas.map(m=>m.categoria))].map(cat => (
                <div key={cat}>
                  <div style={{padding:'8px 20px',background:'var(--gray-50)',borderTop:'1px solid var(--gray-200)',
                    fontWeight:800,fontSize:12,color:'var(--gray-600)',textTransform:'uppercase',letterSpacing:'.05em'}}>
                    {cat}
                  </div>
                  {filtradas.filter(m=>m.categoria===cat).map((m,i) => {
                    const contado = contagens[m.id]
                    const tem = contado !== undefined && contado !== ''
                    const sistema = parseFloat(m.estoque_atual)||0
                    const diff = tem ? parseFloat(contado) - sistema : null
                    const diverge = diff !== null && Math.abs(diff) > 0.001
                    const impacto = diff !== null ? diff * (parseFloat(m.custo_unitario)||0) : null
                    return (
                      <div key={m.id} style={{
                        padding:'10px 20px',
                        display:'grid',gridTemplateColumns:'1fr 120px 130px 150px',
                        gap:12,alignItems:'center',
                        borderTop:'1px solid var(--gray-100)',
                        background: diverge?'#fff5f5':tem?'#f0faf0':i%2===0?'#fff':'#fafafa',
                      }}>
                        <div>
                          <div style={{fontWeight:600,fontSize:13}}><Estrela ativo={m.contagem_semanal} onClick={() => alternarSemanal(m)} />{m.nome}</div>
                          <div style={{fontSize:11,color:'var(--gray-400)'}}>
                            {fmtR(parseFloat(m.custo_unitario)||0)}/{m.unidade}
                          </div>
                        </div>
                        <div style={{textAlign:'right'}}>
                          <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>Sistema</div>
                          <div style={{fontWeight:700,fontSize:14}}>{fmt(sistema,1)} {m.unidade}</div>
                        </div>
                        <div>
                          <input type="number" step={0.001} min={0}
                            value={contagens[m.id]||''}
                            onChange={ev=>setContagens(p=>({...p,[m.id]:ev.target.value}))}
                            placeholder={`Contagem (${m.unidade})`}
                            style={{
                              width:'100%',padding:'6px 10px',fontSize:13,textAlign:'right',
                              border:`1.5px solid ${diverge?'var(--danger)':tem?'var(--ok)':'var(--gray-200)'}`,
                              borderRadius:6,outline:'none',
                              background:diverge?'#fff0f0':tem?'#f0faf0':'#fff',
                            }}/>
                        </div>
                        <div style={{textAlign:'right'}}>
                          {diff !== null && (
                            <>
                              <div style={{fontWeight:800,fontSize:13,
                                color:diff>0?'var(--ok)':diff<0?'var(--danger)':'var(--gray-400)'}}>
                                {diff>0?'+':''}{fmt(diff,1)} {m.unidade}
                                {!diverge && ' ✓'}
                              </div>
                              {diverge && (
                                <div style={{fontSize:11,color:'var(--gray-500)'}}>
                                  {impacto>=0?'+':'−'}{fmtR(Math.abs(impacto))}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          )}

          {lancados.length > 0 && (
            <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
              <button className="btn btn-ghost" onClick={()=>setContagens({})}>Limpar</button>
              <button className="btn btn-primary" onClick={confirmar} disabled={saving || bloqueio.bloqueado}
                title={bloqueio.bloqueado ? 'Falta lançar a produção de dias da semana/mês' : undefined}>
                {saving ? <><RefreshCw size={14} className="spin"/> Salvando...</>
                        : <>✓ Confirmar e ajustar estoque ({lancados.length} itens)</>}
              </button>
            </div>
          )}
        </>
      )}

      {aba === 'historico' && (
        <>
          {editando && (
            <div className="modal-overlay" onClick={e=>e.target===e.currentTarget&&setEditando(null)}>
              <div className="modal" style={{maxWidth:400}}>
                <div className="modal-header">
                  <div>
                    <div className="modal-title">✏️ Editar Contagem</div>
                    <div style={{fontSize:12,color:'var(--gray-400)',marginTop:2}}>{editando.materias_primas?.nome}</div>
                  </div>
                  <button className="btn btn-ghost btn-sm" onClick={()=>setEditando(null)}>✕</button>
                </div>
                <div className="modal-body">
                  <div style={{display:'flex',gap:16,marginBottom:16,padding:'10px 14px',background:'var(--purple-pale)',borderRadius:8,fontSize:13}}>
                    <div>
                      <div style={{fontSize:11,color:'var(--gray-400)'}}>Sistema na época</div>
                      <div style={{fontWeight:700}}>{fmt(editando.estoque_sistema,1)}</div>
                    </div>
                    <div>
                      <div style={{fontSize:11,color:'var(--gray-400)'}}>Contado</div>
                      <div style={{fontWeight:700}}>{fmt(editando.estoque_contado,1)}</div>
                    </div>
                  </div>
                  <div className="form-group">
                    <label className="form-label">Nova contagem ({editando.materias_primas?.unidade})</label>
                    <input type="number" step={0.001} min={0} className="form-input" value={editQtd}
                      onChange={e=>setEditQtd(e.target.value)} autoFocus/>
                  </div>
                </div>
                <div className="modal-footer">
                  <button className="btn btn-ghost" onClick={()=>setEditando(null)}>Cancelar</button>
                  <button className="btn btn-primary" onClick={salvarEdicao} disabled={editQtd===''}>
                    <Save size={14}/> Salvar
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Resumo diário: previsto × realizado e impacto no estoque */}
          {historico.length > 0 && (() => {
            const porDia = {}
            for (const c of historico) {
              const d = c.data_conferencia
              if (!porDia[d]) porDia[d] = { data: d, itens: 0, divergentes: 0, sistema: 0, contado: 0, impacto: 0 }
              const sis = parseFloat(c.estoque_sistema) || 0
              const con = parseFloat(c.estoque_contado) || 0
              const pu  = parseFloat(c.custo_unitario) || 0
              porDia[d].itens++
              if (Math.abs(con - sis) > 0.001) porDia[d].divergentes++
              porDia[d].sistema += sis * pu
              porDia[d].contado += con * pu
              porDia[d].impacto += (con - sis) * pu
            }
            const dias = Object.values(porDia).sort((a, b) => b.data.localeCompare(a.data))
            const totalImpacto = dias.reduce((s, d) => s + d.impacto, 0)

            return (
              <div className="card">
                <div style={{padding:'12px 20px',borderBottom:'1px solid var(--gray-200)',
                  display:'flex',justifyContent:'space-between',alignItems:'center'}}>
                  <div>
                    <div style={{fontWeight:800,fontSize:15}}>📊 Comparação por dia</div>
                    <div style={{fontSize:11,color:'var(--gray-400)',marginTop:2}}>
                      previsto pelo sistema × contado fisicamente, valorizado ao custo da MP
                    </div>
                  </div>
                  <div style={{textAlign:'right'}}>
                    <div style={{fontSize:10,color:'var(--gray-400)',fontWeight:700,textTransform:'uppercase'}}>
                      Impacto acumulado
                    </div>
                    <div style={{fontSize:20,fontWeight:800,
                      color: Math.abs(totalImpacto) < 0.01 ? 'var(--gray-400)'
                        : totalImpacto < 0 ? 'var(--danger)' : 'var(--ok)'}}>
                      {totalImpacto >= 0 ? '+' : '−'}{fmtR(Math.abs(totalImpacto))}
                    </div>
                  </div>
                </div>
                <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                  <thead>
                    <tr style={{background:'var(--gray-50)',borderBottom:'1px solid var(--gray-200)'}}>
                      <th style={{padding:'8px 14px',textAlign:'left'}}>Data</th>
                      <th style={{padding:'8px 10px',textAlign:'center'}}>Itens</th>
                      <th style={{padding:'8px 10px',textAlign:'center'}}>Divergentes</th>
                      <th style={{padding:'8px 10px',textAlign:'right'}}>Previsto (R$)</th>
                      <th style={{padding:'8px 10px',textAlign:'right'}}>Realizado (R$)</th>
                      <th style={{padding:'8px 10px',textAlign:'right'}}>Diferença</th>
                      <th style={{padding:'8px 14px',textAlign:'right'}}>Impacto R$</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dias.map((d, i) => {
                      const pct = d.sistema > 0 ? (d.impacto / d.sistema * 100) : 0
                      const cor = Math.abs(pct) < 0.5 ? 'var(--gray-400)'
                        : Math.abs(pct) > 5 ? 'var(--danger)'
                        : d.impacto < 0 ? 'var(--warning)' : 'var(--ok)'
                      return (
                        <tr key={d.data} style={{borderTop:'1px solid var(--gray-100)',background:i%2?'#fafafa':'#fff'}}>
                          <td style={{padding:'8px 14px',fontWeight:600}}>
                            {new Date(d.data+'T12:00:00').toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit',year:'2-digit'})}
                            <div style={{fontSize:10,color:'var(--gray-400)'}}>
                              {new Date(d.data+'T12:00:00').toLocaleDateString('pt-BR',{weekday:'long'})}
                            </div>
                          </td>
                          <td style={{padding:'8px 10px',textAlign:'center',color:'var(--gray-600)'}}>{d.itens}</td>
                          <td style={{padding:'8px 10px',textAlign:'center'}}>
                            <span style={{fontSize:11,padding:'2px 8px',borderRadius:10,fontWeight:700,
                              background: d.divergentes ? '#fff0f0' : '#f0faf0',
                              color: d.divergentes ? 'var(--danger)' : 'var(--ok)'}}>
                              {d.divergentes}
                            </span>
                          </td>
                          <td style={{padding:'8px 10px',textAlign:'right',color:'var(--gray-600)'}}>{fmtR(d.sistema)}</td>
                          <td style={{padding:'8px 10px',textAlign:'right',fontWeight:700}}>{fmtR(d.contado)}</td>
                          <td style={{padding:'8px 10px',textAlign:'right',fontWeight:800,color:cor}}>
                            {pct >= 0 ? '+' : '−'}{fmt(Math.abs(pct),1)}%
                          </td>
                          <td style={{padding:'8px 14px',textAlign:'right',fontWeight:800,color:cor}}>
                            {d.impacto >= 0 ? '+' : '−'}{fmtR(Math.abs(d.impacto))}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                  <tfoot>
                    <tr style={{borderTop:'2px solid var(--gray-200)',background:'var(--purple)'}}>
                      <td colSpan={6} style={{padding:'10px 14px',fontWeight:800,color:'#fff'}}>
                        Impacto total no estoque
                      </td>
                      <td style={{padding:'10px 14px',textAlign:'right',fontWeight:800,
                        color:'var(--gold)',fontSize:15}}>
                        {totalImpacto >= 0 ? '+' : '−'}{fmtR(Math.abs(totalImpacto))}
                      </td>
                    </tr>
                  </tfoot>
                </table>
                <div style={{padding:'10px 20px',fontSize:11,color:'var(--gray-500)',lineHeight:1.6}}>
                  <strong>Negativo</strong> significa que havia menos MP do que o sistema previa — consumo não
                  registrado, perda ou produção sem lançamento. <strong>Positivo</strong> indica compra não
                  lançada, consumo debitado a mais ou erro de contagem.
                </div>
              </div>
            )
          })()}

          <div className="card card-pad" style={{display:'flex',gap:12,alignItems:'center',flexWrap:'wrap'}}>
            <div>
              <div style={{fontWeight:800,fontSize:14}}>📋 Lançamentos detalhados</div>
              <div style={{fontSize:11,color:'var(--gray-400)',marginTop:2}}>
                {histFiltrado.length} registro(s) · valor contado {fmtR(totalContado)}
              </div>
            </div>
            <div style={{flex:1}}/>
            <select className="form-input" value={dataFiltro}
              onChange={e=>setDataFiltro(e.target.value)} style={{width:210,fontSize:13}}>
              <option value="todas">Todas as conferências</option>
              {datasConferencia.map(d => (
                <option key={d} value={d}>
                  {new Date(d+'T12:00:00').toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit',year:'numeric'})}
                  {' · '}{historico.filter(h=>h.data_conferencia===d).length} itens
                </option>
              ))}
            </select>
          </div>

          <div className="card">
            {historico.length === 0 ? (
              <div style={{padding:40,textAlign:'center',color:'var(--gray-300)'}}>Nenhuma conferência registrada ainda.</div>
            ) : histFiltrado.length === 0 ? (
              <div style={{padding:40,textAlign:'center',color:'var(--gray-300)'}}>
                Nenhum lançamento nessa data.
              </div>
            ) : (
              <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                <thead>
                  <tr style={{background:'var(--gray-50)',borderBottom:'1px solid var(--gray-200)'}}>
                    <Th campo="data">Data</Th>
                    <Th campo="nome">Matéria-prima</Th>
                    <Th campo="sistema"   alinha="right">Sistema</Th>
                    <Th campo="contado"   alinha="right">Contado</Th>
                    <Th campo="diferenca" alinha="right">Diferença</Th>
                    <Th campo="impacto"   alinha="right">Impacto R$</Th>
                    <Th campo="valor"     alinha="right">Valor contado</Th>
                    <Th campo="valor"     alinha="right">% do estoque</Th>
                    <Th campo="responsavel">Responsável</Th>
                    <th style={{padding:'9px 10px',width:70}}></th>
                  </tr>
                </thead>
                <tbody>
                  {histOrdenado.map((c,i) => {
                    const diff = parseFloat(c.estoque_contado) - parseFloat(c.estoque_sistema)
                    const impacto = diff * (parseFloat(c.custo_unitario)||0)
                    return (
                      <tr key={c.id} style={{borderTop:'1px solid var(--gray-100)',background:i%2===0?'#fff':'#fafafa'}}>
                        <td style={{padding:'8px 14px',color:'var(--gray-500)',fontSize:12}}>
                          {new Date(c.data_conferencia+'T12:00:00').toLocaleDateString('pt-BR')}
                        </td>
                        <td style={{padding:'8px 14px'}}>
                          <div style={{fontWeight:600}}>{c.materias_primas?.nome}</div>
                          <div style={{fontSize:10,color:'var(--gray-400)'}}>{c.materias_primas?.categoria}</div>
                        </td>
                        <td style={{padding:'8px 10px',textAlign:'right'}}>{fmt(c.estoque_sistema,1)}</td>
                        <td style={{padding:'8px 10px',textAlign:'right',fontWeight:700}}>{fmt(c.estoque_contado,1)}</td>
                        <td style={{padding:'8px 10px',textAlign:'right',fontWeight:800,
                          color:diff>0?'var(--ok)':diff<0?'var(--danger)':'var(--gray-400)'}}>
                          {diff>0?'+':''}{fmt(diff,1)}
                        </td>
                        <td style={{padding:'8px 10px',textAlign:'right',fontWeight:700,
                          color:Math.abs(impacto)<0.01?'var(--gray-400)':impacto<0?'var(--danger)':'var(--ok)'}}>
                          {Math.abs(impacto)<0.01?'—':`${impacto>=0?'+':'−'}${fmtR(Math.abs(impacto))}`}
                        </td>
                        <td style={{padding:'8px 10px',textAlign:'right',fontWeight:700,color:'var(--purple)'}}>
                          {valorContadoDe(c)>0 ? fmtR(valorContadoDe(c)) : '—'}
                        </td>
                        <td style={{padding:'8px 10px',width:140}}>
                          {(() => {
                            const p = totalContado>0 ? valorContadoDe(c)/totalContado*100 : 0
                            if (!(p>0)) return <span style={{color:'var(--gray-300)',fontSize:12}}>—</span>
                            return (
                              <div style={{display:'flex',alignItems:'center',gap:6,justifyContent:'flex-end'}}>
                                <div style={{width:54,height:6,background:'var(--gray-100)',borderRadius:3}}>
                                  <div style={{height:'100%',width:`${Math.min(100,p)}%`,background:'var(--purple)',borderRadius:3}}/>
                                </div>
                                <span style={{fontSize:11,fontWeight:700,minWidth:36,textAlign:'right'}}>{fmt(p,1)}%</span>
                              </div>
                            )
                          })()}
                        </td>
                        <td style={{padding:'8px 14px',color:'var(--gray-500)'}}>{c.responsavel||'—'}</td>
                        <td style={{padding:'8px 10px',textAlign:'center'}}>
                          <div style={{display:'flex',gap:4,justifyContent:'center'}}>
                            <button className="btn btn-ghost btn-sm"
                              onClick={()=>{setEditando(c);setEditQtd(String(c.estoque_contado))}} title="Editar">
                              <Pencil size={11}/>
                            </button>
                            <button className="btn btn-ghost btn-sm" onClick={()=>excluir(c)}
                              style={{color:'var(--danger)'}} title="Excluir">✕</button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr style={{borderTop:'2px solid var(--gray-200)',background:'var(--gray-50)'}}>
                    <td colSpan={5} style={{padding:'10px 14px',fontWeight:800}}>
                      {dataFiltro === 'todas'
                        ? `Todas as conferências · ${histFiltrado.length} lançamentos`
                        : `Conferência de ${new Date(dataFiltro+'T12:00:00').toLocaleDateString('pt-BR')} · ${histFiltrado.length} itens`}
                    </td>
                    <td style={{padding:'10px 10px',textAlign:'right',fontWeight:800,
                      color: histFiltrado.reduce((s,h)=>s+(parseFloat(h.estoque_contado)-parseFloat(h.estoque_sistema))*(parseFloat(h.custo_unitario)||0),0) < 0 ? 'var(--danger)' : 'var(--ok)'}}>
                      {(() => {
                        const t = histFiltrado.reduce((s,h)=>s+(parseFloat(h.estoque_contado)-parseFloat(h.estoque_sistema))*(parseFloat(h.custo_unitario)||0),0)
                        return `${t>=0?'+':'−'}${fmtR(Math.abs(t))}`
                      })()}
                    </td>
                    <td style={{padding:'10px 10px',textAlign:'right',fontWeight:800,color:'var(--purple)'}}>
                      {fmtR(totalContado)}
                    </td>
                    <td colSpan={3}/>
                  </tr>
                </tfoot>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  )
}
