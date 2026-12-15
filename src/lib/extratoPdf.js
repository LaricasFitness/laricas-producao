// Extrato em PDF (com ou sem senha) → linhas de texto, e a leitura do "Extrato de Aplicações de Cliente" do C6.
// O PDF é aberto no navegador (pdf.js); a senha é digitada na hora e não fica guardada.

const r2 = n => Math.round(n * 100) / 100
const num = s => parseFloat(String(s).replace(/\./g, '').replace(',', '.')) || 0
const iso = s => { const [d, m, a] = s.split('/'); return `${a}-${m}-${d}` }

// Erro de senha: e.senha = 'pedir' (precisa) ou 'errada'
export async function linhasDoPdf(u8, senha) {
  const pdfjs = await import('pdfjs-dist')
  if (typeof window !== 'undefined' && !pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  }
  let doc
  try {
    doc = await pdfjs.getDocument({ data: u8, password: senha || undefined, isEvalSupported: false }).promise
  } catch (e) {
    if (e?.name === 'PasswordException') {
      const err = new Error(senha ? 'Senha errada.' : 'O PDF tem senha.')
      err.senha = senha ? 'errada' : 'pedir'
      throw err
    }
    throw e
  }
  const out = []
  for (let p = 1; p <= doc.numPages; p++) {
    const pg = await doc.getPage(p), vp = pg.getViewport({ scale: 1 })
    const tc = await pg.getTextContent()
    // agrupa os pedaços pela altura na tela (y, já com a rotação da página: o C6 é paisagem) e ordena pelo x
    const porY = []
    for (const it of tc.items) {
      if (!it.str?.trim()) continue
      const [, , , , x, y] = pdfjs.Util.transform(vp.transform, it.transform)
      let l = porY.find(l => Math.abs(l.y - y) < 2.5)
      if (!l) porY.push(l = { y, itens: [] })
      l.itens.push({ x, s: it.str.trim() })
    }
    porY.sort((a, b) => a.y - b.y)
    for (const l of porY) out.push(l.itens.sort((a, b) => a.x - b.x).map(i => i.s).join(' ').replace(/\s+/g, ' '))
  }
  await doc.destroy()
  return out
}

// C6 › Investimentos › Extrato de Aplicações de Cliente (PDF): um bloco por título (CDB), uma linha por dia:
//   Data | Saldo Anterior | Aplicação | Rendimento | Resg/Rep.Juros | Vlr IRF | Vlr IOF | Dif. Resgate | Saldo Final | IRF Saldo | IOF Saldo
// Tudo LÍQUIDO, como é lançado no Bling: saldo líquido = Saldo Final − IRF Saldo − IOF Saldo (IR e IOF que seriam
// retidos num resgate hoje). Vira o mesmo formato dos outros extratos (extratoBanco.js):
//   saldo inicial = saldo líquido no fim do 1º dia do extrato (o C6 começa no último dia útil do mês anterior)
//   aplicação (+) e resgate (− o que voltou para a conta: resgate − IR − IOF retidos) → uma linha por título e dia
//   rendimento líquido → uma linha por mês (todos os títulos), como o Bling lança: variação do saldo líquido menos
//   aplicações mais resgates. Chave fixa por mês: importar de novo um período maior substitui, não duplica.
export function ehAplicacoesC6(linhas) {
  return linhas.some(l => /Extrato de Aplica[cç][oõ]es de Cliente/i.test(l)) && linhas.some(l => /BANCO C6/i.test(l))
}

export function lerAplicacoesC6(linhas) {
  const tudo = linhas.join(' ')
  const periodo = tudo.match(/Per[ií]odo:\s*de\s*(\d{2}\/\d{2}\/\d{4})\s*a\s*(\d{2}\/\d{2}\/\d{4})/i)
  const conta = (tudo.match(/Ag\/Cta:\s*\d+\/(\d+)/i) || [])[1] || ''
  const N = '(-?[\\d.]+,\\d{2})'
  const reDia = new RegExp(`^(\\d{2}\\/\\d{2}\\/\\d{4})\\s+${Array(10).fill(N).join('\\s+')}$`)
  const titulos = {}   // nome → [{ data, ant, aplic, rend, resg, irf, iof, fim, liq }]
  let atual = null
  for (const l of linhas) {
    const t = l.match(/^T[ií]tulo:\s*(.+)$/i)
    if (t) { atual = t[1].trim(); titulos[atual] ||= []; continue }
    const m = l.match(reDia)
    if (!m || !atual) continue
    const [ant, aplic, rend, resg, irf, iof, , fim, irfS, iofS] = m.slice(2, 12).map(num)
    titulos[atual].push({ data: iso(m[1]), ant, aplic, rend, resg, irf, iof, fim, liq: fim - irfS - iofS })
  }
  const nomes = Object.keys(titulos).filter(n => titulos[n].length)
  if (!nomes.length) throw new Error('Não achei os títulos no extrato de aplicações do C6.')
  const datas = [...new Set(nomes.flatMap(n => titulos[n].map(d => d.data)))].sort()
  const de = datas[0]
  const linhasExt = [], rendMes = {}, ultimaDoMes = {}
  let saldoIni = 0
  for (const n of nomes) {
    let antLiq = null
    for (const d of titulos[n]) {
      if (antLiq == null && d.data === de) { saldoIni += d.liq; antLiq = d.liq; continue }   // fim do 1º dia = ponto de partida
      if (antLiq == null) antLiq = 0   // título aplicado depois do início do extrato
      const saida = d.resg - d.irf - d.iof
      if (d.aplic) linhasExt.push({ data: d.data, valor: r2(d.aplic), descricao: `aplicação · ${n}`, chave: `c6inv:${n}:${d.data}:aplicacao` })
      if (saida) linhasExt.push({ data: d.data, valor: r2(-saida), descricao: `resgate líquido · ${n}`, chave: `c6inv:${n}:${d.data}:resgate` })
      const mes = d.data.slice(0, 7)
      rendMes[mes] = (rendMes[mes] || 0) + (d.liq - antLiq - d.aplic + saida)
      if (!ultimaDoMes[mes] || d.data > ultimaDoMes[mes]) ultimaDoMes[mes] = d.data
      antLiq = d.liq
    }
  }
  for (const [mes, v] of Object.entries(rendMes)) if (r2(v)) linhasExt.push({ data: ultimaDoMes[mes], valor: r2(v),
    descricao: `Rendimento líquido do mês (${nomes.length} título${nomes.length > 1 ? 's' : ''}, já sem o IR e o IOF)`, chave: `c6inv:rendimento:${mes}` })
  linhasExt.sort((a, b) => a.data.localeCompare(b.data))
  return { banco: 'C6 Investimentos', conta, de, ate: periodo ? iso(periodo[2]) : datas.at(-1), como: 'PDF de aplicações do C6 (líquido)', saldoIni: r2(saldoIni), linhas: linhasExt }
}
