// Personal marks stay with the agent across Views. Only an agent id and a preset id are saved.
import { HUES } from './colors.js';
import { EXTRA_DECORATION_ROWS, BASE_DECORATION_TAGS } from './decorations_sets.js';
import { app } from './state.js';
import { el, store, svg } from './util.js';

// The same little enamel pins appear in the picker and on the map. Each layer is [fill, path, outline].
const classics = [
  ['crown', 'Crown', [
    ['#ffce45', 'M4.5 19 2 6l6 4 4-7 4 7 6-4-2.5 13Z', '#96500b'],
    ['#fff4a4', 'M4 9l2 1.4L7 15H5zm6 1.8L12 6l.8 1.5L11 11Z'],
    ['#f19818', 'M4.5 16h15v4h-15z', '#96500b'],
    ['#dc3853', 'm12 10 2.2 2.6L12 15l-2.2-2.4Z'],
    ['#fff4a4', 'M6 17h12v1H6z']
  ]],
  ['flame', 'Flame', [
    ['#ff692a', 'M10 2c7 2 8 7 7 10 2-1 2.5-2.4 2.5-3.5C25 17 18 22 12 22S1 16 5 9c0 2 1 3 2 3 0-5 5-5 3-10Z', '#b02d19'],
    ['#ffcc32', 'M13 8c6 7 4.5 13-1 13s-6-5-4-7c0 1 .5 1.5 1 2 0-3 4-4 4-8Z'],
    ['#fff6b4', 'M13 14c0 3 2 3 1 5.5-1.4 2.5-5 1-4-1 1-2 2-1.5 3-4.5Z']
  ]],
  ['heart', 'Heart', [
    ['#ff5385', 'M12 21C10 19 2 14 2 9a5.5 5.5 0 0 1 10-3 5.5 5.5 0 0 1 10 3c0 5-8 10-10 12Z', '#a71c51'],
    ['#e72c65', 'M4 12q6 6 8 5 5-2 9-8-1 4-9 11Z'],
    ['#ffe0ef', 'M4.5 10Q4 5 9 6L8 8Q6.5 7.5 6 10Z']
  ]],
  ['orbit', 'Orbit', [
    ['#a57bff', 'M4.5 12a7.5 7.5 0 1 0 15 0 7.5 7.5 0 1 0-15 0', '#50269f'],
    ['#7145db', 'M7 16q8 0 10-9 4 4 0 9t-10 0'],
    ['#f4cdff', 'M6 12q1-6 7-6l-2 2q-2 0-3 3Z'],
    ['#ffde8b', 'M5 12C-9 26 36 4 18 8l1 2c6-1-18 11-14 4Z', '#59329b'],
    ['#fff6be', 'M4 1l1 2 2 1-2 1-1 2-1-2-2-1 2-1zm16 15 1 2 2 1-2 1-1 2-1-2-2-1 2-1Z']
  ]],
  ['bolt', 'Bolt', [
    ['#54dbff', 'M11 2h8l-5 7h6L8 22l2.5-9H4Z', '#144caa'],
    ['#f0ffff', 'M12 3h4l-5 7H7.5Z'],
    ['#2684fa', 'M13 10h5l-8 9 4-7z'],
    ['#329eff', 'm3 4 4 3-1 1-4-2zm15 12 4 3 1-2-4-2Z']
  ]],
  ['christmas', 'Christmas', [
    ['#9d5123', 'M10 17h4v6h-4Z'],
    ['#1fb371', 'M12 3 5 11h3l-5 5h4l-5 4h20l-5-4h4l-5-5h3Z', '#076342'],
    ['#fff5d2', 'M6 12q5 1 10-3l1 1q-5 4-12 3zm-1 5q7 0 13-4l1 1q-5 4-15 4Z'],
    ['#ff3550', 'M9 11a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0m5 4a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0m-7 2a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0'],
    ['#ffd43c', 'm12 0 1.3 2.7 3 .4-2.2 2.1.5 3L12 6.8 9.4 8.2l.5-3-2.2-2.1 3-.4Z', '#b9770a']
  ]]
];

