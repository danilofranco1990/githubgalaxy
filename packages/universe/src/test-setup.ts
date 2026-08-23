// Sem a flag, `act` do React 19 (usado nos testes de montagem) avisa e nao
// sincroniza o flush do ReactDOM. Vitest nao define isso automaticamente.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;