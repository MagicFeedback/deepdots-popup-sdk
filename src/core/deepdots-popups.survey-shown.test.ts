import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeepdotsPopups } from './deepdots-popups';
import type { PopupRenderer } from '../platform/renderer';
import { mockPopupsApi, flushPopupsLoad } from './test-helpers';
import type { DeepdotsEventType, PopupDefinition } from '../types';

/**
 * Mostrado y completado van a analítica (`deepdots_survey_shown` / `deepdots_survey_completed`)
 * para poder calcular la participación (contestados / mostrados) en App Analytics (DD-633).
 * Antes solo iban como SHOWED/COMPLETED a la API de popups, que App Analytics no lee.
 */

type Emit = (type: DeepdotsEventType, surveyId: string, data?: Record<string, unknown>) => void;

class CapturingRenderer implements PopupRenderer {
  emit: Emit | null = null;
  showing = false;
  shows = 0;
  show(_surveyId: string, _productId: string, _actions: unknown, emit: Emit): void {
    this.emit = emit;
    this.showing = true;
    this.shows++;
  }
  hide(): void {
    this.showing = false;
  }
  isShowing(): boolean {
    return this.showing;
  }
}

const popup: PopupDefinition = {
  id: 'popup-1',
  title: 'p',
  message: '',
  triggers: [{ type: 'event', value: 'go' }],
  surveyId: 'survey-1',
  productId: 'product-1',
};

describe('deepdots_survey_shown / deepdots_survey_completed', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  async function setup(init: Record<string, unknown> = {}) {
    const renderer = new CapturingRenderer();
    const popups = new DeepdotsPopups();
    popups.setRenderer(renderer);
    mockPopupsApi([popup]);
    popups.init({ apiKey: 'k', ...init });
    await flushPopupsLoad();
    popups.autoLaunch();
    popups.flushAnalytics();
    return { popups, renderer };
  }

  const named = (popups: DeepdotsPopups, name: string) =>
    popups.previewAnalytics().events.filter((e) => e.name === name);

  it('al mostrarse el popup manda deepdots_survey_shown con survey y popup', async () => {
    const { popups, renderer } = await setup();

    popups.triggerEvent('go');

    expect(renderer.shows).toBe(1);
    const events = named(popups, 'deepdots_survey_shown');
    expect(events).toHaveLength(1);
    expect(events[0].params).toEqual({ survey_id: 'survey-1', popup_id: 'popup-1' });
  });

  it('no lo manda si el popup no llega a pintarse (otro popup abierto)', async () => {
    const { popups, renderer } = await setup();

    popups.triggerEvent('go');
    popups.triggerEvent('go');

    expect(renderer.shows).toBe(1);
    expect(named(popups, 'deepdots_survey_shown')).toHaveLength(1);
  });

  it('al completar el survey manda deepdots_survey_completed con survey y popup', async () => {
    const { popups, renderer } = await setup();
    popups.triggerEvent('go');

    renderer.emit!('survey_completed', 'survey-1', { action: 'completed' });

    const events = named(popups, 'deepdots_survey_completed');
    expect(events).toHaveLength(1);
    expect(events[0].params).toEqual({ survey_id: 'survey-1', popup_id: 'popup-1' });
  });

  it('un clic parcial no cuenta como mostrado ni completado', async () => {
    const { popups, renderer } = await setup();
    popups.triggerEvent('go');

    renderer.emit!('popup_clicked', 'survey-1', { action: 'partial' });

    expect(named(popups, 'deepdots_survey_shown')).toHaveLength(1);
    expect(named(popups, 'deepdots_survey_completed')).toHaveLength(0);
  });

  it('con el tracking desactivado no llega a analítica', async () => {
    const { popups, renderer } = await setup({ trackingEnabled: false });

    popups.triggerEvent('go');
    renderer.emit!('survey_completed', 'survey-1', { action: 'completed' });

    expect(renderer.shows).toBe(1);
    const names = popups.previewAnalytics().events.map((e) => e.name);
    expect(names).not.toContain('deepdots_survey_shown');
    expect(names).not.toContain('deepdots_survey_completed');
  });
});
