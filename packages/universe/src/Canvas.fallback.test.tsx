import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_FALLBACK_MESSAGE, UniverseCanvas } from './Canvas';

/**
 * Criterio 6: jsdom nao tem WebGL2RenderingContext, entao detectWebGL2() e false
 * e o fallback informativo aparece — nunca tela preta.
 */

const container = document.createElement('div');
document.body.appendChild(container);
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container.innerHTML = '';
});

describe('UniverseCanvas sem WebGL2 (fallback)', () => {
  it('renderiza fallback informativo com role=status em vez de tela preta', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(<UniverseCanvas />);
    });
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    expect(container.textContent).toContain(DEFAULT_FALLBACK_MESSAGE);
    expect(container.textContent).toContain('WebGL2');
  });

  it('aceita fallback customizado via prop', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(<UniverseCanvas fallback={<strong>GPU indisponivel</strong>} />);
    });
    expect(container.textContent).toBe('GPU indisponivel');
  });

  it('propaga className para o div do fallback', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(<UniverseCanvas className="universe-fallback" />);
    });
    expect(container.querySelector('.universe-fallback')).not.toBeNull();
  });
});