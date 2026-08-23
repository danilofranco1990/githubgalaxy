// Registro do loader tsx para worker_threads — GU-504.
//
// worker_threads executa o arquivo do worker num processo filho que NAO
// herda os hooks de ESM/TS do processo pai: `--import tsx` (CLI) nao registra
// nada no isolate do worker (Node 22.x — ERR_UNKNOWN_FILE_EXTENSION ao carregar
// .ts). Este arquivo (JS puro) chama register() de 'tsx/esm/api' quando usado
// via `execArgv: ['--import', <file://.../register-worker.mjs>]` — validado por
// spike sob tsx CLI E vitest (Node v22.13.1, tsx 4.23.1).
import { register } from 'tsx/esm/api';

register();
