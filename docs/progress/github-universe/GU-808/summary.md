# GU-808 — Orcamento de performance automatizado

## Estado

DONE. Implementacao, verificacao local e os dois niveis do workflow remoto foram
concluidos. O runner self-hosted `gu-reference-gpu` executou o gate de hardware em
sessao grafica e o GitHub Actions publicou os dois artefatos de medicao.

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

## Baseline remoto confirmado

- Run: `32634081599` (`3366e41`; merge testado `e281562`)
- GPU job: `97181406768`, PASS em 4m31s
- Renderer: ANGLE / NVIDIA GeForce GTX 1660 / Direct3D11
- Estrelas carregadas/visiveis: 5.000.000 / 500.000
- FPS medio/p1: 260,9 / 33,9; 7.432 amostras
- Boot: 1.200,8 ms; heap JS: 91,9 MB; GPU estimada: 8,1 MB; 62 draws
- Smoke job: `97181406999`, PASS em 50s; 5.000.000 / 8.192; 144 amostras;
  18,7 / 6,7 FPS observacionais em SwiftShader; 1 draw
- Artefatos: `gu-808-reference-e281562...` (id 9491870955) e
  `gu-808-smoke-e281562...` (id 9491832969)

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
| Playwright + WebGL carrega 5M | `perf.spec.js` valida `starsLoaded === 5_000_000`; ambos os jobs remotos registram a contagem |
| FPS medio e p1 no percurso | `perf-budget.js::computeFps`; job GPU registra 260,9/33,9 em 7.432 amostras |
| Gate 50/30 a 1080p | `evaluateBudget`; testes de fronteira independentes; job `97181406768` verde sem reduzir os limites |
| Memoria, draw calls e boot | `synthetic-universe.html`; job GPU registra 91,9 MB JS, 8,1 MB GPU, 62 draws e 1.200,8 ms |
| Resultados versionados | `docs/progress/github-universe/GU-808/outputs/` |
| CI em PR que toca universe | `.github/workflows/universe-perf.yml`; run remoto `32634081599`: smoke e GPU verdes, GPU somente para codigo confiavel |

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

## Evidencia remota e estabilidade

- Workflow: https://github.com/danilofranco1990/githubgalaxy/actions/runs/32634081599
- GPU: https://github.com/danilofranco1990/githubgalaxy/actions/runs/32634081599/job/97181406768
- Smoke: https://github.com/danilofranco1990/githubgalaxy/actions/runs/32634081599/job/97181406999
- CI comum no mesmo SHA: runs `32634079292` (push) e `32634081590` (PR), todos os
  jobs verdes.

O primeiro attempt do job GPU mediu media 256,1 / p1 27,3 e falhou corretamente. O
rerun com a maquina de referencia livre mediu 260,9 / 33,9 e passou sem qualquer
alteracao nos gates 50/30. Isso confirma que o teste nao mascara regressao e documenta
a condicao operacional: executar o gate sem carga grafica concorrente.