const garden = [
  ['mushroom', 'Mushroom', [
    ['#ffedc5', 'M9 12h6c-1 4 6 10-3 10s-2-6-3-10Z', '#8c4829'],
    ['#efb473', 'M9.5 14h5l1 6q-2 2-5 1 4-1 2-4l-4-.5Z'],
    ['#ff4944', 'M2 12a10.2 10.2 0 0 1 20 0c1 4-21 4-20 0Z', '#a1202e'],
    ['#d42439', 'M3 12q15 2 16-5 5 7-7 7-8 0-9-2Z'],
    ['#fff8d8', 'M8.5 6a3 2.5 0 1 0 6 0 3 2.5 0 1 0-6 0M4 11q0-3 2-3a2 2 0 1 1-2 3m12-1a2 2 0 1 0 4 0 2 2 0 1 0-4 0'],
    ['#fff', 'M9.8 19q.4-2 1.4-1.3v2q-1.5.7-1.4-.7Z']
  ]],
  ['sprout', 'Sprout', [
    ['#51c86f', 'M11 21q.4-6-5-9l1-1q3 1 4.5 3.5Q12 10 17 6l1 1q-5 5-5 14Z', '#106341'],
    ['#2bd897', 'M11.5 13Q10 3 22 2q0 12-10.5 11Z', '#08694e'],
    ['#00a775', 'M12 12.5 19 6q-1 3-4 5 4-1 6-6-1 8-9 7.5Z'],
    ['#c3ffe1', 'M13 10q1-5 7-6l-4.5 3Z'],
    ['#94dc47', 'M12 16Q2 17 1.5 7.5 12 7 12 16Z', '#317324'],
    ['#53b731', 'M3.5 11q2 2 5 2.5L5 10l6 5.5q-6 0-7.5-4.5Z'],
    ['#f3ffaf', 'M3.5 9q6-.5 7 4L7 10.5Z']
  ]],
  ['blossom', 'Blossom', [
    ['#ff99c9', 'M8 7C7 0 17 0 16 7c6-3.5 9 6 2 7.5 5 5.5-4 10.5-6 4-2 6.5-11 1.5-6-4C-1 13 2 3.5 8 7Z', '#ba3273'],
    ['#f65397', 'M3 11q3 3 7 0l1-5 2 4 5-2-3 4q5 1 6-2 0 3-5 4l2 4q-3-3-5-3l-1 2-1-2q-6 2-4 5-3-2 1-6-4 0-5-3Z'],
    ['#ffe6f5', 'M9 7q0-5 5-3l-3 1-1 3Zm-5 4q0-4 4-3l-3 3Zm10 6q2 3 4 1-2 4-4 1Z'],
    ['#ffcb33', 'M8.7 12a3.3 3.3 0 1 0 6.6 0 3.3 3.3 0 1 0-6.6 0', '#bb541a'],
    ['#fff6b2', 'M10 12q0-2 2.5-2l-1 2Z']
  ]],
  ['bee', 'Bee', [
    ['#b8eeff', 'M11 11C-2 6 10-3 12 7c6-10 13 2 0 4Z', '#3377a3'],
    ['#fff', 'M8 7q-2-3 1-3l1 4zm6 1q2-4 4-2l-3 2Z'],
    ['#ffcd36', 'M4 13C6 6 21 6 22 14c1 8-15 10-18 2l-3-1.5Z', '#552e22'],
    ['#f39718', 'M5 15q7 5 16 0c-1 6-13 7-16 0Z'],
    ['#473135', 'M7 10q-2 5 0 9l3 1.3q-2.5-6 .5-11.5zm6-1.5q-2.5 5.5-.5 12H16Q13 14 16 9ZM17.5 13a1.2 1.5 0 1 0 2.4 0 1.2 1.5 0 1 0-2.4 0'],
    ['#fff8b0', 'M9.5 13q0-4 7-3l-5 2Z'],
    ['#ff7854', 'M17 16h3l-1 1.5h-2Z']
  ]],
  ['butterfly', 'Butterfly', [
    ['none', 'M12 10q0-5-3-8m3 8q0-5 3-8', '#52388e'],
    ['#9876ff', 'M12 11C0-5-1 10 6 14c-8 5 3 13 6 2 3 11 14 3 6-2 7-4 6-19-6-3Z', '#49228e'],
    ['#6431cf', 'M3 7q2 4 7 5l2-1 2 1q5-1 7-5-1 5-5 7l4 4-6-2-2-2-2 2-6 2 4-4Q4 12 3 7Z'],
    ['#6eeaff', 'M10 15q-5 0-5 3t5-3m4 0q5 0 5 3t-5-3'],
    ['#f9c1ff', 'M4 6q3 0 6 5-5-1-6-5m16 0q-3 0-6 5 5-1 6-5'],
    ['#402267', 'M10.5 11c0-3 3-3 3 0 0 10-3 10-3 0Z']
  ]],
  ['strawberry', 'Strawberry', [
    ['#ff4363', 'M3 11C2 4 9 5 12 7c3-2 10-3 9 4-1 6-6 11-9 11S4 17 3 11Z', '#ae163b'],
    ['#d4144c', 'M6 16q9 5 14-7 0 7-8 12-4-2-6-5Z'],
    ['#ffb0b5', 'M4.5 12q-1-5 4-4L6 12Z'],
    ['#fff2a7', 'M7 12h2l-1 2zm4-1h2l-1 2zm5 0h2l-1 2zm-6 4h2l-1 2zm4 0h2l-1 2zm-3 3h2l-1 2Z'],
    ['#40c46b', 'M11 5 10 1.8l3-.3.5 3.5q3-2 6-1l-3 2 2.5 2.5-5-.5L12 10 9.5 8l-5 .5L7 6 4 4q4-1 7 1Z', '#14633b'],
    ['#bdff88', 'm9 5 4 1-1 2Z']
  ]]
];

