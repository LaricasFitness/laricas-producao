import { supabase } from '../supabase'
import { chamarExpedicao, nomeLoja } from './expedicao'

// Picking do dia: gerado ao fechar o planejamento de produção ("PDF Produção"), com os números dos
// pedidos que vieram na planilha do Bling para aquele dia. Busca cada pedido completo no Bling
// (itens, envio, cidade/UF, loja, observações) e guarda em expedicao_pickings; o líder de expedição
// baixa o PDF em Logística › Expedição. Gerar de novo para o mesmo dia substitui o anterior, menos os
// pedidos incluídos no dia (incluirNoPickingDoDia), que continuam.
//
// Pedido que sai no mesmo dia em que foi feito (produto em estoque): não estava na planilha da véspera.
// Em Expedição › Picking, "Incluir pedidos de hoje" lista os pedidos Em aberto do Bling feitos hoje ou
// ontem que não estão em nenhum picking; os marcados entram no picking de hoje (incluidoEm/incluidoPor)
// e saem num PDF só deles. Daí em diante seguem Notas, Etiquetas e Baixa como os outros.

const POR_CHAMADA = 20

export const hojeSP = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })

async function buscarNoBling(numeros, onProgresso) {
  const lista = [...new Set((numeros || []).map(String))]
  const pedidos = [], faltando = []
  let lojas = {}
  for (let i = 0; i < lista.length; i += POR_CHAMADA) {
    const r = await chamarExpedicao('picking', { numeros: lista.slice(i, i + POR_CHAMADA) })
    pedidos.push(...(r.pedidos || []))
    faltando.push(...(r.faltando || []))
    lojas = { ...lojas, ...(r.lojas || {}) }
    onProgresso?.(Math.min(lista.length, i + POR_CHAMADA), lista.length)
  }
  // só o que o PDF e as etapas seguintes usam
  const guardar = pedidos.map(p => ({
    id: p.id, numero: p.numero, numeroLoja: p.numeroLoja, data: p.data, dataPrevista: p.dataPrevista || '', cliente: p.cliente, nf: p.nf,
    nomeEnvio: p.nomeEnvio || '', transportadora: p.transportadora, servico: p.servico, cidade: p.cidade, uf: p.uf,
    loja: nomeLoja(p, lojas), itens: p.itens, obs: p.obs, obsInterna: p.obsInterna,
  }))
  return { guardar, faltando }
}

const erroTabela = error => new Error(/does not exist|schema cache/i.test(error.message) ? 'Aplique o expedicao_pickings.sql no Supabase.' : error.message)

export async function gerarPickingDoDia(dataProducao, numeros, geradoPor, onProgresso) {
  const { guardar, faltando } = await buscarNoBling(numeros, onProgresso)
  // gerar de novo mantém o que as etapas seguintes já marcaram (ex.: "Sem NF" na etapa de notas)
  // e os pedidos incluídos no dia que não vieram na planilha
  const { data: antes } = await supabase.from('expedicao_pickings').select('pedidos').eq('data_producao', dataProducao).maybeSingle()
  const semNF = Object.fromEntries((antes?.pedidos || []).filter(p => p.semNF).map(p => [String(p.numero), p.semNF]))
  const daPlanilha = new Set(guardar.map(p => String(p.numero)))
  const incluidos = (antes?.pedidos || []).filter(p => p.incluidoEm && !daPlanilha.has(String(p.numero)))
  const pedidos = [...guardar.map(p => semNF[String(p.numero)] ? { ...p, semNF: semNF[String(p.numero)] } : p), ...incluidos]
  const { error } = await supabase.from('expedicao_pickings').upsert({
    data_producao: dataProducao, pedidos, faltando,
    gerado_por: geradoPor || null, gerado_em: new Date().toISOString(), baixado_por: null, baixado_em: null,
  }, { onConflict: 'data_producao' })
  if (error) throw erroTabela(error)
  return { total: pedidos.length, faltando }
}

// Atualizar do Bling: busca de novo os mesmos pedidos de um picking já salvo (nome de envio, cidade, itens,
// observações...) e regrava, mantendo o que as etapas seguintes marcaram em cada pedido (Sem NF, incluído no
// dia). Pedido que sumiu do Bling continua com os dados de antes.
export async function atualizarPickingDoBling(id, onProgresso) {
  const { data: pk, error: e1 } = await supabase.from('expedicao_pickings').select('pedidos').eq('id', id).single()
  if (e1) throw erroTabela(e1)
  const antes = pk?.pedidos || []
  const { guardar } = await buscarNoBling(antes.map(p => p.numero), onProgresso)
  const novos = Object.fromEntries(guardar.map(p => [String(p.numero), p]))
  const pedidos = antes.map(p => {
    const n = novos[String(p.numero)]
    if (!n) return p
    const marcas = Object.fromEntries(['semNF', 'incluidoEm', 'incluidoPor'].filter(k => p[k] != null).map(k => [k, p[k]]))
    return { ...n, ...marcas }
  })
  const { error } = await supabase.from('expedicao_pickings').update({ pedidos }).eq('id', id)
  if (error) throw erroTabela(error)
  return { pedidos, atualizados: guardar.length, total: antes.length }
}

// Pedidos Em aberto no Bling, feitos hoje ou ontem, que não estão em nenhum picking dos últimos 30 dias
export async function pedidosForaDoPicking() {
  const hoje = hojeSP()
  const ontem = new Date(new Date(hoje + 'T12:00:00').getTime() - 864e5).toISOString().slice(0, 10)
  const desde = new Date(new Date(hoje + 'T12:00:00').getTime() - 30 * 864e5).toISOString().slice(0, 10)
  const [r, { data: pks, error }] = await Promise.all([
    chamarExpedicao('pedidos'),
    supabase.from('expedicao_pickings').select('pedidos').gte('data_producao', desde),
  ])
  if (error) throw erroTabela(error)
  const noPicking = new Set((pks || []).flatMap(pk => (pk.pedidos || []).map(p => String(p.numero))))
  return (r.pedidos || [])
    .filter(p => (p.data || '').slice(0, 10) >= ontem && !noPicking.has(String(p.numero)))
    .map(p => ({ ...p, loja: nomeLoja(p, r.lojas || {}), deHoje: (p.data || '').slice(0, 10) === hoje }))
    .sort((a, b) => Number(b.numero) - Number(a.numero))
}

// Acrescenta os pedidos ao picking de hoje (cria o picking se não houver). Devolve os incluídos (para o PDF).
export async function incluirNoPickingDoDia(numeros, incluidoPor, onProgresso) {
  const dia = hojeSP()
  const { guardar, faltando } = await buscarNoBling(numeros, onProgresso)
  const agora = new Date().toISOString()
  const { data: antes, error: e1 } = await supabase.from('expedicao_pickings').select('id, pedidos, faltando').eq('data_producao', dia).maybeSingle()
  if (e1) throw erroTabela(e1)
  const ja = new Set((antes?.pedidos || []).map(p => String(p.numero)))
  const novos = guardar.filter(p => !ja.has(String(p.numero))).map(p => ({ ...p, incluidoEm: agora, incluidoPor: incluidoPor || null }))
  if (novos.length) {
    const { error } = antes
      ? await supabase.from('expedicao_pickings').update({ pedidos: [...(antes.pedidos || []), ...novos] }).eq('id', antes.id)
      : await supabase.from('expedicao_pickings').insert({ data_producao: dia, pedidos: novos, faltando: [], gerado_por: incluidoPor || null })
    if (error) throw erroTabela(error)
  }
  return { dia, novos, faltando }
}
