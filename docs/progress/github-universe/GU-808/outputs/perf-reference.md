# GU-808 — reference performance result

Renderer: `ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 (0x00002184) Direct3D11 vs_5_0 ps_5_0, D3D11)`

| Metric | Value | Contract |
|---|---:|---|
| Stars loaded | 5000000 | 5,000,000 |
| Stars visible | 500000 | deterministic LOD budget |
| FPS avg | 262.4 | >= 50 (enforced) |
| FPS p1 | 36.2 | >= 30 (enforced) |
| FPS samples | 7582 | >= 100 |
| Boot to first frame | 1003.7 ms | measured |
| JS memory peak | 91.9 MB | measured |
| GPU memory estimate | 8.1 MB | measured |
| Draw calls/frame | 62 | expected 62 |

Generated 2026-08-23T04:48:08.402Z from 74dee73+GU-808-working-tree.