const highSeas = [
  ['anchor', 'Anchor', [
    ['#9dccfb', 'M10.5 6h3v3H18v3h-4.5v6q3-.5 4.5-3l-2-1 6.5-2-1 6.5-1.8-1.7Q17 21 12 22q-5-1-7.7-5.2l-1.8 1.7-1-6.5L8 14l-2 1q1.5 2.5 4.5 3v-6H6V9h4.5Z', '#21538e'],
    ['#3768a6', 'M12 8h1v11q3 0 6-3-3 4-7 5-4-1-7-5 3 3 7 3Z'],
    ['#e2faff', 'M7 9.7h10v1H7zm4 2h1v6h-1Z'],
    ['#ffcb5b', 'M8.7 5a3.3 3.3 0 1 0 6.6 0 3.3 3.3 0 1 0-6.6 0', '#904b16'],
    ['#224674', 'M10.6 5a1.4 1.4 0 1 0 2.8 0 1.4 1.4 0 1 0-2.8 0']
  ]],
  ['sailboat', 'Sailboat', [
    ['#ffad27', 'M12.5 2v12H2.8Q10 8 12.5 2Z', '#ac4b13'],
    ['#ffe996', 'M11.5 6v6.5H7Z'],
    ['#ff6554', 'M15 5q4 3 6.5 9H15Z', '#bb302e'],
    ['#fff1d7', 'M16 8q2 2 3 4h-3Z'],
    ['#299faa', 'M1.5 16h21L18 21H6Z', '#164a74'],
    ['#16548c', 'M4 18h16l-2 2H6Z'],
    ['#b9fffb', 'M4 16.7h13l-2 1H5Z'],
    ['#36d9fa', 'M2 21q3 0 5-1.5 5 3 10 0 2 1.5 5 1.5-2 3-5 1-5 2-10 0-3 2-5-1Z']
  ]],
  ['whale', 'Whale', [
    ['#64e6ff', 'M8 6Q2 5 4 2q3-2 4 4m1 0q0-6 3-5 3 2-3 5Z'],
    ['#49bfff', 'M2 14C2 6 13 5 16 13q2-1 2-3-3-1-3-4 3 0 4 2 1-2 3.5-2.5Q23 10 20 11c-1 8-6 10-11 10-4 0-7-3-7-7Z', '#1756ab'],
    ['#307eed', 'M7 18q8-2 6-8l2.5 4q3 0 4-3-2 8-10 9Z'],
    ['#c7f8ff', 'M3 16q6 3 14-1-7 10-14 1Z'],
    ['#b8faff', 'M4 13q1-5 7-4l-2.5 1.5Q6 10 5 13Z'],
    ['#103666', 'M6 14a1.4 1.4 0 1 0 2.8 0A1.4 1.4 0 1 0 6 14']
  ]],
  ['shell', 'Shell', [
    ['#ffa77e', 'M6 17Q0 13 2 9q0-3 3-3 1-4 5-2 2-3 5 0 3-2 4 2 3 0 3 3 2 4-5 8l1 3-4-1q-2 4-4 0l-4 1Z', '#b54054'],
    ['#f26174', 'M3 10q2 4 7 6L6 6l5 9 1-10 1 10 5-9-4 10q5-2 7-6-2 6-7 8l-2 2-2-2q-5-2-7-8Z'],
    ['#ffe2bc', 'M3 9q0-2 2-2l3 6zm4-3 2-1 1 8zm5 5-1-6q1-2 2 0zm2 2 1-8 2 1zm2 0 3-6 2 2Z'],
    ['#fff6dd', 'M10 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0', '#bc4e57']
  ]],
  ['lighthouse', 'Lighthouse', [
    ['#ffd65d', 'M6 6v2l-5 2V4Zm12 0 5-2v6l-5-2Z'],
    ['#fff4d9', 'M8 9h8l2 12H6Z', '#95313a'],
    ['#ff3d47', 'M8.5 10h7l.5 2-8.5 3Zm-1.3 7L16.4 14l.5 3-10.2 3Z'],
    ['#ffc237', 'M8 5h8v5H8Z', '#482d4d'],
    ['#ff494d', 'M6 5 12 1.5 18 5Z', '#a02641'],
    ['#fffac0', 'M10 6h3l-1 3h-2Z'],
    ['#2b466b', 'M6 9h12v2H6zm4.5 11v-1q1.5-2.5 3 0v1H19l1 2H4l1-2Z']
  ]],
  ['octopus', 'Octopus', [
    ['#da82ff', 'M4 11a8 8 0 0 1 16 0c0 5 2 2 2 3 1.5 3-2 5-4 3 3 5-3 6-4 1 0 6-5 6-5 0-2 5-7 3-4-1-3 2-5-1-3-4 2 3 2 0 2-2Z', '#732585'],
    ['#a444d4', 'M6 14q9 4 13-5-1 7 2.5 6-.5 2-4.5 1l.5 3q-1.5 1-3.5-2-1 0-2 4l-1-4q-4 4-5 2l2-3-4 .5Z'],
    ['#ffe1ff', 'M6 10q1-6 7-5l-2 2Q8 7 8 10Z'],
    ['#411a5c', 'M7 11.5a1.3 1.6 0 1 0 2.6 0 1.3 1.6 0 1 0-2.6 0m7 0a1.3 1.6 0 1 0 2.6 0 1.3 1.6 0 1 0-2.6 0'],
    ['#ff96bf', 'M5 13h3v1.5H5zm11 0h3v1.5h-3Z']
  ]]
];

