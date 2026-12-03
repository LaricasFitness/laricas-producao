import { chamarExpedicao } from './expedicao'
import { hojeSP } from './picking'

// Planejamento direto do Bling (no lugar da planilha exportada): pedidos "Em aberto" de todas as lojas,
// cada um completo (itens, envio, endereço da etiqueta) e o celular dos pedidos Lalamove. Monta um texto no
// MESMO formato do CSV de pedidos do Bling (mesmas colunas), para o Planejamento e a Logística (rotas da
// Lalamove) lerem exatamente como leem a planilha. Pedido sem Data Prevista fica de fora, como no CSV.
// Data Prevista de mais de 7 dias atrás também (pedido esquecido em aberto não entra no planejamento).

const DIAS_ATRAS = 7
const LOTE = 30   // acao 'detalhes' e 'telefones': até 30 por chamada

const COLUNAS = ['Número pedido', 'Data Prevista', 'SKU', 'Produto', 'Quantidade', 'Transportadora', 'Serviço',
  'Nome Comprador', 'Nome Entrega', 'Endereço Entrega', 'Número Entrega', 'Complemento Entrega', 'Bairro Entrega',
  'Cidade Entrega', 'UF Entrega', 'CEP Entrega', 'Celular Comprador', 'CPF/CNPJ Comprador']

const campo = v => { const s = String(v ?? ''); return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
const dataBr = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`
const cepFmt = c => (c || '').length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : (c || '')

export async function importarPedidosDoBling(onProgresso) {
  const desde = new Date(new Date(hojeSP() + 'T12:00:00').getTime() - DIAS_ATRAS * 864e5).toISOString().slice(0, 10)
  onProgresso?.('Buscando os pedidos em aberto no Bling…')
  const { pedidos: lista = [] } = await chamarExpedicao('pedidos')
  // a lista do Bling pode já trazer a Data Prevista: corta os antigos antes de abrir cada pedido
  const ids = lista.filter(p => !p.dataPrevista || p.dataPrevista >= desde).map(p => p.id)

  const completos = []
  for (let i = 0; i < ids.length; i += LOTE) {
    onProgresso?.(`Lendo os pedidos no Bling… ${i}/${ids.length}`)
    const r = await chamarExpedicao('detalhes', { ids: ids.slice(i, i + LOTE) })
    completos.push(...(r.pedidos || []))
  }
  const erros = completos.filter(p => p.erro).length
  const pedidos = completos.filter(p => !p.erro && p.dataPrevista && p.dataPrevista >= desde)

  // celular só dos pedidos Lalamove (as rotas precisam; o resto não usa)
  const contatos = [...new Set(pedidos.filter(p => /lalamove/i.test(p.transportadora)).map(p => p.contatoId).filter(Boolean).map(String))]
  const tels = {}
  for (let i = 0; i < contatos.length; i += LOTE) {
    onProgresso?.(`Buscando o celular dos pedidos Lalamove… ${i}/${contatos.length}`)
    const r = await chamarExpedicao('telefones', { contatos: contatos.slice(i, i + LOTE) })
    for (const t of r.telefones || []) tels[String(t.id)] = t.tel || ''
  }

  const linhas = [COLUNAS.join(';')]
  for (const p of pedidos) {
    const e = p.entrega || {}
    for (const it of p.itens || []) {
      linhas.push([p.numero, dataBr(p.dataPrevista), it.codigo, it.descricao, String(it.quantidade).replace('.', ','),
        p.transportadora, p.servico, p.cliente, e.nome || p.cliente, e.rua, e.numero, e.complemento, e.bairro,
        e.cidade || p.cidade, e.uf || p.uf, cepFmt(e.cep || p.cep), tels[String(p.contatoId)] || '', p.cpfCnpj].map(campo).join(';'))
    }
  }
  return { texto: linhas.join('\n'), pedidos: pedidos.length, erros }
}
