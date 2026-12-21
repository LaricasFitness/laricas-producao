-- Engenharia de cardápio (Custos › Engenharia de cardápio): vendas por item do cardápio, por mês e canal.
-- iFood, 99 Food e Keeta vêm do relatório "Itens vendidos" da Saipos filtrado pelo canal (Bela Vista);
-- Site, da Shopify; Clube, Mercado Livre e Revenda, dos pedidos do Bling. Cada envio substitui o mês × canal.
-- valor = preço cheio × quantidade (antes de cupons e promoções; o desconto entra no custo do canal).

CREATE TABLE IF NOT EXISTS cardapio_vendas (
  id           bigserial PRIMARY KEY,
  mes          text NOT NULL CHECK (mes ~ '^\d{4}-\d{2}$'),
  canal        text NOT NULL,
  item         text NOT NULL,                 -- nome do item no cardápio do canal
  sku          text,                          -- código do produto, quando a fonte manda (Shopify, Bling)
  qtd          numeric(12,2) NOT NULL DEFAULT 0,
  valor        numeric(12,2) NOT NULL DEFAULT 0,
  fonte        text,                          -- saipos | shopify | bling
  periodo      text,                          -- dias cobertos pelo envio (ex.: 01/12 a 21/12)
  importado_em timestamptz DEFAULT now(),
  UNIQUE (mes, canal, item)
);
CREATE INDEX IF NOT EXISTS cardapio_vendas_mes ON cardapio_vendas (mes, canal);

ALTER TABLE cardapio_vendas ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS public_all ON cardapio_vendas;
CREATE POLICY public_all ON cardapio_vendas FOR ALL USING (true) WITH CHECK (true);

-- Conferência
SELECT (SELECT count(*) FROM pg_policies WHERE tablename = 'cardapio_vendas') AS politicas,
       (SELECT count(*) FROM cardapio_vendas) AS linhas;