const sky = [
  ['sun', 'Sun', [
    ['#ff9d18', 'M12 1 15 6 20 4 18 9 23 12 18 15 20 20 15 18 12 23 9 18 4 20 6 15 1 12 6 9 4 4 9 6Z', '#cf6109'],
    ['#ffe640', 'M5.5 12a6.5 6.5 0 1 0 13 0 6.5 6.5 0 1 0-13 0', '#f17a05'],
    ['#ffbc0c', 'M7 14q8 3 10-5 2 5-3 8-4 2-7-3Z'],
    ['#fffbd0', 'M7.5 12Q8 7 13 7l-1.5 2Q10 9 9 12Z']
  ]],
  ['moon', 'Moon', [
    ['#ffdf79', 'M14 2a10 10 0 1 0 8 13C13 19 6 8 14 2Z', '#a96223'],
    ['#ffb440', 'M6 18q8 1 5-6 4 6 9 4-6 9-14 2Z'],
    ['#fff7cc', 'M5 15Q2 8 10 4L7 9q-1 2 0 5Z'],
    ['#c691ff', 'm18 2 1.3 3.7L23 7l-3.7 1.3L18 12l-1.3-3.7L13 7l3.7-1.3Z', '#8053c8'],
    ['#fff', 'm18 5 .8 2L18 9l-.8-2Z']
  ]],
  ['rainbow', 'Rainbow', [
    ['#ff4c67', 'M1.5 15a10.5 10.5 0 0 1 21 0v2h-8v-2a2.5 2.5 0 0 0-5 0v2h-8Z', '#ae3166'],
    ['#ffce37', 'M3.5 15a8.5 8.5 0 0 1 17 0h-6a2.5 2.5 0 0 0-5 0Z'],
    ['#2ddaa1', 'M5.5 15a6.5 6.5 0 0 1 13 0h-4a2.5 2.5 0 0 0-5 0Z'],
    ['#556bfd', 'M7.5 15a4.5 4.5 0 0 1 9 0h-2a2.5 2.5 0 0 0-5 0Z'],
    ['#d0ecff', 'M4 20q-5-1-1-5 3-4 5 1 5 1 1 4Zm11 0q-4-3 1-4 2-5 5-1 4 4-1 5Z', '#5684c1'],
    ['#fff', 'M3 18q2-6 5 0Zm13 0q3-6 5 0Z']
  ]],
  ['snowflake', 'Snowflake', [
    ['#a5f8ff', 'M11 10V6L8 3.5 9.5 2 12 4l2.5-2L16 3.5 13 6v4l3.5-2 .5-3.5 2 .5-.4 3 3.4 1-.5 2-4-1-3.5 2 3.5 2 4-1 .5 2-3.4 1 .4 3-2 .5-.5-3.5-3.5-2v4l3 2.5-1.5 1.5-2.5-2-2.5 2L8 20.5l3-2.5v-4l-3.5 2-.5 3.5-2-.5.4-3L2 15l.5-2 4 1 3.5-2-3.5-2-4 1L2 9l3.4-1L5 5l2-.5L7.5 8Z', '#238cca'],
    ['#3ec4ff', 'm12 8 3.5 2v4L12 16l-3.5-2v-4Z'],
    ['#fff', 'm12 9 2 3-2 3-2-3Z']
  ]],
  ['rocket', 'Rocket', [
    ['#ffae22', 'M9 15q0 6-7 7 1-7 7-7Z', '#ee5925'],
    ['#fff989', 'm4 20 3-5 2 2Z'],
    ['#ff4a51', 'M2 13q0-6 10-5l4 4q1 10-5 10l-1-8Z', '#a62745'],
    ['#ecfbff', 'M5.5 13.5Q11 2 22 2q0 11-11.5 16.5Z', '#244579'],
    ['#94bcde', 'M7 14q7 0 13-9-1 8-9 12.5Z'],
    ['#fb474e', 'M15 4q3-1.5 6.3-1.3Q21.5 6 20 9Z'],
    ['#31d3f5', 'M11.2 10a2.8 2.8 0 1 0 5.6 0 2.8 2.8 0 1 0-5.6 0', '#244579'],
    ['#fff', 'M12.5 10q0-2 2.5-1.5l-1.5 2Z']
  ]],
  ['balloon', 'Hot air balloon', [
    ['#995020', 'M8 15h2l1 5H9zm6 0h2l-1 5h-2Z'],
    ['#f64492', 'M9 17C-5-3 29-3 15 17Z', '#9e2169'],
    ['#ffbd36', 'M10 16Q4 3 12 2q8 1 2 14Z'],
    ['#ffec98', 'M11.5 16Q9 5 12 2q3 3 .5 14Z'],
    ['#b91976', 'M5 11q7 5 14 0l-4 6H9Z'],
    ['#ffe4f6', 'M5 9q0-4 4-5L7 9Z'],
    ['#ffb451', 'M9 19h6l-1 3h-4Z', '#89431b']
  ]]
];

