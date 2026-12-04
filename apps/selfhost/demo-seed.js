const { createBounds } = require('../../src/fridge-bounds');
const PALETTES = [
  { light: '#ffdf6b', base: '#f7b731', dark: '#d18412' },
  { light: '#ff8f8f', base: '#eb4d4b', dark: '#a92d2b' },
  { light: '#8ed8ff', base: '#2d98da', dark: '#176796' },
  { light: '#91f2bf', base: '#20bf6b', dark: '#127a43' },
  { light: '#d7a4ff', base: '#8854d0', dark: '#56308a' },
  { light: '#ffbd8a', base: '#fa8231', dark: '#b65316' },
];

const REPO_URL = 'https://github.com/nacho-labs-llc/fridgeshare';

function letters(word, prefix, x, y, locked, width = 48, height = 52, gap = 8) {
  return Array.from(word, (label, index) => ({
    id: `${prefix}-${index}`, type: 'alphabet', label,
    x: x + index * (width + gap), y, width, height,
    rotation: (index % 3 - 1) * 0.025, locked,
    magnetStyle: 'classic', palette: { ...PALETTES[index % PALETTES.length] }, sizePreset: '',
  }));
}

// A child's drawing as real, editable pen strokes. Coordinates are relative to
// the board surface (352 x 202). Strokes stay above y=175 so the cat photo can
// overlap the bottom frame without covering any ink.
function doodles() {
  const stroke = (color, points, size = 4) => ({
    color, size, points: points.map(([x, y]) => ({ x, y })),
  });
  // Slightly wobbly hand-drawn circle.
  const ring = (color, cx, cy, r, size = 4) => stroke(color, Array.from({ length: 13 }, (_, i) => {
    const angle = (i / 12) * Math.PI * 2;
    const radius = r * (1 + 0.06 * Math.sin(i * 2.3));
    return [Math.round((cx + Math.cos(angle) * radius) * 10) / 10, Math.round((cy + Math.sin(angle) * radius) * 10) / 10];
  }), size);

  const ink = '#245c9c';
  const green = '#27825c';
  const coral = '#d65368';
  const sunny = '#e6a100';
  const brown = '#8a5a2b';

  return [
    // Sun with rays
    ring(sunny, 300, 36, 16),
    stroke(sunny, [[300, 12], [300, 4]], 3),
    stroke(sunny, [[323, 13], [329, 7]], 3),
    stroke(sunny, [[324, 36], [334, 36]], 3),
    stroke(sunny, [[277, 13], [271, 7]], 3),
    stroke(sunny, [[276, 36], [266, 36]], 3),
    // Cloud
    stroke('#6c8fc7', [[30, 40], [36, 30], [48, 28], [56, 34], [66, 28], [78, 32], [82, 42], [70, 46], [56, 44], [42, 46], [30, 40]], 3),
    // House: walls, roof, chimney, door, window
    stroke(ink, [[60, 170], [60, 112], [130, 112], [130, 170], [60, 170]]),
    stroke(ink, [[52, 114], [95, 78], [138, 114]]),
    stroke(ink, [[116, 92], [116, 76], [126, 76], [126, 100]], 3),
    stroke(coral, [[86, 170], [86, 138], [104, 138], [104, 170]]),
    stroke(ink, [[68, 124], [80, 124], [80, 136], [68, 136], [68, 124]], 3),
    // Garden: three flowers
    stroke(green, [[170, 170], [171, 140], [169, 120]]),
    ring(coral, 169, 112, 8),
    stroke(green, [[171, 150], [180, 144]], 3),
    stroke(green, [[205, 170], [204, 135], [206, 101]]),
    ring('#8854d0', 206, 92, 9),
    stroke(green, [[204, 152], [194, 146]], 3),
    stroke(green, [[240, 170], [241, 145], [239, 128]]),
    ring(sunny, 239, 120, 8),
    stroke(green, [[241, 158], [251, 150]], 3),
    // Wavy grass line
    stroke(green, [[140, 172], [158, 167], [176, 172], [194, 167], [212, 172], [230, 167], [248, 172], [266, 167], [284, 172], [302, 167], [320, 172], [340, 168]], 3),
    // The dog: body, legs, tail, head, ear, eye, and a small heart above
    stroke(brown, [[268, 142], [272, 132], [296, 130], [316, 132], [322, 142], [320, 160], [268, 160], [268, 142]]),
    stroke(brown, [[274, 160], [274, 172]]),
    stroke(brown, [[312, 160], [312, 172]]),
    stroke(brown, [[268, 140], [258, 128], [256, 120]]),
    ring(brown, 330, 126, 9),
    stroke(brown, [[324, 119], [321, 110], [328, 116]], 3),
    // Eye: two nearby points so the stroke has a valid length.
    stroke(ink, [[333, 124], [334, 125]], 4),
    stroke(coral, [[292, 106], [284, 98], [285, 92], [290, 92], [292, 95], [294, 92], [299, 92], [300, 98], [292, 106]], 3),
  ];
}

