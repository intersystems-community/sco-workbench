import { clipRoute, clipToOutline, hexagonCut, isShaped, nameAnchor, rhombusSlant, shapePoints } from './node-shape';

const box = { x: 0, y: 0, width: 200, height: 100 };
const onDiamond = (p: { x: number; y: number }) => Math.abs(p.x - 100) / 100 + Math.abs(p.y - 50) / 50;

describe('node shapes', () => {
  it('If is a diamond, Switch a hexagon, Start and Recommendation stay boxes', () => {
    expect(isShaped('if')).toBe(true);
    expect(isShaped('switch')).toBe(true);
    expect(isShaped('start')).toBe(false);
    expect(isShaped('leaf')).toBe(false);
    expect(shapePoints('if', 200, 100, 0)).toBe('100,0 200,50 100,100 0,50');
    const c = hexagonCut(200);
    expect(shapePoints('switch', 200, 100, 0)).toBe(`${c},0 ${200 - c},0 200,50 ${200 - c},100 ${c},100 0,50`);
    expect(shapePoints('leaf', 200, 100)).toBeNull();
  });

  it('an edge leaving straight down meets the diamond at its bottom point, and the hexagon at its flat side', () => {
    expect(clipToOutline(box, 'if', { x: 100, y: 300 })).toEqual({ x: 100, y: 100 });
    expect(clipToOutline(box, 'switch', { x: 100, y: 300 })).toEqual({ x: 100, y: 100 });
    expect(clipToOutline(box, 'leaf', { x: 100, y: 300 })).toBeNull();
  });

  it('a slanted edge meets the diamond on its outline, inside the box', () => {
    const p = clipToOutline(box, 'if', { x: 300, y: 250 })!;
    expect(onDiamond(p)).toBeCloseTo(1, 6);
    expect(p.x).toBeLessThan(200);
    expect(p.y).toBeLessThan(100);
    const h = clipToOutline(box, 'switch', { x: 400, y: 50 })!; // straight right: the hexagon's point
    expect(h).toEqual({ x: 200, y: 50 });
  });

  it('clipRoute moves only the ends that touch a shaped node', () => {
    const route = [{ x: 100, y: 100 }, { x: 100, y: 150 }, { x: 60, y: 200 }];
    const out = clipRoute(route, { box, kind: 'leaf' }, { box: { x: 10, y: 200, width: 100, height: 60 }, kind: 'if' });
    expect(out[0]).toEqual({ x: 100, y: 100 });
    expect(out[1]).toEqual({ x: 100, y: 150 });
    expect(Math.abs(out[2]!.x - 60) / 50 + Math.abs(out[2]!.y - 230) / 30).toBeCloseTo(1, 6);
  });

  describe('Workflow is a rhombus leaning right', () => {
    const c = rhombusSlant(200);
    /** On the outline: on the top or bottom edge, or on a slanted side. */
    const onRhombus = (p: { x: number; y: number }) => {
      const x = p.x - 100;
      const y = p.y - 50;
      const side = Math.abs(x + (c / 2) * (y / 50)) - (100 - c / 2);
      return Math.abs(Math.abs(y) - 50) < 1e-6 || Math.abs(side) < 1e-6;
    };

    it('its outline: the top shifted right of the bottom by the slant', () => {
      expect(isShaped('workflow')).toBe(true);
      expect(c).toBeGreaterThan(0);
      expect(shapePoints('workflow', 200, 100, 0)).toBe(`${c},0 200,0 ${200 - c},100 0,100`);
    });

    it('edges meet its flat bottom and top straight on, and its slanted sides on the outline', () => {
      expect(clipToOutline(box, 'workflow', { x: 100, y: 300 })).toEqual({ x: 100, y: 100 });
      expect(clipToOutline(box, 'workflow', { x: 100, y: -200 })).toEqual({ x: 100, y: 0 });
      // Straight right at mid-height: the right side's middle, c/2 inside the box.
      expect(clipToOutline(box, 'workflow', { x: 500, y: 50 })).toEqual({ x: 200 - c / 2, y: 50 });
      for (const toward of [{ x: 400, y: 200 }, { x: -300, y: 120 }, { x: 350, y: -90 }, { x: -200, y: -300 }]) {
        const p = clipToOutline(box, 'workflow', toward)!;
        expect(onRhombus(p), JSON.stringify({ toward, p })).toBe(true);
        expect(p.x).toBeGreaterThanOrEqual(-1e-9);
        expect(p.x).toBeLessThanOrEqual(200 + 1e-9);
      }
    });
  });

  it("a node's name sits above its top-left corner; a diamond's is tucked against its upper-left edge", () => {
    const b = { x: 100, y: 200, width: 240, height: 120 };
    expect(nameAnchor('switch', b)).toEqual({ x: 100, y: 198, hang: 'above' });
    expect(nameAnchor('leaf', b)).toEqual({ x: 100, y: 198, hang: 'above' });
    const a = nameAnchor('if', b);
    expect(a.hang).toBe('tucked');
    // Just outside the edge from (100, 260) to (220, 200): above-left of its midpoint (160, 230).
    expect(a.x).toBeLessThan(160);
    expect(a.y).toBeLessThan(230);
    expect(Math.hypot(a.x - 160, a.y - 230)).toBeCloseTo(2, 5);
  });
});