const magic = [
  ['gem', 'Gem', [
    ['#29dfa9', 'M1.5 9 6 4h12l4.5 5L12 21Z', '#096765'],
    ['#04938a', 'M2.5 9H8l4 11Zm9.5 11 4-11h5.5Z'],
    ['#96ffe1', 'M3 8.5 6.5 5 8 8.5 12 5l4 3.5L17.5 5 21 8.5Z'],
    ['#00bfa1', 'M8 9h8l-4 11Z'],
    ['#ddfff4', 'M8.5 9h6L10 13ZM10 4.8H7l1.2 3Z']
  ]],
  ['potion', 'Potion', [
    ['#bcddff', 'M8 5h8v2h-1v2c8 4 6 13-3 13S1 13 9 9V7H8Z', '#54398b'],
    ['#da229f', 'M6 14c4-4 8 1 12-1 3 5-4 10-10 7q-4-2-2-6Z'],
    ['#ff71db', 'M6 14q2-3 6-1t6 0q-1 4-7 2t-5-1Z'],
    ['#a2198b', 'M9 20q6 0 9-5 1 6-9 5Z'],
    ['#f1a75f', 'M8.5 2h7l-1 4h-5Z', '#964521'],
    ['#fff7ff', 'M9 6h6v1H9zm-3 10q0-4 4-5l-2 5Zm6 1a1 1 0 1 0 2 0 1 1 0 1 0-2 0'],
    ['#ff90e8', 'M18 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M4 5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0']
  ]],
  ['wizard', 'Wizard hat', [
    ['#8552f4', 'M5 15Q8 1 18 2l-3 5 3 7q4 0 5 3-9 8-22 2 0-3 4-4Z', '#47278f'],
    ['#552bbb', 'M16 3q-5 4-3 8l3 4q-4 4-13 4 10 4 19-2l-5-2-3-8Z'],
    ['#ffbd3e', 'M5 14q8 0 12-3l1 3q-4 3-13 3Z', '#813a49'],
    ['#ffed81', 'M10 8 11 5l1 3 2 1-2 1-1 2-1-2-2-1zm8 9 1 1-2 1-1-1Z'],
    ['#fff8c3', 'M6 14.5q5 0 8-1.5l-1 1.5L6 16Z'],
    ['#ceabff', 'M3 18q3 1 6 0l-2 1H3Z']
  ]],
  ['key', 'Key', [
    ['#ffcb42', 'M11 9.5a5.6 5.6 0 1 1 3.5 3.5L12 15.5V18H9v3H6v1H2v-4Z', '#98510b'],
    ['#e8900d', 'M3 21 14 11q5 1 7-5 1 6-7 6l-3 3v2H8v3H5v1Z'],
    ['#fff396', 'M3 18.5 12 10l.5 1L3 20Zm9-11q1-6 7-4l-4 1.5-2 3Z'],
    ['#26c3b0', 'M14 7.5 16.5 5 19 7.5 16.5 10Z', '#98510b'],
    ['#e1ffff', 'm15 7.5 1.5-1.5v1.5Z']
  ]],
  ['ghost', 'Ghost', [
    ['#f8fbff', 'M4 11C4 0 20-1 20 11l2 9q-3 3-6-1-4 6-8 0-3 4-6 1Z', '#6153a7'],
    ['#babefa', 'M4 19q3-2 4-4 6 4 10-9l3 13q-3 2-5-2-4 7-8 0-2 4-4 2Z'],
    ['#362450', 'M7 10a1.6 2.2 0 1 0 3.2 0A1.6 2.2 0 1 0 7 10m6.8 0a1.6 2.2 0 1 0 3.2 0 1.6 2.2 0 1 0-3.2 0'],
    ['#ff8ba9', 'M5 13q1-1 3 0 0 2-3 1zm11 0q2-1 3 0 0 2-3 1Z']
  ]],
  ['spellbook', 'Spellbook', [
    ['#ffe7ac', 'M4 14h16v7H6q-3 0-3-3Z', '#792238'],
    ['#f53b44', 'M3 18V6q0-3 3-3h15l-1 13H6q-2 0-3 2Z', '#861b39'],
    ['#b71542', 'M4 16V6q0-2 3-2v11Z'],
    ['#ffcf47', 'M7 4h1v11H7zm7 1 1.3 3.2 3.4 1.3-3.4 1.2L14 14l-1.4-3.3-3.1-1.2 3.1-1.3Z'],
    ['#fff8d6', 'M5 18h14v1H5zm8-8 1-3 1 2Z'],
    ['#008e83', 'M14 18h4v5l-2-1.5-2 1.5Z']
  ]]
];