// All coordinates are item centers, as used by the real canvas renderer.
// Return new objects on every reset: edits must never mutate the seed template.
function createDemoSeed() {
  const note = (id, x, y, width, height, text, options = {}) => {
    const { locked = false, link, rotation = 0, paperStyle, color } = options;
    return {
      id, type: 'note', x, y, width, height, rotation, locked, text,
      paperStyle: paperStyle || (locked ? 'index-card' : 'yellow-sticky'),
      color: color || (locked ? '#f8f1dc' : '#ffe98a'),
      sizePreset: '', ...(link ? { link } : {}),
    };
  };
  const photo = (animal, x, y, width, height, rotation, caption, frameStyle = 'polaroid') => ({
    id: `demo-photo-${animal}`, type: 'polaroid', x, y, width, height,
    rotation, locked: false, src: `/api/demo-assets/${animal}.jpg`, caption,
    frameStyle, framePaletteIndex: 0, sizePreset: '',
  });
  const emoji = (id, glyph, x, y, size, rotation) => ({
    id, type: 'emoji', x, y, width: size, height: size, rotation, locked: false, emoji: glyph,
  });

  const seed = {
    theme: 'classic-white',
    items: [
      // Quiet locked info, top-left. Space below each note is kept clear for the link.
      // Copy is short so every line fits at the renderer's ~24px handwriting size.
      note('demo-welcome', 112, 152, 180, 115,
        'Public demo\nResets in 4h.\nInfo locked.', { locked: true, link: REPO_URL }),
      note('demo-project', 300, 138, 180, 115,
        'Get the code\nSelf-host free.\nInfo locked.', { locked: true, link: REPO_URL }),
      // Small masthead above the locked notes.
      ...letters('FRIDGESHARE', 'demo-heading', 60, 44, true, 30, 34, 4),

      // Meals and shopping, upper right. Widened to 200 so "Thu: soup too" stays on one line.
      note('demo-meals', 560, 190, 200, 200,
        'Dinners\nMon: pasta\nTue: tacos\nWed: soup\nThu: soup too', { rotation: 0.012 }),
      note('demo-groceries', 770, 190, 150, 170,
        'Milk\nEggs\nTortillas\nBasil', { paperStyle: 'grocery-list', color: '#fffdf0', rotation: -0.015 }),

      // Upcoming plans, lower right. Short lines fit 190x160 without wrapping.
      // Moved up so the dog photo keeps a paper gap below it.
      note('demo-plans', 585, 385, 190, 160,
        'This week\nThu: baking\nSat: Gran\nSun: picnic', { rotation: -0.02 }),
      note('demo-edit-me', 785, 390, 170, 130,
        'Move me!\nMovie at 8.\nPick a film.', { rotation: 0.025 }),

      // Kid's whiteboard drawing, center-left.
      { id: 'demo-whiteboard', type: 'dryEraseBoard', x: 255, y: 395, width: 380, height: 230,
        rotation: 0, locked: false, strokes: doodles() },

      // Photos along the bottom; the cat overlaps only the whiteboard's empty frame edge.
      // The dog sits ~30px below the plans note, shifted left so they do not stack.
      photo('cat', 135, 568, 140, 165, -0.03, 'Chief nap officer'),
      photo('dog', 540, 570, 135, 150, 0.025, 'Snack security', 'tape-corners'),

      // Small accents: two on empty note corners, one paw trail between the photos.
      emoji('demo-pizza', '🍕', 648, 282, 44, 0.08),
      emoji('demo-carrot', '🥕', 838, 276, 40, -0.08),
      emoji('demo-paw', '🐾', 345, 580, 34, 0.1),
    ],
  };
  seed.bounds = createBounds(seed.items);
  return seed;
}

module.exports = { createDemoSeed };
