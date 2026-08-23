# Runner de referencia — GU-808

## Perfil pinado

| Item | Valor |
|---|---|
| Sistema | Windows x64 |
| GPU | NVIDIA GeForce GTX 1660 |
| Driver | 32.0.15.9186 |
| Renderer esperado | ANGLE / Direct3D 11; nunca SwiftShader |
| Node | 22 |
| pnpm | 10.32.1 |
| Playwright | 1.62.1 |
| Chromium | 151.0.7922.34 |
| Viewport | 1920x1080, deviceScaleFactor 1 |

Labels obrigatorios do runner:

`self-hosted`, `Windows`, `X64`, `gu-reference-gpu`

## Instalacao ativa (2026-08-23)

- Runner GitHub: `DANILOPC-gu-reference-gpu` (id 2), estado `online`.
- Runner application: 2.336.0 em `C:\actions-runner-githubgalaxy`.
- Servico Windows instalado como `NT AUTHORITY\NetworkService` (SID `S-1-5-20`),
  mas configurado como `Manual` e mantido `Stopped`.
- Listener de referencia iniciado por `run.cmd` como `Danilo`, na sessao grafica 1. O
  processo precisa permanecer ativo e a sessao do Windows precisa continuar conectada.
- O pacote oficial Windows x64 foi validado contra o SHA-256 publicado antes da extracao.
- O listener confirmou sessao no broker e `Listening for Jobs`.

O modo servico roda em Session 0. Nessa sessao o Chromium iniciou, mas o Three.js retornou
`VALIDATE_STATUS false` ao compilar o programa WebGL; por isso o servico nao e um ambiente
valido para o gate de GPU. Na sessao interativa o renderer esperado e ANGLE / D3D11.

## Seguranca

O job de GPU nunca executa codigo de fork. O workflow permite o runner self-hosted apenas
para PR cuja origem seja este mesmo repositorio ou para `workflow_dispatch`. Tokens de
registro e arquivos `_diag` nao entram no repositorio.

## Procedimento de registro

1. Autenticar novamente o GitHub CLI com a conta owner: `gh auth login -h github.com`.
2. Em GitHub > Settings > Actions > Runners, criar um runner Windows x64 para o repositorio.
3. Instalar em diretorio dedicado e adicionar o label customizado `gu-reference-gpu`.
4. Manter o servico Windows parado/manual e, apos entrar no Windows, iniciar
   `C:\actions-runner-githubgalaxy\run.cmd` na sessao grafica.
5. Confirmar `Listening for Jobs`, manter a sessao conectada e disparar
   `Universe performance`.
6. Confirmar no artefato que o renderer contem `Direct3D11` e nunca `SwiftShader`.

## Condicoes da medicao

- Nao executar jogos, renderizadores ou outro benchmark simultaneamente.
- Manter energia em alto desempenho e driver registrado acima; mudanca de driver exige
  novo baseline versionado.
- O benchmark carrega 5M estrelas em memoria e renderiza 500k visiveis em 62 tiles/draws.
- O percurso dura 30s para estabilizar o 1% low contra ruido do agendador.
- Gate: FPS medio >= 50, p1 >= 30 e pelo menos 100 amostras.
