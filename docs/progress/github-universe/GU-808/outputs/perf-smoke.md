# GU-808 — smoke performance result

Renderer: `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`

| Metric | Value | Contract |
|---|---:|---|
| Stars loaded | 5000000 | 5,000,000 |
| Stars visible | 8192 | deterministic LOD budget |
| FPS avg | 21.8 | >= 50 (not enforced on software runner) |
| FPS p1 | 9.2 | >= 30 (not enforced on software runner) |
| FPS samples | 155 | >= 100 |
| Boot to first frame | 819.9 ms | measured |
| JS memory peak | 87.5 MB | measured |
| GPU memory estimate | 0.1 MB | measured |
| Draw calls/frame | 1 | expected 1 |

Generated 2026-08-23T04:48:26.221Z from 74dee73+GU-808-working-tree.
