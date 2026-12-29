// Complete fallback catalog of RapidKL Klang Valley routes derived from
// api.data.gov.my GTFS static feeds (rapid-bus-kl & rapid-bus-mrtfeeder)
// plus extra kiosk routes. Used when GTFS is disabled, slow, or offline.

export const FALLBACK_KL_ROUTES = Object.freeze([
  // BRT
  ['B1000', 'SUNWAY LINE'],

  // Trunk (U*)
  ['U1510', '151'],
  ['U1708', '170'],
  ['U1710', '171'],
  ['U1730', '173'],
  ['U1800', '180'],
  ['U1900', '190'],
  ['U2000', '200'],
  ['U2018', '201'],
  ['U2020', '202'],
  ['U2200', '220'],
  ['U2220', '222'],
  ['U2500', '250'],
  ['U2510', '251'],
  ['U2538', '253'],
  ['U2548', '254'],
  ['U3000', '300'],
  ['U3020', '302'],
  ['U3030', '303'],
  ['U4000', '400'],
  ['U4200', '420'],
  ['U4210', '421'],
  ['U4500', '450'],
  ['U5410', '541'],
  ['U5800', '580'],
  ['U5810', '581'],
  ['U5900', '590'],
  ['U6000', '600'],
  ['U6028', '602'],
  ['U6400', '640'],
  ['U6418', '641'],
  ['U6500', '650'],
  ['U6510', '651'],
  ['U6520', '652'],
  ['U7508', '750'],
  ['U7510', '751'],
  ['U7520', '752'],
  ['U7538', '753'],
  ['U7548', '754'],
  ['U7700', '770'],
  ['U7718', '771'],
  ['U7720', '772'],
  ['U7800', '780'],
  ['U7828', '782'],
  ['U7830', '783'],
  ['U8210', '821'],
  ['U8220', '822'],
  ['U8518', '851'],

  // LRT / Local Feeder (T*)
  ['T2000', 'T200'],
  ['T2010', 'T201'],
  ['T2020', 'T202'],
  ['T2220', 'T222'],
  ['T2230', 'T223'],
  ['T2240', 'T224'],
  ['T2500', 'T250'],
  ['T2510', 'T251'],
  ['T3008', 'T300'],
  ['T3018', 'T301'],
  ['T3028', 'T302'],
  ['T3030', 'T303'],
  ['T3048', 'T304'],
  ['T3500', 'T350'],
  ['T3510', 'T351'],
  ['T4001', 'T400B'],
  ['T4068', 'T406'],
  ['T4069', 'T406B'],
  ['T4508', 'T450'],
  ['T5121', 'T512B'],
  ['T5718', 'T571'],
  ['T5800', 'T580'],
  ['T5810', 'T581'],
  ['T6000', 'T600'],
  ['T6010', 'T601'],
  ['T6030', 'T603'],
  ['T6040', 'T604'],
  ['T6050', 'T605'],
  ['T6400', 'T640'],
  ['T7158', 'T715'],
  ['T7190', 'T719'],
  ['T7210', 'T721'],
  ['T7220', 'T722'],
  ['T7250', 'T725'],
  ['T7280', 'T728'],
  ['T7290', 'T729'],
  ['T7530', 'T753'],
  ['T7548', 'T754'],
  ['T7568', 'T756'],
  ['T7620', 'T762'],
  ['T7640', 'T764'],
  ['T7650', 'T765'],
  ['T7740', 'T774'],
  ['T7760', 'T776'],
  ['T7790', 'T779'],
  ['T7800', 'T780'],
  ['T7810', 'T781'],
  ['T7820', 'T782'],
  ['T7860', 'T786'],
  ['T7870', 'T787'],
  ['T7880', 'T788'],
  ['T7890', 'T789'],
  ['T7900', 'T790'],
  ['T7910', 'T791'],
  ['T8500', 'T850'],

  // PJ City Bus & Nadiputra Putrajaya (P*)
  ['P0010', 'PJ01'],
  ['P0020', 'PJ02'],
  ['P0030', 'PJ03'],
  ['P0040', 'PJ04'],
  ['P0050', 'PJ05'],
  ['P0060', 'PJ06'],
  ['P1010', 'P101'],
  ['P1020', 'P102'],
  ['P1030', 'P103'],
  ['P1040', 'P104'],
  ['P1050', 'P105'],
  ['P1060', 'P106'],
  ['P1080', 'P108'],

  // Smart Selangor & Special Shuttles (S*)
  ['S0030', 'KJ01'],
  ['S0040', 'AJ01'],
  ['S0060', 'BTG1'],
  ['S0070', 'MPS1'],
  ['S0120', 'HLB2'],
  ['S1030', 'AJ2A'],
  ['S1040', 'AJ2B'],
  ['S1050', 'AJ03'],
  ['S1060', 'KJ02'],
  ['S1070', 'KJ03'],
  ['S1140', 'AJ04'],
  ['S1170', 'KJ04'],
  ['S1190', 'MPS2A'],
  ['S1390', 'MPS3'],
  ['S1490', 'MPS4'],
  ['S2060', 'BTG2'],
  ['S4020', 'SA02'],
  ['S4050', 'SA05'],
  ['S4070', 'SA07'],
  ['S4080', 'SA08'],
  ['S5010', 'MENARA PRASARANA'],
  ['S6060', 'PAVILION BUKIT JALIL (PAVBJ)'],
]);

