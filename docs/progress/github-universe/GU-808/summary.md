# GU-808 — Orcamento de performance automatizado

## Estado

Implementacao e verificacao local concluidas. O runner self-hosted `gu-reference-gpu`
foi registrado e confirmado `online` no GitHub. A task permanece `TODO` somente ate o
workflow publicado produzir uma execucao verde do job `reference-gpu`.

## O que foi implementado

- Harness Playwright/WebGL deterministico com dois perfis: `smoke` e `reference`.
- Universo sintetico com 5.000.000 de estrelas carregadas e conjunto visivel explicito:
  8.192 no smoke por software; 500.000 no benchmark de GPU.
- Um draw call real por tile visivel de 8.192 estrelas, medido por
  `renderer.info.render.calls`.
- Boot medido ate o primeiro frame, pico de heap JS, memoria GPU estimada, FPS medio e
  p1 calculado sobre o 1% de frame-times mais lento.
- Gates falsificaveis e independentes para media, p1 e minimo de 100 amostras.
- CI em dois niveis: smoke em `ubuntu-latest`; gate 1080p no runner Windows rotulado
  `gu-reference-gpu`, restrito a PRs do proprio repositorio ou disparo manual.

## Baseline local da maquina de referencia

- GPU: NVIDIA GeForce GTX 1660
- Driver: 32.0.15.9186
- Renderer: ANGLE / Direct3D 11
- Viewport: 1920x1080
- Estrelas carregadas/visiveis: 5.000.000 / 500.000
- Draw calls: 62
- FPS medio/p1: 262,4 / 36,2
- Amostras: 7.582
- Boot ate primeiro frame: 1.003,7 ms
- Heap JS / GPU estimada: 91,9 MB / 8,1 MB

Resultado completo: `outputs/perf-reference.json`. O smoke por SwiftShader fica em
`outputs/perf-smoke.json`; seus numeros de FPS sao observados, mas deliberadamente nao
formam gate de hardware.

## Runner de referencia registrado

- Runner: `DANILOPC-gu-reference-gpu` (GitHub runner id 2)
- Versao: 2.336.0, pacote Windows x64 com SHA-256 oficial verificado
- Labels: `self-hosted`, `Windows`, `X64`, `gu-reference-gpu`
- Servico: instalado para `NT AUTHORITY\NetworkService` (SID `S-1-5-20`), mas
  `Manual` / `Stopped`
- Listener de medicao: `run.cmd` como `Danilo`, sessao grafica 1, `Listening for Jobs`

O nome canonico da conta foi necessario porque o instalador gravou o alias localizado
`AUTORIDADE NT\SERVICO DE REDE`; neste Windows em grupo de trabalho o Service Control
Manager tentou resolver esse texto via `NETLOGON` e retornou 1068. A troca de alias nao
mudou a identidade nem elevou privilegios: ambos resolvem para o SID `S-1-5-20`.

Uma tentativa pelo servico em Session 0 chegou ao Chromium, mas falhou a validacao dos
shaders (`VALIDATE_STATUS false`). O gate usa obrigatoriamente a sessao grafica: somente
ela fornece o renderer ANGLE / Direct3D11 da GTX 1660. O workflow usa `cmd` para os passos
de shell sem enfraquecer a politica PowerShell da maquina.

## Criterio -> evidencia

| Criterio | Evidencia |
|---|---|
| Playwright + WebGL carrega 5M | `perf.spec.js` valida `starsLoaded === 5_000_000`; ambos os JSONs registram a contagem |
| FPS medio e p1 no percurso | `perf-budget.js::computeFps`; `perf-reference.json` registra 7.582 amostras |
| Gate 50/30 a 1080p | `evaluateBudget`; testes de fronteira independentes; baseline local 262,4/36,2 |
| Memoria, draw calls e boot | `synthetic-universe.html`; baseline registra 91,9 MB JS, 8,1 MB GPU, 62 draws e 1.003,7 ms |
| Resultados versionados | `docs/progress/github-universe/GU-808/outputs/` |
| CI em PR que toca universe | `.github/workflows/universe-perf.yml`: smoke em todo PR relevante; GPU somente para codigo confiavel; runner exigido confirmado online |

## Nao objetivos

- Usar FPS de SwiftShader como aproximacao de GPU.
- Executar codigo de fork no computador self-hosted do owner.
- Reduzir os gates para fazer a medicao passar.
- Medir todas as 5M estrelas simultaneamente; o runtime carrega o universo e renderiza o
  conjunto visivel governado por tiles/LOD.

## Falsificabilidade

Nenhum teste identificado passa com o contrato quebrado: media abaixo de 50, p1 abaixo de
30 e menos de 100 amostras possuem testes independentes; contagem carregada/visivel,
draw calls reais, erro de shader, renderer por software e boot invalido falham alto no
harness. O smoke nao aplica o gate de FPS por desenho, mas executa os mesmos calculos e os
testes puros matam alteracoes nos limites.

## Pendencia externa

Publicar as mudancas da branch e obter uma execucao verde do job `reference-gpu`. So
entao `work/tasks.yaml` pode mudar para `DONE`.
