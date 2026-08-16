// Entrypoint da worker_thread do GU-504 — envolve o nucleo logico
// (createWorkerCore, a FONTE UNICA compartilhada com o pool fake dos testes)
// no parentPort. A config vem pela workerData (estrutura clonada — seed e
// calibracao identicas em todo worker). Execucao sincrona do passo dentro do
// handler: nenhum Atomics.wait, nenhum lock — o sincronismo e por mensagem.
import { parentPort, workerData } from 'node:worker_threads';
import { createWorkerCore } from './parallel-core.js';
import type { ForceConfig } from './config.js';
import type { WorkerRequest } from './parallel-core.js';

const port = parentPort;
if (port === null) {
  throw new Error('parallel-worker: sem parentPort (deve rodar em worker_thread)');
}

const config = (workerData as { config: ForceConfig }).config;
const handle = createWorkerCore(config);

port.on('message', (request: WorkerRequest) => {
  const response = handle(request);
  if (response !== null) {
    port.postMessage(response);
  }
});
