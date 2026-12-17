// Marca LARC (identidade visual 2026, opção 1 — Design por Duas).
// Vetores extraídos do PDF da proposta. A cor vem de `currentColor`:
// defina `color` no elemento pai ou passe `cor`.

const LOGO_VB = '0 0 511.99 143.38'
const LOGO = [
  "M312.2 139.7L278.4 139.7L278.4 70.9C278.4 26.2 308.3 0.0 350.1 0.0L357.9 0.0L357.9 32.5L350.1 32.5C327.5 32.5 312.2 48.3 312.2 72.9Z",
  "M33.7 66.8C33.7 91.3 49.0 107.1 71.7 107.1L79.4 107.1L79.4 139.7L71.7 139.7C29.9 139.7 0.0 113.4 0.0 68.7L0.0 0.0L33.7 0.0Z",
  "M510.7 53.7L475.5 53.7C472.3 41.0 459.2 32.8 442.0 32.8C418.6 32.8 402.6 49.5 402.6 70.7C402.6 94.0 418.9 110.5 443.2 110.5C460.9 110.5 473.8 102.3 476.7 89.6L511.9 89.6C508.3 120.7 481.3 143.3 442.4 143.3C398.9 143.3 368.6 111.5 368.6 72.1C368.6 31.5 399.2 0.0 442.4 0.0C480.1 0.0 507.1 22.6 510.7 53.7",
  "M255.7 137.5C254.2 124.8 249.0 108.2 242.4 95.1C245.8 85.9 247.5 75.4 247.5 63.2C247.5 43.6 239.9 27.3 225.4 15.9C212.5 5.7 194.6 0.1 175.0 0.1L110.6 0.1L110.6 32.5L175.0 32.5C186.9 32.5 214.2 35.4 215.1 61.7C199.9 50.1 180.6 43.8 160.2 43.8C144.5 43.8 130.2 47.9 120.0 55.4C108.2 64.1 101.9 77.1 101.9 92.9C101.9 127.4 134.0 143.2 163.8 143.2C186.9 143.2 205.8 137.3 219.9 125.8C221.2 130.0 222.3 134.1 222.8 138.0L223.1 140.0L256.0 140.0ZM209.3 97.5C200.1 109.4 185.2 115.3 163.8 115.3C161.1 115.3 151.5 115.0 142.9 111.2C134.4 107.5 129.8 101.6 129.8 94.1C129.8 71.9 152.3 71.9 159.7 71.9C180.2 71.9 197.3 79.8 209.3 94.7L210.3 96.1Z"
]

const SIMBOLO_VB = '0 0 192.32 207.10'
const SIMBOLO = [
  "M184.6 0.3C167.5 2.4 145.3 9.3 127.6 18.2C115.3 13.6 101.2 11.4 84.7 11.4C58.5 11.4 36.5 21.6 21.2 41.0C7.5 58.4 0.0 82.5 0.0 108.7L0.0 195.4L43.4 195.4L43.4 108.7C43.4 92.8 47.3 56.2 82.8 54.9C67.2 75.3 58.7 101.3 58.7 128.7C58.7 149.8 64.2 169.0 74.3 182.7C86.0 198.6 103.4 207.1 124.7 207.1C171.1 207.1 192.3 163.9 192.3 123.8C192.3 92.8 184.4 67.5 169.0 48.4C174.6 46.7 180.1 45.2 185.4 44.5L188.0 44.2L188.0 0.0ZM130.8 62.7C146.9 75.1 154.8 95.1 154.8 123.8C154.8 127.5 154.4 140.4 149.4 151.9C144.3 163.4 136.4 169.5 126.3 169.5C96.5 169.5 96.5 139.3 96.5 129.3C96.5 101.8 107.1 78.8 127.2 62.7L129.0 61.3Z"
]

// Logotipo "larc" (palavra). Altura em px; a largura acompanha a proporção.
export function LogoLarc({ altura = 28, cor = 'currentColor', titulo = 'LARC', style, className }) {
  const [, , w, h] = LOGO_VB.split(' ').map(Number)
  return (
    <svg viewBox={LOGO_VB} height={altura} width={altura * w / h} fill={cor} role="img" aria-label={titulo}
      style={{ display: 'block', ...style }} className={className}>
      {LOGO.map((d, i) => <path key={i} d={d} />)}
    </svg>
  )
}

// Símbolo (o laço). Tamanho = altura em px.
export function SimboloLarc({ tamanho = 28, cor = 'currentColor', titulo = 'LARC', style, className }) {
  const [, , w, h] = SIMBOLO_VB.split(' ').map(Number)
  return (
    <svg viewBox={SIMBOLO_VB} height={tamanho} width={tamanho * w / h} fill={cor} role="img" aria-label={titulo}
      style={{ display: 'block', ...style }} className={className}>
      {SIMBOLO.map((d, i) => <path key={i} d={d} />)}
    </svg>
  )
}
