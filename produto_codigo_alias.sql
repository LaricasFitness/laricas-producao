-- Código antigo/duplicado do Bling → código do produto no sistema (17/12/2026)
-- Pedidos antigos guardam o código do dia da venda; cadastros duplicados (Shopify) usam outro código.
-- O custo pela ficha (custoPorSku em src/lib/cmv.js) procura aqui quando o código não existe no sistema.
-- Sem tela: manutenção direto no banco.
create table if not exists produto_codigo_alias (
  codigo_antigo text primary key,
  codigo_atual  text not null,
  observacao    text,
  criado_em     timestamptz not null default now()
);

alter table produto_codigo_alias enable row level security;
-- O sistema só lê; inclusão e alteração são feitas por SQL no editor do Supabase
drop policy if exists leitura on produto_codigo_alias;
create policy leitura on produto_codigo_alias for select using (true);

insert into produto_codigo_alias (codigo_antigo, codigo_atual, observacao) values
  ('LATA_MINI_CHOCO_12',             'LATA_MINI_CHOCOTONE_8',      'código antigo da lata de mini chocotone (8 minis)'),
  ('CHOCOTONE_AVELA_100',            'PM_CHOCO_AVE_100',           'cadastro duplicado no Bling (Shopify)'),
  ('CHOCOTONE_BRIGADEIRO_100',       'PM_CHOCO_BRI_100',           'cadastro duplicado no Bling (Shopify)'),
  ('CHOCOTONE_DOCE_DE_LEITE_100',    'PM_CHOCO_DOCE_DE_LEITE_100', 'cadastro duplicado no Bling (Shopify)'),
  ('CHOCOTONE_PISTACHE_100',         'PM_CHOCO_PISTACHE_100',      'cadastro duplicado no Bling (Shopify)'),
  ('PM_CHOCOTONE_BRIGADEIRO_100',    'PM_CHOCO_BRI_100',           'cadastro duplicado no Bling'),
  ('PM_CHOCOTONE_DOCE_DE_LEITE_100', 'PM_CHOCO_DOCE_DE_LEITE_100', 'cadastro duplicado no Bling')
on conflict (codigo_antigo) do update set codigo_atual = excluded.codigo_atual, observacao = excluded.observacao;
