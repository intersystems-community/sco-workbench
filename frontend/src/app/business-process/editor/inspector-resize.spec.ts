import { INSPECTOR_DEFAULT_WIDTH, INSPECTOR_MIN_WIDTH, clampInspectorWidth, loadInspectorWidth, saveInspectorWidth } from './inspector-resize';

describe('node details column width', () => {
  it('stays between the minimum and 60% of the window', () => {
    expect(clampInspectorWidth(100, 1440)).toBe(INSPECTOR_MIN_WIDTH);
    expect(clampInspectorWidth(2000, 1440)).toBe(864);
    expect(clampInspectorWidth(512.4, 1440)).toBe(512);
    expect(clampInspectorWidth(900, 400)).toBe(INSPECTOR_MIN_WIDTH); // a tiny window still allows the minimum
  });

  it('starts at the remembered width, else the default (narrower on small windows)', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(loadInspectorWidth(1440, storage)).toBe(INSPECTOR_DEFAULT_WIDTH);
    expect(loadInspectorWidth(1000, storage)).toBe(340);
    saveInspectorWidth(560, storage);
    expect(loadInspectorWidth(1440, storage)).toBe(560);
    expect(loadInspectorWidth(800, storage)).toBe(480); // re-clamped to the smaller window
    store.set('sco-workbench.bp.inspectorWidth', 'junk');
    expect(loadInspectorWidth(1440, storage)).toBe(INSPECTOR_DEFAULT_WIDTH);
  });
});
