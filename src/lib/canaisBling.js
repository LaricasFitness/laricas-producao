// Detalhe de pedidos do Bling (api/financeiro, ação 'itens', 40 por vez; se o Bling pedir pausa, espera e continua)
// chamar: função que faz o POST em /api/financeiro e devolve o JSON. aoAvancar(lidos, total): progresso.
export async function lerDetalhesBling(chamar, ids, aoAvancar = () => {}) {
  const det = {}
  let faltam = ids.map(String)
  for (let volta = 0; faltam.length && volta < 60; volta++) {
    aoAvancar(ids.length - faltam.length, ids.length)
    const r = await chamar({ acao: 'itens', ids: faltam.slice(0, 40) })
    for (const p of r.pedidos || []) det[p.id] = p
    faltam = [...(r.faltam || []), ...faltam.slice(40)]
    if (r.faltam?.length) await new Promise(ok => setTimeout(ok, 3000))
  }
  if (faltam.length) throw new Error(`O Bling não devolveu ${faltam.length} pedido(s). Tente de novo em instantes.`)
  return det
}

// Clube de Assinatura e Mercado Livre na DRE por competência, pelos pedidos do Bling do mês (data do pedido,
// Em aberto + Atendido, como o resto da DRE):
//   Clube (loja "Clube de Assinatura - Rits Pay"): receita = produtos + frete cobrado + outras despesas;
//     descontos = o que o cliente deixou de pagar (receita − total do pedido). A taxa da Rits Pay não vem no pedido.
//   Mercado Livre (loja "Loja Mercado Livre"): receita = produtos (+ frete e outras, se cobrados);
//     comissão e taxas = comissão do ML + frete pago ao ML (taxas do pedido); recebido = receita − descontos − taxas.
// O Mercado Livre não entra pelo Mercado Pago (relatorioMercadoPago.js deixa de fora), então não conta duas vezes.
const CANAIS = [
  { canal: 'Clube', loja: /clube/i },
  { canal: 'Mercado Livre', loja: /mercado ?livre/i },
]
const r2 = v => Math.round(v * 100) / 100 + 0

// lojas: 'lojas' da ação 'pedidos' (com ids); det: { id: detalhe } de lerDetalhesBling
export function canaisDoBling(mes, lojas, det) {
  const out = []
  for (const { canal, loja } of CANAIS) {
    const ls = (lojas || []).filter(l => loja.test(l.nome))
    const pedidos = ls.flatMap(l => (l.ids || []).map(id => det[String(id)]).filter(Boolean))
    if (!pedidos.length) continue
    const soma = k => pedidos.reduce((t, p) => t + (Number(p[k]) || 0), 0)
    const produtos = soma('totalProdutos'), frete = soma('frete'), outras = soma('outras'), total = soma('total')
    const comissao = soma('comissao'), custoFrete = soma('custoFrete')
    const vendas = r2(produtos + frete + outras), promocoes = r2(Math.max(0, vendas - total)), taxas = r2(comissao + custoFrete)
    const n = pedidos.length
    out.push({
      mes, canal, unidade: '', vendas, promocoes, taxas, servicos: 0, marketing: 0, ajustes: 0,
      total_faturamento: r2(vendas - promocoes - taxas), unidade_print: `Bling · ${ls.map(l => l.nome).join(' + ')}`, pedidos: n,
      detalhes: [
        { grupo: 'vendas', descricao: `Produtos (${n} pedidos)`, valor: r2(produtos) },
        ...(frete ? [{ grupo: 'vendas', descricao: 'Frete cobrado', valor: r2(frete) }] : []),
        ...(outras ? [{ grupo: 'vendas', descricao: 'Outras despesas cobradas', valor: r2(outras) }] : []),
        ...(promocoes ? [{ grupo: 'promocoes', descricao: canal === 'Clube' ? 'Desconto do clube' : 'Desconto', valor: -promocoes }] : []),
        ...(comissao ? [{ grupo: 'taxas', descricao: 'Comissão do Mercado Livre', valor: -r2(comissao) }] : []),
        ...(custoFrete ? [{ grupo: 'taxas', descricao: 'Frete pago ao Mercado Livre', valor: -r2(custoFrete) }] : []),
      ],
    })
  }
  return out
}
