import { supabase } from '../supabase'
import { recalcularCustoEmbalagem, atualizarStatusPedido } from './data'
import { mesFechado, avisoMesFechado } from './cmv'

// Exclui um recebimento de rótulo/embalagem (Estoque › Compras e "Desfazer" em Minhas ações).
// O saldo não precisa de ajuste: ele é calculado dos recebimentos (calcularEstoqueCronologico),
// então some junto com o registro. Os itens caem em cascata no banco.
// Refaz o custo médio e o que falta chegar do pedido à gráfica.
// Devolve { semPreco: [nomes] }: embalagens que ficaram sem nenhuma compra com preço (mantêm o custo atual).
export async function excluirRecebimento(id) {
  const { data: rec, error } = await supabase.from('recebimentos')
    .select('*, recebimento_itens(*, embalagens(nome))').eq('id', id).maybeSingle()
  if (error) throw error
  if (!rec) return { semPreco: [] }   // já excluído (clique duplo, outra aba)
  if (rec.conferido_em) throw new Error('Recebimento conferido (cadeado fechado). Peça a um administrador para abrir o cadeado antes de excluir.')
  if (await mesFechado(rec.data_recebimento)) throw new Error(avisoMesFechado(rec.data_recebimento))

  const { data: apagados, error: eDel } = await supabase.from('recebimentos').delete().eq('id', id).select('id')
  if (eDel) throw eDel
  if (!apagados?.length) return { semPreco: [] }

  // Guarda o que foi apagado. Sem usuario_id de propósito: não aparece em "Minhas ações",
  // que ofereceria um "Desfazer" que não existe para exclusão.
  const itens = rec.recebimento_itens || []
  let nome = null
  try { nome = JSON.parse(sessionStorage.getItem('usuario'))?.nome || null } catch { /* sem sessão */ }
  await supabase.from('log_acoes').insert({
    usuario_nome: nome, acao: 'excluir_recebimento', tabela: 'recebimentos', registro_id: id,
    descricao: `Recebimento excluído: ${itens.length} item(s)${rec.numero_nf ? ` — NF ${rec.numero_nf}` : ''}, data ${rec.data_recebimento}`,
    dados_anteriores: rec,
  })
  // O lançamento original deixa de ser oferecido para desfazer
  await supabase.from('log_acoes').update({ revertido: true, revertido_em: new Date().toISOString() })
    .eq('acao', 'recebimento').eq('registro_id', id)

  const semPreco = []
  for (const embId of new Set(itens.map(i => i.embalagem_id).filter(Boolean))) {
    if (!await recalcularCustoEmbalagem(embId)) semPreco.push(itens.find(i => i.embalagem_id === embId)?.embalagens?.nome || 'Item')
  }
  if (rec.pedido_id) await atualizarStatusPedido(rec.pedido_id)
  return { semPreco }
}