const borders = HUES.filter(([id]) => ['orange', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink'].includes(id))
  .map(([id, name, light, dark]) => [id, name + ' border', null, `light-dark(${light}, ${dark})`]);
const rows = [
  ['Borders', [['none', 'None'], ...borders]],
  ['Classics', classics],
  ['Garden', garden],
  ['High seas', highSeas],
  ['Sky', sky],
  ['Magic', magic],
  ...EXTRA_DECORATION_ROWS
];
const presets = new Map(rows.flatMap(([, choices]) => choices.map(p => [p[0], p])));
// Fallback tags for the base pins; replaced or extended when decorations_sets.js is imported.
const FALLBACK_DECORATION_TAGS = {
  none: 'clear remove plain default reset off',
  orange: 'border frame color colour tangerine warm',
  yellow: 'border frame color colour yellow gold warm',
  green: 'border frame color colour emerald',
  teal: 'border frame color colour cyan aqua turquoise',
  blue: 'border frame color colour cobalt azure',
  violet: 'border frame color colour purple lavender indigo',
  pink: 'border frame color colour rose magenta blush',
  crown: 'king queen royal gold leader boss vip winner top',
  flame: 'fire hot red burn blaze spark heat energy ember',
  heart: 'love favorite favourite like care red pink romance health',
  orbit: 'space planet saturn galaxy cosmos astronomy sci-fi universe ring',
  bolt: 'lightning thunder electric zap flash power fast speed energy storm',
  christmas: 'tree holiday winter xmas festive pine snow star ornament',
  mushroom: 'fungi toadstool forest woods nature red forage',
  sprout: 'plant seedling leaf grow growth green nature spring fresh',
  blossom: 'flower petal bloom sakura cherry pink spring flora nature',
  bee: 'insect honey bug yellow buzz hive nature pollen',
  butterfly: 'insect wing moth nature purple flutter spring',
  strawberry: 'fruit berry food sweet red summer snack',
  anchor: 'sea ocean ship boat marine nautical port dock maritime navy',
  sailboat: 'sea ocean boat ship sail wind water travel nautical maritime',
  whale: 'sea ocean animal marine water blue mammal swim nature',
  shell: 'sea ocean beach seashell pearl coral shore coast summer',
  lighthouse: 'sea ocean beacon tower coast light guide shore maritime',
  octopus: 'sea ocean marine squid tentacles animal purple water deep',
  sun: 'weather sunny daylight bright summer solar warm light star',
  moon: 'night lunar crescent sleep dark star space',
  rainbow: 'weather colorful colourful prism spectrum cloud arc pride',
  snowflake: 'winter cold ice frost snow weather crystal frozen',
  rocket: 'space ship launch blast fast star cosmos sci-fi flight',
  balloon: 'air fly float travel adventure flight',
  gem: 'diamond crystal jewel emerald treasure precious shiny stone',
  potion: 'elixir flask bottle alchemy brew fantasy lab',
  wizard: 'hat mage witch sorcerer fantasy spell',
  key: 'lock unlock secret access gold security open mystery',
  ghost: 'spooky spirit halloween boo haunt phantom cute',
  spellbook: 'book grimoire tome red read study library fantasy lore'
};
const decorationTags = Object.fromEntries(
  [...new Set([...Object.keys(FALLBACK_DECORATION_TAGS), ...Object.keys(BASE_DECORATION_TAGS)])]
    .map(k => [k, `${FALLBACK_DECORATION_TAGS[k] || ''} ${BASE_DECORATION_TAGS[k] || ''}`.trim()])
);
const KEY = 'agents-map.decorations.v1';

function tagText(value) {
  return Array.isArray(value) ? value.join(' ') : (value || '');
}

export function matchDecorationQuery(entry, query) {
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const parts = Array.isArray(entry)
    ? [entry[0], entry[1], tagText(entry[4]), decorationTags[entry[0]]]
    : [entry?.key, entry?.label, entry?.group, tagText(entry?.tags), entry?.key && decorationTags[entry.key]];
  const haystack = parts.filter(Boolean).join(' ').toLowerCase();
  return tokens.every(token => haystack.includes(token));
}

function read(data = store('local', KEY)) {
  return new Map(Object.entries(data || {}).filter(([, key]) => key !== 'none' && presets.has(key)));
}
let saved = read(), active = null;  // at most one picker, including its temporary preview

export function savedDecorations() { return Object.fromEntries(saved); }

// The map rebuilds immediately after a restore. Refresh surviving chat headers too.
export function restoreDecorations(marks) {
  closeDecorationPicker();
  saved = read(marks);
  store('local', KEY, saved.size ? savedDecorations() : null);
  notifyDecorationChange(null);
}

function pinSvg(layers) {
  const icon = svg('svg', {viewBox: '0 0 24 24', 'stroke-width': 1.4, 'stroke-linejoin': 'round'});
  for (const [fill, d, stroke = 'none'] of layers) icon.append(svg('path', {fill, d, stroke}));
  return icon;
}

function searchSvg() {
  const icon = svg('svg', {
    viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.6,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true'
  });
  icon.append(
    svg('circle', {cx: 7, cy: 7, r: 4.5}),
    svg('path', {d: 'M10.5 10.5L14 14'})
  );
  return icon;
}

function clearSvg() {
  const icon = svg('svg', {
    viewBox: '0 0 12 12', width: 10, height: 10, fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.6,
    'stroke-linecap': 'round', 'aria-hidden': 'true'
  });
  icon.append(svg('path', {d: 'M3 3l6 6M9 3l-6 6'}));
  return icon;
}

function visibleButtons(row) {
  return [...row.children].filter(b => !b.hidden);
}

function sample(key, {pin = true} = {}) {
  const preset = presets.get(key);
  if (!preset) return null;
  const [, , layers, accent] = preset;
  const mark = el('span', 'decoration');
  mark.dataset.decoration = key;
  mark.setAttribute('aria-hidden', 'true');
  if (accent) mark.style.setProperty('--accent', accent);
  if (pin && layers) mark.append(pinSvg(layers));
  return mark;
}

export function decorationKey(id) {
  if (app.ui.obfuscate || !id) return null;
  const editing = active?.id === id;
  const key = (editing && active.preview) || saved.get(id);
  return key && key !== 'none' && presets.has(key) ? key : null;
}

export function decorationSample(key, opts = {}) {
  return key && key !== 'none' && presets.has(key) ? sample(key, opts) : null;
}

export function decorateChipLike(node, id, {pinSlot = null, pinBefore = null} = {}) {
  node.querySelector(':scope > .decoration')?.remove();
  pinSlot?.querySelector(':scope > .chat-deco-pin')?.remove();
  const key = decorationKey(id);
  if (!key) return null;
  const mark = sample(key, {pin: !pinSlot});
  if (mark) node.prepend(mark);
  if (pinSlot) {
    const [, , layers] = presets.get(key);
    if (layers) {
      const badge = el('span', 'chat-deco-pin');
      badge.dataset.decoration = key;
      badge.setAttribute('aria-hidden', 'true');
      badge.append(pinSvg(layers));
      if (pinBefore && pinBefore.parentNode === pinSlot) pinSlot.insertBefore(badge, pinBefore);
      else pinSlot.append(badge);
    }
  }
  return key;
}

export function decorateChip(node, id) {
  if (app.ui.obfuscate) return;
  const editing = active?.id === id;
  if (editing) node.classList.add('decorating');
  const key = decorationKey(id);
  if (key) node.prepend(sample(key));
}

function notifyDecorationChange(id) {
  window.dispatchEvent(new CustomEvent('agents-decoration-change', {detail: {id}}));
}

// A live refresh can replace the chip under an open menu. Always find the current one.
function repaint(id) {
  const node = app.model?.byId.get(id)?.el;
  if (node) {
    node.classList.remove('decorating');
    node.querySelector('.decoration')?.remove();
    decorateChip(node, id);
  }
  notifyDecorationChange(id);
}

window.addEventListener('storage', e => {
  if (e.key !== KEY && e.key !== null) return;
  const before = saved;
  saved = read();
  active?.refresh();
  for (const id of new Set([...before.keys(), ...saved.keys()])) {
    if (before.get(id) !== saved.get(id)) repaint(id);
  }
});

export function closeDecorationPicker() {
  if (!active) return;
  const {id} = active;
  active = null;
  repaint(id);
}

export function closeDecorationSearch() {
  return !!active?.closeSearch?.();
}

// Each row takes one Tab stop. Keep arrow keys here so they don't undo a map edit.
function swatchRow(label, cols) {
  const row = el('div', 'decoration-row');
  row.setAttribute('role', 'toolbar');
  row.setAttribute('aria-label', label);
  row.style.setProperty('--cols', String(cols));
  row.addEventListener('keydown', e => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    let next;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const btns = visibleButtons(row);
      const idx = btns.indexOf(e.target);
      if (idx < 0) return;
      const step = e.key === 'ArrowLeft' ? -1 : 1;
      next = btns[(idx + step + btns.length) % btns.length];
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const siblings = [...row.parentElement.querySelectorAll('.decoration-row')].filter(r => !r.hidden);
      const rowIdx = siblings.indexOf(row);
      if (rowIdx < 0) return;
      const step = e.key === 'ArrowUp' ? -1 : 1;
      const target = siblings[(rowIdx + step + siblings.length) % siblings.length];
      const currentBtns = visibleButtons(row);
      const targetBtns = visibleButtons(target);
      if (!targetBtns.length) return;
      // Match the nearest column even when crossing the wider row of border colours.
      const col = Math.max(0, currentBtns.indexOf(e.target));
      const x = (col + .5) / row.childElementCount;
      next = targetBtns[Math.min(targetBtns.length - 1, Math.floor(x * target.childElementCount))];
    } else return;
    e.preventDefault();
    e.stopPropagation();
    next.focus();
  });
  row.addEventListener('focusin', e => {
    for (const b of row.children) b.tabIndex = b === e.target ? 0 : -1;
  });
  return row;
}

