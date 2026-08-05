@echo off
rem Comando real do criterio 3 com arquivo do formato novo (equivalente ao --window 1h do backlog,
rem que o CLI do GU-104 nao aceita). PGPORT=5433: container mapeia 5432 interno -> host 5433.
set PGPORT=5433
pnpm pipeline ingest --from 2026-08-03 --to 2026-08-03

rem Re-carga da janela impactada SEM re-download (ADR ponto 5, GU-109) - idempotente.
npx tsx scripts/reingest-window.ts --from 2026-08-02 --to 2026-08-02