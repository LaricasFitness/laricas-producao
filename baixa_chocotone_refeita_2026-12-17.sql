-- Baixa de MP refeita para produções lançadas quando a ficha estava vazia (17/12/2026)
--  * 12/11 e 04/12: "Lata de Mini Pães de Mel | Chocotone" (LATA_MINI_CHOCO_12, inativa, sem ficha) passa a ser
--    "Lata de Mini Chocotone" (LATA_MINI_CHOCOTONE_8): é o mesmo produto.
--  * 19/11: MINI Chocotone de Doce de Leite (20) e de Pistache (20).
--  * 07/12 a 16/12: Lata de Mini Chocotone (54 latas).
-- O consumo é gravado na data original pela ficha atual (mesma conta de calcularConsumoMP em src/lib/producao.js).
-- O saldo (estoque_atual) só é debitado na MP que não foi contada depois do lançamento: a contagem posterior
-- já trouxe o saldo para o real. Em novembro quase tudo foi contado em 30/11, então quase nada é debitado.
-- Embalagem: a lata de 04/12 passa de uma embalagem para a outra (a de 12/11 ficou antes da contagem de 30/11).
-- Só roda uma vez: lançamento que já tem baixa fica de fora.
with alvo(id) as (values
  ('2d65e1f5-f028-442e-979c-25a792cfaa8f'::uuid), ('04b69810-5b92-454f-8698-1ed9cc56b24a'), ('8e4e3fe7-c63f-49eb-a582-872cafb731e6'),
  ('35909ce8-2456-48cc-b2df-fd70c54d9bd2'), ('207d7d1d-bfb2-4081-82ce-56a30c5a75e8'), ('c4a28769-2383-464b-82a3-59a8f29d46b0'),
  ('8eae8157-3222-492c-a3b8-50041f7ee78b'), ('b7589787-e8c9-4593-bfd9-91df5a796e99'), ('2ea2d5d9-2b65-4bb1-9f4a-3ca39ff81cd8'),
  ('d25ed893-480b-43cc-b166-b1638c622c7e'), ('5a0644cd-7476-44dc-b940-7acce526cc81')),
r as (
  select p.id, p.data_producao, p.quantidade, p.criado_em, e.codigo,
         case when e.codigo = 'LATA_MINI_CHOCO_12' then 'LATA_MINI_CHOCOTONE_8' else e.codigo end sku,
         case when e.codigo = 'LATA_MINI_CHOCO_12' then 'Lata de Mini Chocotone' else e.nome end nome
  from producao_diaria p join embalagens e on e.id = p.embalagem_id
  where p.id in (select id from alvo)
    and not exists (select 1 from mp_consumos c where c.producao_diaria_id = p.id)),
cons as (
  select r.id, r.data_producao, r.quantidade, r.criado_em, r.sku, r.nome, i.materia_prima_id mp,
         sum(c.quantidade_por_unidade * r.quantidade * i.quantidade
             / coalesce(nullif(pr.rendimento_real_medio, 0), coalesce(nullif(pr.rendimento_estimado, 0), 1) * (1 - coalesce(pr.perda_percentual, 0) / 100))) g
  from r join produto_composicao c on c.sku_produto = r.sku
         join preparacoes pr on pr.id = c.preparacao_id
         join preparacao_composicao i on i.preparacao_id = c.preparacao_id and i.materia_prima_id is not null
  group by 1, 2, 3, 4, 5, 6, 7),
troca as (
  update producao_diaria set embalagem_id = '0360657f-0333-4083-b341-88955f685d97'
  where id in (select id from r where codigo = 'LATA_MINI_CHOCO_12') returning id, data_producao),
emb as (
  update embalagens set estoque_atual = coalesce(estoque_atual, 0) + case when codigo = 'LATA_MINI_CHOCO_12' then 1 else -1 end,
         atualizado_em = now()
  where codigo in ('LATA_MINI_CHOCO_12', 'LATA_MINI_CHOCOTONE_8')
    and exists (select 1 from r where r.codigo = 'LATA_MINI_CHOCO_12' and r.data_producao = '2026-12-04')
  returning id),
ins as (
  insert into mp_consumos (materia_prima_id, quantidade, data_consumo, origem, sku_produto, quantidade_produzida, producao_diaria_id, descricao)
  select mp, g, data_producao, 'producao', sku, quantidade, id, nome || ' (' || quantidade || ' un) — baixa refeita (ficha corrigida depois)'
  from cons where g > 0 returning id),
deb as (
  select mp, sum(g) g from cons
  where g > 0
    and not exists (select 1 from conferencia_mp f where f.materia_prima_id = cons.mp and f.criado_em > cons.criado_em)
    and not exists (select 1 from mp_inventarios f where f.materia_prima_id = cons.mp and f.criado_em > cons.criado_em)
  group by mp),
upd as (
  update materias_primas m set estoque_atual = coalesce(m.estoque_atual, 0) - deb.g, atualizado_em = now()
  from deb where m.id = deb.mp returning m.id),
-- Retrato de CMV de novembro: o do mini chocotone ficou com R$ 0,05 (ficha vazia no dia). Usa o de dezembro.
hist as (
  insert into cmv_historico (mes, sku_produto, nome_produto, categoria, cmv_direto, cmv_real, overhead_unit, rendimento_usado)
  select '2026-11', sku_produto, nome_produto, categoria, cmv_direto, cmv_real, overhead_unit, rendimento_usado
  from cmv_historico where mes = '2026-12' and sku_produto in ('MINI_CHOCO_AVELA_30', 'MINI_CHOCO_DOCE_DE_LEITE_30', 'MINI_CHOCO_PISTACHE_30')
  on conflict (mes, sku_produto) do update set cmv_direto = excluded.cmv_direto, cmv_real = excluded.cmv_real
  returning sku_produto)
select (select count(*) from troca) latas_trocadas, (select count(*) from emb) embalagens_ajustadas,
       (select count(*) from ins) consumos_gravados, (select count(*) from upd) mps_debitadas, (select count(*) from hist) historico;