export function decorationPicker(id, close, onResize = null) {
  const picker = el('div', 'decoration-picker');
  const head = el('div', 'decoration-head');
  const title = el('span', 'decoration-title', 'Decoration');
  const headEnd = el('span', 'decoration-head-end');
  const buttons = new Map(), name = el('span', 'decoration-name');
  const searchId = 'decoration-search';
  const searchBtn = el('button', 'decoration-search-btn');
  searchBtn.type = 'button';
  searchBtn.dataset.menuKey = 'decoration:search';
  searchBtn.setAttribute('aria-label', 'Search decorations');
  searchBtn.setAttribute('aria-expanded', 'false');
  searchBtn.setAttribute('aria-controls', searchId);
  searchBtn.append(searchSvg());

  const searchBar = el('div', 'decoration-search');
  searchBar.id = searchId;
  searchBar.hidden = true;
  const searchInput = el('input');
  searchInput.type = 'search';
  searchInput.placeholder = 'Search';
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;
  searchInput.setAttribute('aria-label', 'Search decorations');
  const clearBtn = el('button', 'decoration-search-clear');
  clearBtn.type = 'button';
  clearBtn.dataset.menuKey = 'decoration:search-clear';
  clearBtn.setAttribute('aria-label', 'Close search');
  clearBtn.append(clearSvg());
  searchBar.append(searchInput, clearBtn);

  const rowsEl = el('div', 'decoration-rows');
  const emptyEl = el('div', 'decoration-empty');
  emptyEl.setAttribute('role', 'status');

  const current = () => saved.get(id) || 'none';
  const state = {id, preview: null, refresh, closeSearch: () => closeSearch()};
  const rowItems = [];
  let hovered = null, focused = null, searchOpen = false, ignoreHover = false, lastPointer = null;
  function refresh() {
    name.textContent = presets.get(state.preview || current())[1];
    for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(current() === key));
  }
  function preview(key) {
    if (active !== state || state.preview === key) return;
    buttons.get(state.preview)?.classList.remove('preview');
    state.preview = key;
    buttons.get(key)?.classList.add('preview');
    name.textContent = presets.get(key || current())[1];
    repaint(id);
  }
  function syncRowTabIndex(row, reset = false) {
    const visible = visibleButtons(row);
    if (!visible.length) {
      for (const b of row.children) b.tabIndex = -1;
      return;
    }
    const keep = (!reset && visible.find(b => b === document.activeElement))
      || (!reset && visible.find(b => b.tabIndex === 0))
      || visible.find(b => b.dataset.menuKey === 'decoration:' + current())
      || visible[0];
    for (const b of row.children) b.tabIndex = b === keep ? 0 : -1;
  }
  function syncClearButton() {
    clearBtn.setAttribute('aria-label', searchInput.value ? 'Clear search' : 'Close search');
  }
  function focusFirstMatch() {
    const firstRow = rowItems.find(item => !item.row.hidden)?.row;
    firstRow && visibleButtons(firstRow)[0]?.focus();
  }
  function applyFilter(query, resetTab = false) {
    const beforeHeight = picker.offsetHeight;
    let visibleRowCount = 0;
    for (const {row, entries} of rowItems) {
      let rowVisible = 0;
      for (const {button, entry} of entries) {
        const match = matchDecorationQuery(entry, query);
        button.hidden = !match;
        if (match) rowVisible++;
      }
      row.hidden = rowVisible === 0;
      if (rowVisible > 0) visibleRowCount++;
      syncRowTabIndex(row, resetTab);
    }
    rowsEl.hidden = visibleRowCount === 0;
    emptyEl.textContent = visibleRowCount === 0 ? 'No matching decorations' : '';
    rowsEl.scrollTop = 0;
    hovered = null;
    ignoreHover = true;
    if (focused && buttons.get(focused)?.hidden) focused = null;
    preview(focused || null);
    syncClearButton();
    if (picker.offsetHeight > beforeHeight) onResize?.();
  }
  function openSearch() {
    if (!searchOpen) {
      searchOpen = true;
      hovered = null;
      ignoreHover = true;
      if (!focused) preview(null);
      searchBar.hidden = false;
      searchBtn.setAttribute('aria-expanded', 'true');
      syncClearButton();
      onResize?.();
    }
    searchInput.focus({preventScroll: true});
    if (searchInput.value) searchInput.select();
  }
  function closeSearch() {
    if (!searchOpen) return false;
    searchOpen = false;
    searchInput.value = '';
    searchBar.hidden = true;
    searchBtn.setAttribute('aria-expanded', 'false');
    hovered = null;
    focused = null;
    ignoreHover = true;
    applyFilter('', true);
    preview(null);
    onResize?.();
    searchBtn.focus({preventScroll: true});
    return true;
  }

  searchBtn.addEventListener('click', () => {
    if (searchOpen) closeSearch();
    else openSearch();
  });
  clearBtn.addEventListener('click', () => {
    if (searchInput.value) {
      searchInput.value = '';
      applyFilter('', true);
      searchInput.focus({preventScroll: true});
    } else closeSearch();
  });
  searchInput.addEventListener('input', () => applyFilter(searchInput.value));
  searchInput.addEventListener('keydown', e => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      focusFirstMatch();
    } else if (e.key === 'Enter') {
      e.preventDefault();
    }
  });
  picker.addEventListener('keydown', e => {
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && e.target !== searchInput) {
      e.preventDefault();
      e.stopPropagation();
      openSearch();
      return;
    }
    if ((e.target === searchBtn || e.target === clearBtn) && !e.altKey && !e.ctrlKey && !e.metaKey &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'ArrowDown') focusFirstMatch();
      return;
    }
    if (e.key === 'Escape' && searchOpen) {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      closeSearch();
    }
  });
  picker.addEventListener('pointermove', e => {
    if (!lastPointer || e.clientX !== lastPointer[0] || e.clientY !== lastPointer[1]) {
      ignoreHover = false;
      lastPointer = [e.clientX, e.clientY];
    }
  });

  headEnd.append(name, searchBtn);
  head.append(title, headEnd);
  picker.append(head, searchBar, rowsEl, emptyEl);
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-label', 'Decoration');
  for (const [group, choices] of rows) {
    const row = swatchRow(group, choices.length);
    const entries = [];
    for (const preset of choices) {
      const [key, label, , , tags] = preset;
      const button = el('button');
      button.type = 'button';
      button.tabIndex = -1;
      button.dataset.menuKey = 'decoration:' + key;
      button.setAttribute('aria-label', label);
      buttons.set(key, button);
      button.append(sample(key));
      // Scrolling or filtering can slide another pin under a stationary pointer.
      button.addEventListener('pointerenter', () => {
        if (ignoreHover) return;
        hovered = key;
        if (!focused) preview(key);
      });
      button.addEventListener('pointermove', e => {
        if (ignoreHover && lastPointer && e.clientX === lastPointer[0] && e.clientY === lastPointer[1]) return;
        ignoreHover = false;
        lastPointer = [e.clientX, e.clientY];
        hovered = key;
        preview(key);
      });
      button.addEventListener('pointerleave', () => {
        if (hovered === key) hovered = null;
        if (!ignoreHover) preview(focused);
      });
      button.addEventListener('focus', () => { focused = key; preview(key); });
      button.addEventListener('blur', () => { focused = null; preview(hovered); });
      button.addEventListener('click', () => {
        if (key === 'none') saved.delete(id); else saved.set(id, key);
        store('local', KEY, saved.size ? Object.fromEntries(saved) : null);
        close();
      });
      row.append(button);
      entries.push({button, entry: {key, label, group, tags}});
    }
    syncRowTabIndex(row, true);
    rowItems.push({row, entries});
    rowsEl.append(row);
  }
  active = state;
  state.refresh();
  repaint(id);
  if (current() !== 'none') {
    requestAnimationFrame(() => {
      if (active === state) buttons.get(current())?.scrollIntoView({block: 'nearest'});
    });
  }
  return picker;
}
