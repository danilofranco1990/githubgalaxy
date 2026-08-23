# Privacidade — GitHub Universe

Última revisao: 2026-08-13 (GU-404)

Este projeto visualiza dados **publicos** do GitHub: o universo é montado a partir
do GH Archive (licenca CC-BY-4.0) e eventualmente da API publica do GitHub para
resolucao de linguagem. Tudo o que aparece aqui ja era publico na origem.

Ainda assim, o universo descreve ~30M de pessoas reais que **nao pediram para
estar nele**. Por isso o projeto honra pedidos de remocao. Este documento
descreve o que é exibido, como sair do universo, o que sai e o que nao sai, e
como pedir.

## 1. O que e exibido

Para cada dev (quando presente nos dados): login, nome e avatar publicos da
conta, numero de commits publicos desde 2011-02-12 (o inicio do GH Archive),
atividade nos ultimos 12 meses, linguagens principais de seus repos e
organizacoes que participa. A UI deixa explicito que "commits totais" significa
"commits em pushes publicos desde 2011-02-12" — nunca o total de carreira.

Contas sem atividade nenhuma ha mais de 12 meses aparecem como corpo que so
atrai (regra visual do SDD). Contas sem nenhum evento ha 24 meses nao entram
no universo.

## 2. Sair do universo (opt-out)

**Canal de contato:** abra uma issue no repositorio
[github.com/danilofranco1990/githubgalaxy](https://github.com/danilofranco1990/githubgalaxy)
com o titulo começando em `[opt-out]`, informando o(s) login(s) GitHub que
devem sair. Issues publicas evitam cair em spam e deixam o pedido auditavel.

O que acontece depois:

1. O login entra na tabela `opt_outs` (migration 011) com a data do pedido e o
   canal de origem (`requested_at`, `source`).
2. No proximo build do universo, o estagio `apply-opt-out` roda **antes da
   espacializacao** (CLAUDE.md, regra 8) e remove o dev, seus repositorios
   (planetas), seus vinculos de organizacao e o papel de no central de orgs
   que ele ocupava.
3. Como os tiles (L6), os shards de detalhe (L7) e o indice de busca sao
   construidos **a partir da fatia do Postgres apos este estagio**, o dev nao
   aparece em lugar nenhum do universo — nem no mapa, nem na busca, nem nos
   detalhes. A exclusao antecede a geracao de qualquer artefato.
4. Logins sem linha correspondente (nunca sincronizados, ja excluidos ou
   renomeados) sao contados e logados pelo build — nunca descartados em
   silencio, e o mantenedor ve o aviso.

Prazos: remocoes entram no proximo build programado. Nao ha janela de
"garantia" de horas; o universo é reconstruido periodicamente (ingestao
horaria, rebuild de tiles diario).

## 3. O que NAO sai com o opt-out

- O **GH Archive** e a API publica do GitHub continuam contendo os dados —
  sao fontes que o projeto nao controla, licencadas CC-BY-4.0. O opt-out
  remove da **representacao servida** (o universo), nao da origem publica.
- O dev volta ao universo se o **login for removido de `opt_outs`** (re-inclusao
  por decisao do proprio mantenedor, tipicamente a pedido da mesma pessoa) e o
  proximo sync re-importar a conta do ClickHouse.
- Dados de **outras pessoas** que interagiram com os repos do dev (ex.: o
  proprio GitHub) seguem publicos na origem.

## 4. O que o projeto NAO faz

- Nao cria perfis de atividade por horario nem aquilo que nenhuma fonte
  isolada revelava alem do que ja e publico.
- Nao usa linguagem pejorativa sobre pessoas. Contas inativas sao descritas
  por caracteristicas observaveis ("sem atividade ha mais de 12 meses"), nunca
  por adjetivos.
- Nao exige login, nao coleta dados de visitantes e nao tem servidor de
  aplicacao (ADR-20260728-hospedagem).

## 5. Atribuicao da fonte

Dados do GH Archive sob **CC-BY-4.0** — atribuicao obrigatoria e visivel na UI,
nao apenas neste documento. Somente dados publicos sao usados.

## 6. Problemas alem do opt-out

Se o problema nao for "sair do universo" (ex.: dados incorretos, rotulagem
injusta, bug privacidade), abra uma issue normal no mesmo repositorio com o
titulo claro. Issues com `[opt-out]` no titulo tem prioridade de tratamento.