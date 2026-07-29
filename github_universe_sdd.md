# GitHub Universe — Software Design Document (SDD)

> Visualização 3D hiper-realista e navegável do ecossistema GitHub.  
> Desenvolvedores são estrelas, repositórios são planetas, linguagens são galáxias, organizações são constelações.

---

## Sumário

1. [Visão Geral](#1-visão-geral)
2. [Hierarquia do Universo](#2-hierarquia-do-universo)
3. [Classificação Estelar](#3-classificação-estelar)
4. [Sistema de Brilho](#4-sistema-de-brilho)
5. [Posicionamento Espacial](#5-posicionamento-espacial)
6. [Devs Poliglotas](#6-devs-poliglotas)
7. [Navegação e Níveis de Zoom](#7-navegação-e-níveis-de-zoom)
8. [Ramificações de Ranking](#8-ramificações-de-ranking)
9. [Stack Técnica](#9-stack-técnica)
10. [Estrutura de Squads](#10-estrutura-de-squads)
11. [Pipeline de Dados](#11-pipeline-de-dados)
12. [Schema do Snapshot JSON](#12-schema-do-snapshot-json)
13. [Sistema de LOD](#13-sistema-de-lod)
14. [Especificação Visual](#14-especificação-visual)
15. [Evolução do Universo](#15-evolução-do-universo)
16. [Riscos e Mitigações](#16-riscos-e-mitigações)
17. [Roadmap de Escalabilidade](#17-roadmap-de-escalabilidade)
18. [Decisões Pendentes](#18-decisões-pendentes)

---

## 1. Visão Geral

O **GitHub Universe** é uma visualização 3D navegável que transforma dados públicos do GitHub em um universo espacial imersivo. Cada desenvolvedor vive como uma estrela, seus repositórios orbitam como planetas, as linguagens de programação formam galáxias distintas e as organizações criam constelações visíveis no espaço.

### Escopo do MVP
- **10.000 desenvolvedores** iniciais (top por linguagem/stack)
- Backend com cache: servidor coleta, processa e serve snapshot do universo; cliente apenas renderiza
- Pipeline de dados automatizado com atualização diária via GitHub Actions
- Eventos real-time parciais (flash de commits, novos repos) via webhook ou polling leve
- Navegação 3D livre tipo Google Earth (zoom contínuo, fly-to, pan, rotate)
- Busca por desenvolvedor (fuzzy match + fly-to animation)
- Filtro por stack/linguagem (ghost mode nas galáxias não selecionadas)
- Ramificações de ranking (brilho galáctico, ascensão, constelação, supernova, massa, impacto)

---

## 2. Hierarquia do Universo

| Objeto | Representa | Métrica de Tamanho | Regra de Geração |
|--------|-----------|-------------------|------------------|
| **Galáxia** | Stack / Linguagem | Número de devs ativos | Cada linguagem única = galáxia com cor própria |
| **Nebulosa** | Trending topic / framework | Volume de repos com tags | Área densa dentro da galáxia |
| **Constelação** | Organização / Time | Número de membros + interseção de commits | Devs do mesmo org conectados por linhas para o nó central (owner ou dev mais ativo) |
| **Estrela** | Desenvolvedor | Proporcional a `sqrt(total_commits)` | Posição determinada por forças dentro da galáxia |
| **Planeta** | Repositório | Proporcional a `stars` do repo | Órbita procedural ao redor da estrela |
| **Lua** | Issue / PR ativo | — | Pequenos satélites orbitando o planeta |
| **Cometa** | Evento recente (push, release, star) | — | Partícula transitória entre objetos |
| **Buraco negro** | Conta inativa (>1 ano sem commit) | — | Atrai visualmente, sem luz própria |

### Paleta de Cores das Galáxias (Stacks)

| Linguagem | Cor Hex | Nota |
|-----------|---------|------|
| JavaScript | `#f7df1e` | Amarelo |
| TypeScript | `#3178c6` | Azul |
| Python | `#3776ab` | Azul-escuro |
| Rust | `#dea584` | Laranja-terra |
| Go | `#00add8` | Ciano |
| Java | `#b07219` | Marrom |
| C++ | `#f34b7d` | Rosa |
| Ruby | `#701516` | Vinho |
| PHP | `#4F5D95` | Roxo-acinzentado |
| Swift | `#ffac45` | Laranja |
| Outras | `#a1a1aa` | Cinza neutro |

---

## 3. Classificação Estelar

O sistema de cor é inspirado na **sequência principal estelar real**. A cor é determinada **exclusivamente** pelo histórico total de commits (massa). O tamanho da estrela é proporcional à raiz quadrada dos commits totais.

| Classe | Commits Totais | Cor | Visual | Tamanho Aprox. (zoom médio) |
|--------|---------------|-----|--------|----------------------------|
| **Anã azul** | 0 – 99 | `#3b82f6` | Pequena, quente, pouca massa | ~2–4px |
| **Anã branca** | 100 – 499 | `#e2e8f0` | Estável, na sequência principal | ~5–8px |
| **Gigante amarela** | 500 – 1.999 | `#facc15` | Visível de longe, atrai órbita de planetas | ~10–16px |
| **Gigante laranja** | 2.000 – 9.999 | `#f97316` | Grande, dominante na galáxia | ~18–28px |
| **Supergigante vermelha** | 10.000+ | `#dc2626` | Pode ser um dos maiores objetos do universo | ~30–60px |

> **Regra:** uma estrela nunca muda de cor. A cor é histórico de massa. O que muda é o brilho.

---

## 4. Sistema de Brilho

O brilho é **independente da cor** e reflete atividade recente (últimos 12 meses).

| Classe de Brilho | Commits (12m) | Efeito Visual | Significado |
|-----------------|---------------|---------------|-------------|
| **Classe Ia — Supernova** | 500+ | Intenso bloom, corona pulsante, raios visíveis | Dev em plena produção, provavelmente mantenedor ativo |
| **Classe Ib — Brilhante** | 200 – 499 | Bloom forte, halo ampliado | Dev muito ativo, contribuições regulares |
| **Classe II — Luminosa** | 50 – 199 | Glow moderado, halo visível | Dev ativo em ritmo saudável, side projects |
| **Classe III — Média** | 10 – 49 | Brilho suave, halo tênue | Dev ocasional, commits esporádicos |
| **Classe IV — Subbrilhante** | 1 – 9 | Quase sem glow, cor sólida | Conta dormente ou dev migrado |
| **Classe V — Anã negra** | 0 | Sem luz própria, cinza fosco | Conta abandonada, ainda visível no mapa |

> **Exemplo:** uma supergigante vermelha (10k+ commits totais) pode estar apagada (classe IV) se parou de commitar. Uma anã azul (50 commits totais) pode estar supernova (classe Ia) se é um dev iniciante em ritmo frenético.

---

## 5. Posicionamento Espacial

### Algoritmo de Forças

Cada estrela é posicionada dentro de sua galáxia através de um sistema de forças em 2D (plano da galáxia) com profundidade sutil (z):

```
força_resultante =
    atração_núcleo(dev.commits_total) +
    repulsão_mútua(dev, vizinhos) +
    atração_constelacional(dev, mesma_org) +
    deriva_poliglota(dev.linguagens_secundárias) +
    ruído_perlin(seed_dev)
```

| Força | Direção | Intensidade |
|-------|---------|-------------|
| **Atração ao núcleo** | Centro da galáxia | `k1 * sqrt(dev.commits_total)` — mais commits = mais próximo do centro |
| **Repulsão mútua** | Afastamento de vizinhos | `k2 / distância²` — mínimo de sobreposição baseado no tamanho da estrela |
| **Atração constelacional** | Centro do subcluster da org | `k3 * (commits_em_repos_compartilhados)` |
| **Deriva poliglota** | Direção da galáxia secundária | `k4 * (percentual_linguagem_secundária)` — sutil, máx. 15% da distância galáctica |
| **Ruído Perlin** | Aleatória local | `k5 * noise(x, y)` — evita alinhamentos artificiais |

### Distribuição Angular

O ângulo inicial de cada estrela em relação ao centro da galáxia usa o **ângulo dourado** (137.5° ou ~2.4 rad):

```
ângulo = (índice_dev * 137.5°) + noise_angular
```

Isso distribui as estrelas naturalmente, como sementes de girassol, evitando aglomerações artificiais.

### Galáxias

As galáxias têm **posições fixas no espaço**. Não se movem entre snapshots. Sua disposição no universo segue uma **espiral logarítmica** ou distribuição procedural baseada em ruído simplex para evitar padrões regulares.

---

## 6. Devs Poliglotas

### Algoritmo de Atribuição de Galáxia

```
1. Coletar todos os repos públicos do dev
2. Para cada repo, calcular % de commits por linguagem (GitHub API)
3. Identificar linguagem primária:

   SE linguagem_A > 60% dos commits:
      → vai para galáxia da linguagem_A

   SENÃO SE nenhuma linguagem > 40%:
      → usar linguagem do repo MAIS POPULAR (mais stars)
      → vai para galáxia desse repo

   SENÃO SE repos empatados em popularidade:
      → ZONA MISTA
```

### Zona Mista

Devs sem domínio claro ficam na **zona mista** — uma região do espaço entre galáxias, visualizada como nebulosas multicoloridas. Sua estrela exibe um **halo cromático** (gradiente das linguagens usadas) em vez de cor única.

---

## 7. Navegação e Níveis de Zoom

A navegação é livre e contínua, inspirada no Google Earth. Não há saltos abruptos — a transição é suave.

| Nível | Distância | O que se vê | Interação |
|-------|-----------|-------------|-----------|
| **Universo** | 10.000+ UA | Galáxias como manchas de luz coloridas, constelações como fios tênues | Pan livre, click em galáxia para fly-to |
| **Galáxia** | 500 – 10.000 UA | Estrelas individuais, nebulosas, buracos negros | Hover mostra nome, click em estrela para fly-to |
| **Sistema estelar** | 50 – 500 UA | Estrela central com corona, planetas orbitando em tempo real | Click em planeta para detalhes do repo |
| **Superfície** | < 50 UA | Planeta em primeiro plano, atmosfera, luas | Click em lua para issues/PRs, painel lateral com timeline |

### Detecção de Nível

O sistema detecta automaticamente o nível baseado na distância da câmera ao objeto mais próximo do centro do viewport.

### Fly-to Animation

Quando o usuário busca um dev ou clica em uma galáxia:
1. Calcula trajetória suave (curva de Bézier cúbica no espaço 3D)
2. Easing cinematográfico: `ease-in-out-cubic`
3. Duração proporcional à distância: `distância / 2000 * 1.5s` (mín. 0.8s, máx. 3s)
4. Durante o voo: HUD mostra velocidade e destino
5. Ao chegar: estrela destino pulsa 3x (halo expansivo)

---

## 8. Ramificações de Ranking

O usuário pode alternar entre **"lentes"** que reagem em tempo real no mesmo universo.

| Ranking | Escopo | Métrica | Efeito Visual |
|---------|--------|---------|---------------|
| **Brilho galáctico** | Por galáxia (stack) | Commits totais na linguagem | Destaca as maiores estrelas da galáxia ativa |
| **Ascensão** | Por galáxia | Commits últimos 12 meses | Estrelas com maior crescimento de brilho sobem de destaque |
| **Constelação** | Por organização | Soma de commits dos membros | Destaca a constelação mais brilhante; estrela mais brilhante de cada org ganha coroa |
| **Supernova** | Global | Crescimento de commits (último mês vs média) | Estrelas que "explodiram" recentemente ganham efeito de supernova temporário |
| **Massa** | Global | Commits totais (histórico) | As maiores estrelas do universo, independente de atividade atual |
| **Impacto** | Global | Stars recebidas nos repos do dev | "Influência gravitacional" — quanto o dev puxa outros para seus projetos |

> Ao alternar lentes, o universo não recarrega. Apenas os destaques, cores de ênfase e ordenações mudam com transição suave (0.5s).

---

## 9. Stack Técnica

| Camada | Tecnologia | Justificativa |
|--------|-----------|---------------|
| **3D Engine** | Three.js + React Three Fiber (`@react-three/fiber`, `@react-three/drei`) | Ecossistema maduro, shaders customizáveis, ótima comunidade |
| **Shaders** | GLSL custom + post-processing (`@react-three/postprocessing`: Unreal Bloom, SSAO) | Controle total sobre corona estelar, atmosfera de planetas, nebulosas |
| **Frontend** | Next.js 14 (App Router) + TypeScript | SSR para SEO, hydration do canvas 3D no cliente |
| **State Management** | Zustand | Leve, reativo, perfeito para sincronizar UI ↔ cena 3D |
| **Backend API** | Node.js + Fastify | Leve, rápido, ideal para servir JSON estático e webhooks |
| **Pipeline ETL** | Node.js (recomendado) ou Python | Manter consistência de linguagem com o backend; escolher uma e justificar |
| **Cache** | Redis (hot cache) + AWS S3 (snapshots versionados) | Redis para rate limiting e hot data; S3 para snapshots imutáveis |
| **Busca (cliente)** | Fuse.js | Fuzzy search leve no cliente sobre o snapshot |
| **Busca (escala futura)** | Meilisearch | Se o snapshot crescer além de 10MB de metadados |
| **Deploy Frontend** | Vercel | SSR/Edge para Next.js |
| **Deploy Backend** | Railway ou Fly.io | Simples, escalável, bom free tier |
| **CI/CD Pipeline** | GitHub Actions (cron diário) | Roda extractor → normalizer → classifier → spatializer → upload S3 |
| **Autenticação GitHub** | GitHub App (não PAT) | Rate limits maiores (15.000 req/hora vs 5.000), webhooks nativos |

---

## 10. Estrutura de Squads

O projeto é dividido em **4 squads** que trabalham em paralelo, com contratos de dados bem definidos.

### Squad Dados (Data Pipeline)

| | |
|---|---|
| **Responsável por** | Coleta, normalização, snapshot builder, pipeline diário, cache |
| **Input** | GitHub GraphQL API v4 |
| **Output** | Snapshot JSON versionado no S3 |
| **Tecnologias** | Node.js/Python, Redis, GitHub App OAuth, AWS S3 SDK |
| **Contrato** | Schema do snapshot JSON (definido na Seção 12) |

### Squad Universo (3D Engine)

| | |
|---|---|
| **Responsável por** | Renderização, shaders, navegação, LOD, câmera, fly-to |
| **Input** | Snapshot JSON do Squad Dados |
| **Output** | Cena 3D navegável no browser |
| **Tecnologias** | Three.js, React Three Fiber, GLSL, Zustand |
| **Contrato** | Consome snapshot JSON; emite eventos de seleção/hover para Squad Interface |

### Squad Interface (Frontend & UX)

| | |
|---|---|
| **Responsável por** | UI overlay, busca, filtros, painéis, rankings, onboarding |
| **Input** | Snapshot JSON + eventos do Squad Universo |
| **Output** | HUD funcional sobreposto ao canvas 3D |
| **Tecnologias** | Next.js, TypeScript, Zustand, Fuse.js |
| **Contrato** | Recebe eventos de seleção do canvas; envia comandos de fly-to e filtro |

### Squad Infra (DevOps & Backend)

| | |
|---|---|
| **Responsável por** | API, deploy, CDN, CI/CD, monitoramento, rate limiting |
| **Input** | Requisitos dos outros 3 squads |
| **Output** | Infraestrutura rodando, pipeline automatizado, métricas |
| **Tecnologias** | Fastify, Docker, GitHub Actions, Vercel, Railway/Fly.io |
| **Contrato** | Serve snapshot via CDN; recebe webhooks do GitHub; gerencia Redis |

### Diagrama de Interação entre Squads

```
┌─────────────────┐     GraphQL API      ┌─────────────────┐
│   GitHub API    │◄────────────────────►│   Squad Dados   │
│                 │                      │  (Data Pipeline)│
└─────────────────┘                      └────────┬────────┘
                                                  │
                                                  │ snapshot JSON
                                                  │ (S3)
                                                  ▼
┌─────────────────┐     snapshot JSON    ┌─────────────────┐
│  Squad Infra    │◄────────────────────►│ Squad Universo  │
│  (CDN/API)      │                      │   (3D Engine)   │
└─────────────────┘                      └────────┬────────┘
       ▲                                          │
       │                                          │ eventos
       │                                          │ (seleção/hover)
       │                                          ▼
       │                               ┌─────────────────┐
       │                               │ Squad Interface │
       │                               │  (Frontend/UX)  │
       │                               └────────┬────────┘
       │                                      │
       └──────────────────────────────────────┘
                    comandos (fly-to, filtro)
```

---

## 11. Pipeline de Dados

```
raw_github_data
    │
    ▼
┌─────────────┐
│  Extractor  │  → commits por linguagem, repos, orgs, timeline
└──────┬──────┘
       │
       ▼
┌─────────────┐
│  Normalizer │  → métricas escaladas (0–1)
└──────┬──────┘
       │
       ▼
┌─────────────┐
│  Classifier │  → cor + brilho + galáxia
└──────┬──────┘
       │
       ▼
┌─────────────┐
│ Spatializer │  → posição (x,y,z) via forças + ângulo dourado
└──────┬──────┘
       │
       ▼
┌──────────────┐
│Snapshot Builder│ → JSON do universo completo
└───────┬──────┘
        │
        ▼
   ┌─────────┐
   │  S3/CDN │  → cliente baixa snapshot
   └─────────┘
```

### Frequência de Update

| Dado | Fonte | Frequência | Estratégia |
|------|-------|-----------|------------|
| Lista de devs + repos | GitHub GraphQL API | Diária | Cache agressivo, background job |
| Commits por usuário | GitHub API | Diária | Cache com TTL de 24h |
| Stars/forks por repo | GitHub API | Diária | Cache com TTL de 24h |
| Linguagem primária | GitHub API | Semanal | Cache, raramente muda |
| Atividade recente (cometas) | GitHub API / Webhook | A cada 5 min / real-time | Cache curto |
| Posições no universo | Gerado localmente | Sob demanda | Derivado, não precisa cache separado |

---

## 12. Schema do Snapshot JSON

O snapshot é o **contrato central** entre todos os squads. Deve ser versionado e imutável.

```json
{
  "version": "1.0.0",
  "generated_at": "2026-07-28T00:00:00Z",
  "meta": {
    "total_devs": 10000,
    "total_repos": 45000,
    "total_orgs": 800,
    "languages": ["javascript", "python", "rust", "go", "typescript"]
  },
  "galaxies": [
    {
      "id": "galaxy_js",
      "name": "JavaScript",
      "color": "#f7df1e",
      "position": { "x": -300, "y": -200, "z": 0 },
      "stats": {
        "dev_count": 2500,
        "total_commits": 15000000,
        "total_repos": 12000
      }
    }
  ],
  "stars": [
    {
      "id": "star_sarah_dev",
      "login": "sarah-dev",
      "name": "Sarah Chen",
      "avatar_url": "https://...",
      "position": { "x": -320, "y": -180, "z": 5 },
      "galaxy_id": "galaxy_js",
      "star_class": {
        "color_class": "giant_yellow",
        "brightness_class": "Ia"
      },
      "metrics": {
        "commits_total": 1240,
        "commits_12m": 520,
        "repos_count": 8,
        "stars_received": 3400,
        "followers": 890
      },
      "orgs": ["frontend-heroes", "ui-masters"],
      "languages": {
        "primary": "JavaScript",
        "secondary": ["TypeScript", "CSS"],
        "percentages": { "JavaScript": 0.65, "TypeScript": 0.25, "CSS": 0.10 }
      },
      "planets": [
        {
          "id": "planet_repo_1",
          "name": "react-awesome-lib",
          "stars": 1200,
          "forks": 89,
          "language": "JavaScript",
          "orbit_radius": 25,
          "orbit_speed": 0.3,
          "moons": [
            { "id": "moon_issue_1", "type": "issue", "open_count": 12 },
            { "id": "moon_pr_1", "type": "pr", "open_count": 3 }
          ]
        }
      ]
    }
  ],
  "constellations": [
    {
      "id": "const_frontend_heroes",
      "name": "frontend-heroes",
      "member_ids": ["star_sarah_dev", "star_mike_js"],
      "center": { "x": -300, "y": -200, "z": 0 },
      "total_commits": 2130
    }
  ],
  "nebulas": [
    {
      "id": "nebula_react_ecosystem",
      "name": "React Ecosystem",
      "tags": ["react", "jsx", "frontend"],
      "galaxy_id": "galaxy_js",
      "position": { "x": -310, "y": -190, "z": 10 },
      "radius": 40,
      "density": 0.8
    }
  ],
  "black_holes": [
    {
      "id": "bh_old_account",
      "login": "inactive-dev",
      "last_commit": "2023-01-15",
      "position": { "x": 100, "y": 100, "z": -20 },
      "former_galaxy_id": "galaxy_py"
    }
  ]
}
```

---

## 13. Sistema de LOD

Embora o MVP seja 10k devs, o SDD deve prever escalabilidade.

| Fase | Quantidade | Estratégia de Render | Detalhe Visual |
|------|-----------|---------------------|----------------|
| **MVP** | 10.000 | Instanced mesh simples, bloom shader | Estrelas com glow, planetas como sprites, órbitas simplificadas |
| **Expansão 1** | 100.000 | Octree spatial indexing, frustum culling | LOD por distância: estrelas distantes = pontos, próximas = com glow e planetas |
| **Expansão 2** | 1.000.000 | GPU instancing + compute shader para posições | Galáxias inteiras como objetos agregados no zoom out, desagregam ao aproximar |
| **Visão completa** | 20–30M | Tile-based streaming (carrega chunks sob demanda) | Hiper-realista apenas no viewport; abstrações estatísticas fora dele |

### LOD por Distância da Câmera

| Distância | Estrela | Planetas | Luas |
|-----------|---------|----------|------|
| > 5.000 UA | Pixel colorido (instanced point) | Invisíveis | Invisíveis |
| 1.000 – 5.000 UA | Sprite com glow simples | Invisíveis | Invisíveis |
| 200 – 1.000 UA | Shader procedural com corona | Sprites orbitando | Invisíveis |
| 50 – 200 UA | Shader completo + animação | Esferas texturizadas | Sprites |
| < 50 UA | Máximo detalhe, raios cromáticos | Esferas com atmosfera (Fresnel) | Esferas visíveis com órbita |

---

## 14. Especificação Visual

### Estrelas
- **Shader:** procedural com noise (simplex/Perlin 3D) + bloom via `@react-three/postprocessing`
- **Corona:** animada com `sin(time * frequency + seed)` para pulsação orgânica
- **Raios:** visíveis apenas em classe Ia, usando geometry billboards rotacionadas
- **Highlight:** specular branco no topo-esquerdo da esfera (simula fonte de luz distante)

### Planetas
- **Geometria:** `SphereGeometry` com segmentos adaptativos (LOD)
- **Atmosfera:** Fresnel shader — cor mais intensa nas bordas, transparente no centro
- **Textura:** gerada proceduralmente baseada em metadados do repo (linguagem = paleta base, stars = intensidade)
- **Sombra:** baked shadow map ou simples gradiente radial no hemisfério inferior

### Órbitas
- **Formato:** elipses 3D (não círculos perfeitos)
- **Excentricidade:** `e = 0.05 + random() * 0.15` por planeta
- **Visual:** linha com fade (mais opaca próximo à estrela, transparente no afélio)
- **Animação:** planetas orbitam em tempo real, velocidade inversamente proporcional ao raio (Lei de Kepler simplificada)

### Nebulosas
- **Técnica:** billboards com parallax ou volumetric fog simplificado
- **Cores:** mistura das cores das estrelas próximas + cor da galáxia
- **Movimento:** drift lento (parallax) conforme a câmera se move

### Background
- **Skybox:** estrelas distantes procedurais (não imagem estática)
- **Milky Way:** banda de luz tênue no plano do universo, usando partículas com distribuição gaussiana
- **Deep space:** gradiente sutil de `#0a0a0f` para `#050510` no eixo Z

### Transições
- **Fly-to:** curva de Bézier cúbica no espaço 3D, easing `ease-in-out-cubic`
- **Duração:** proporcional à distância, mín. 0.8s, máx. 3s
- **Ghost mode:** quando um filtro é aplicado, galáxias não selecionadas fade para 15% de opacidade em 0.4s

---

## 15. Evolução do Universo

O universo não é estático. Ele "respira" conforme a atividade real no GitHub.

| Evento no GitHub | Efeito no Universo | Frequência de Update |
|-----------------|-------------------|---------------------|
| Novo commit | Flash de brilho temporário (2s) na estrela | Real-time (webhook) |
| Novo repo | Novo planeta "nasce" orbitando com animação de scale-up | Real-time (webhook) |
| Star recebido em repo | Planeta cresce levemente (scale +0.05), brilho sutil | Batch a cada 5 min |
| Mudança de linguagem primária | Estrela migra de galáxia (animação de viagem interestelar, 2s) | Diário (pipeline) |
| Conta abandonada (>1 ano sem commit) | Estrela apaga gradualmente — transição para anã negra em 30 dias | Diário (pipeline) |
| Conta deletada | Colapso em buraco negro: estrela encolhe, luz é absorvida, objeto vira cinza fosco | Sob demanda |
| Supernova (crescimento explosivo) | Efeito especial: corona expande, partículas emanam, dura 5s | Detectado pelo pipeline |

### Snapshot vs Real-time

- **Snapshot diário:** contém o estado base do universo (posições, tamanhos, cores, classes)
- **Eventos real-time:** aplicados como "deltas" sobre o snapshot em memória no cliente
- **Reconciliação:** a cada novo snapshot, o cliente faz merge suave (interpolação de posições e tamanhos)

---

## 16. Riscos e Mitigações

| Risco | Probabilidade | Impacto | Mitigação |
|-------|--------------|---------|-----------|
| **Rate limit GitHub** | Alta | Impossibilita coleta em escala | Usar GitHub App (15k req/hora), cache agressivo (Redis), múltiplas contas de serviço se necessário, backoff exponencial |
| **Performance 3D (frame drops)** | Média | Experiência ruim, abandono | Instanced rendering, LOD, WebWorker para spatialização, occlusion culling, lazy loading de chunks |
| **Privacidade / ToS GitHub** | Baixa | Projeto bloqueado ou banido | Apenas dados públicos, sem scraping abusivo, respeitar rate limits, documentar conformidade |
| **Complexidade visual (usuário perdido)** | Média | Baixa adoção | Tutorial contextual de 3 passos, "guias de viagem" pré-definidos, busca sempre visível, minimap |
| **Dados desatualizados** | Média | Universo não reflete realidade | Pipeline automatizado, alertas quando snapshot fica velho (>25h), indicador "last updated" na UI |
| **Tamanho do snapshot** | Média | Download lento, parse pesado | Compressão (gzip/brotli), paginação por galáxia, streaming progressivo |
| **GitHub API changes** | Baixa | Pipeline quebra | Monitorar changelog da API, testes de integração automatizados, fallback para REST se GraphQL muda |

---

## 17. Roadmap de Escalabilidade

| Fase | Timeline | Devs | Tecnologia Adicional | Milestone |
|------|---------|------|---------------------|-----------|
| **MVP** | M1–M2 | 10.000 | Stack base (Seção 9) | Universo navegável, busca, filtros, 1 lente de ranking |
| **Expansão 1** | M3–M4 | 100.000 | Octree, frustum culling, WebWorker spatializer | Todas as 6 lentes de ranking, constelações completas |
| **Expansão 2** | M5–M7 | 1.000.000 | GPU compute shaders, instanced rendering avançado, Meilisearch | Busca global instantânea, modos de visualização alternativos (2D, VR preview) |
| **Visão Completa** | M8–M12 | 20–30M | Tile-based streaming, CDN edge, microserviços | Todo GitHub ativo, real-time completo, API pública para terceiros |

---

## 18. Decisões Pendentes

Estas decisões precisam ser tomadas antes do início da implementação:

1. **Linguagem do Pipeline ETL:** Node.js (consistência com backend) ou Python (ecossistema de data science mais maduro)?
2. **Hospedagem do Backend:** Railway (mais simples) ou Fly.io (edge global, melhor para CDN de snapshots)?
3. **Banco de dados relacional:** necessário para o MVP? Ou S3 + Redis é suficiente para 10k devs?
4. **Sistema de autenticação de usuários:** o GitHub Universe terá login próprio ou será 100% anônimo?
5. **Frequência do snapshot:** diário é suficiente? Ou precisamos de snapshots incrementais a cada 6h?
6. **Estratégia de seleção dos 10k devs iniciais:** top por followers? por commits? por repos? mistura?
7. **Suporte a múltiplas plataformas:** apenas web, ou também desktop (Electron/Tauri) e mobile (React Native)?
8. **Monetização:** projeto open-source, freemium, ou SaaS pago? Isso afeta a arquitetura de rate limiting.

---

> **Documento version:** 1.0.0  
> **Last updated:** 2026-07-28  
> **Status:** Draft — aguardando decisões pendentes para v1.1.0