export const EXTRA_KIOSK_ROUTES = Object.freeze([
  ['S0130', 'HLB3'],
  ['S6080', 'HWEC'],
  ['T7532', 'T753'],
  ['T7802', 'T780'],
  ['T7812', 'T781'],
]);

export const FALLBACK_MRT_FEEDER_ROUTES = Object.freeze([
  'T100', 'T101', 'T102', 'T103', 'T104', 'T105', 'T106', 'T107', 'T108', 'T109', 'T110',
  'T114', 'T115', 'T117', 'T121', 'T152', 'T154', 'T155', 'T180',
  'T305', 'T352',
  'T400', 'T401', 'T402', 'T407', 'T408', 'T409', 'T410', 'T411', 'T412', 'T413', 'T414',
  'T415', 'T416', 'T417', 'T418', 'T419',
  'T451', 'T453', 'T455', 'T457', 'T458', 'T459', 'T460', 'T461', 'T462', 'T463', 'T464', 'T465',
  'T504', 'T505', 'T506', 'T507', 'T509', 'T511',
  'T543', 'T544', 'T545',
  'T559', 'T560', 'T561', 'T565', 'T566', 'T567', 'T568', 'T569',
  'T585', 'T586', 'T587', 'T588', 'T589',
  'T772',
  'T801', 'T802', 'T803', 'T804', 'T805', 'T807', 'T808', 'T809', 'T810', 'T811', 'T812',
  'T813', 'T814', 'T815', 'T816', 'T817', 'T818', 'T821', 'T852',
]);

export function buildRouteCatalog({
  klRoutes = FALLBACK_KL_ROUTES,
  extraRoutes = EXTRA_KIOSK_ROUTES,
  mrtFeederRoutes = FALLBACK_MRT_FEEDER_ROUTES,
  includeMrtFeeder = true,
} = {}) {
  const routes = [];
  const seen = new Set();
  const routeLabels = new Map();

  const addRoute = (routeIdRaw, labelRaw) => {
    const routeId = String(routeIdRaw ?? '').trim().toUpperCase();
    if (!routeId) return;
    const label = String(labelRaw ?? '').trim().toUpperCase();
    if (label && !routeLabels.has(routeId)) {
      routeLabels.set(routeId, label);
    }
    if (!seen.has(routeId)) {
      seen.add(routeId);
      routes.push(routeId);
    }
  };

  for (const [routeId, shortName] of klRoutes) {
    addRoute(routeId, shortName || routeId);
  }
  for (const [routeId, shortName] of extraRoutes) {
    addRoute(routeId, shortName || routeId);
  }
  if (includeMrtFeeder) {
    for (const rawName of mrtFeederRoutes) {
      const name = String(rawName ?? '').trim().toUpperCase();
      if (!name) continue;
      // Subscribe to both bare GTFS-RT code (e.g. T400) and 5-char AVL form (T4000).
      addRoute(name, name);
      addRoute(`${name}0`, name);
    }
  }

  return { routes, routeLabels };
}
