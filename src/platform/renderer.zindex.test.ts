import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * DD-1100: la burbuja de chat del host (Intercom, Zendesk… en 2147483000) tapaba la X de un
 * popup abajo a la derecha, porque el contenedor iba con z-index 999999.
 */

vi.mock('../ui/renderPopup', () => ({ renderPopup: () => {} }));

const { BrowserPopupRenderer, POPUP_Z_INDEX } = await import('./renderer');

function show(renderer: InstanceType<typeof BrowserPopupRenderer>) {
  renderer.show('survey', 'product', undefined, () => {}, () => {});
}

describe('BrowserPopupRenderer · por encima de los widgets del host', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('el contenedor va con el z-index máximo, por encima de los chats de terceros', () => {
    const renderer = new BrowserPopupRenderer();
    renderer.init();
    const container = document.getElementById('deepdots-popup-container')!;
    expect(POPUP_Z_INDEX).toBe(2147483647);
    expect(Number(container.style.zIndex)).toBe(POPUP_Z_INDEX);
    expect(Number(container.style.zIndex)).toBeGreaterThan(2147483000);
  });

  it('al mostrarse pasa al final del body: con un empate de z-index gana el último', () => {
    const renderer = new BrowserPopupRenderer();
    renderer.init();
    const widget = document.createElement('div');
    widget.id = 'host-chat';
    widget.style.cssText = 'position:fixed;z-index:2147483647';
    document.body.appendChild(widget);
    expect(document.body.lastElementChild?.id).toBe('host-chat');

    show(renderer);

    expect(document.body.lastElementChild?.id).toBe('deepdots-popup-container');
    expect(document.querySelectorAll('#deepdots-popup-container')).toHaveLength(1);
  });
});
