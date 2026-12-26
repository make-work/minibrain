// Keywords for the original presets, including the display names of the border colours.
export const BASE_DECORATION_TAGS = {
  none: 'none clear remove reset default plain off undecorated',
  orange: 'borders border outline rim orange tangerine copper rust',
  yellow: 'borders border outline rim yellow amber gold honey',
  green: 'borders border outline rim green emerald grass forest',
  teal: 'borders border outline rim teal turquoise aqua cyan',
  blue: 'borders border outline rim blue cobalt navy azure',
  violet: 'borders border outline rim violet purple lavender lilac',
  pink: 'borders border outline rim pink rose coral blush',
  crown: 'classics crown royal king queen leader lead manager owner priority gold',
  flame: 'classics flame fire hot urgent priority incident energy heat',
  heart: 'classics heart love favorite favourite care health support pink',
  orbit: 'classics orbit planet rings saturn space astronomy cosmos purple',
  bolt: 'classics bolt lightning electric power speed fast performance flash blue',
  christmas: 'classics christmas tree pine holiday festive winter star gifts',
  mushroom: 'garden mushroom fungi fungus toadstool forest nature red spots',
  sprout: 'garden sprout plant green seedling leaves growth new startup nature',
  blossom: 'garden blossom flower cherry sakura bloom petals spring pink nature',
  bee: 'garden bee honey hive worker buzz insect pollinator yellow',
  butterfly: 'garden butterfly insect wings transformation change migration purple',
  strawberry: 'garden strawberry berry fruit food summer sweet red',
  anchor: 'high seas anchor ship ocean nautical navy marine stable reliability',
  sailboat: 'high seas sailboat boat yacht ship wind sailing ocean travel shipping',
  whale: 'high seas whale ocean marine mammal water blue splash',
  shell: 'high seas shell seashell scallop pearl beach ocean coastal coral',
  lighthouse: 'high seas lighthouse light tower guide navigation coast safety beacon',
  octopus: 'high seas octopus tentacles ocean marine multitasking parallel purple',
  sun: 'sky sun sunshine solar day light weather summer bright yellow',
  moon: 'sky moon crescent lunar night sleep dark star evening',
  rainbow: 'sky rainbow spectrum weather colors colours pride clouds multicolor',
  snowflake: 'sky snowflake snow ice cold frost winter freeze weather',
  rocket: 'sky rocket launch space ship deploy release startup flight',
  balloon: 'sky hot air balloon flight travel adventure float explore',
  gem: 'magic gem jewel emerald diamond treasure valuable green luxury',
  potion: 'magic potion elixir bottle alchemy brew experiment pink bubbles',
  wizard: 'magic wizard hat witch mage sorcery spells assistant purple',
  key: 'magic key unlock access auth permissions security gold',
  ghost: 'magic ghost spirit spooky halloween invisible hidden white',
  spellbook: 'magic spellbook book spells grimoire library knowledge reference red'
};

// [key, label, layers, accent, keywords]. Each layer is [fill, path, optional outline].
// Pins take their accent and rim from decorations_sets.css.
const music = [
  ['vinyl', 'Vinyl', [
    ['#48477e', 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0Z', '#191938'],
    ['#211e48', 'M3 14Q11 23 21 10a9.2 9.2 0 0 1-18 4Z'],
    ['#a39fff', 'M3.4 9a9 9 0 0 1 5.6-5.6L12 12Zm8.6 3 8.6 3a9 9 0 0 1-5.6 5.6Z'],
    ['#d4faff', 'M5 7.5 7.5 5 12 12Zm7 4.5 6.6 5.2-1.5 1.5Z'],
    ['none', 'M5.3 12a6.7 6.7 0 1 0 13.4 0 6.7 6.7 0 1 0-13.4 0Z', '#494681'],
    ['#ff4875', 'M7.5 12a4.5 4.5 0 1 0 9 0 4.5 4.5 0 1 0-9 0Z', '#201a42'],
    ['#ffb266', 'M8.2 11a4 4 0 0 1 7.6 0Z'],
    ['#fff6c4', 'M10.6 12a1.4 1.4 0 1 0 2.8 0 1.4 1.4 0 1 0-2.8 0Z']
  ], null, 'music audio sound vinyl record song album dj disc turntable analog'],
  ['headphones', 'Headphones', [
    ['#ffc446', 'M2 15v-3a10 10 0 0 1 20 0v3h-3v-3a7 7 0 0 0-14 0v3Z', '#693238'],
    ['#fff4af', 'M3.5 10Q5 2 14 3 7 4 5.5 9Z'],
    ['#ff7950', 'M6 11q-5-1-4.5 5T7 21Zm12 0q5-1 4.5 5T17 21Z', '#8e2c38'],
    ['#e9383b', 'M2.3 16Q4 18 7 17v3q-4 1-4.7-4Zm19.4 0Q20 18 17 17v3q4 1 4.7-4Z'],
    ['#533e75', 'M5 13q-.5-3 3-3l2 10q0 2-3.5 2Zm14 0q.5-3-3-3l-2 10q0 2 3.5 2Z', '#352650'],
    ['#ffdaa1', 'M2.5 15q0-3 2-3v3Zm17-3q2 0 2 3h-2Z'],
    ['#ad91ff', 'M6 12q0-1 1.5-1l1 6H7Zm12 0q0-1-1.5-1l-1 6H17Z']
  ], null, 'music headphones headset audio sound listen podcast mix recording support'],
  ['guitar', 'Electric guitar', [
    ['#ff3c54', 'M8 9q0-4 5-4-3 3 0 5 2 2 5-1 0 5-4.5 6C13 24 2 24 2 16q0-4 5-5 1 0 1-2Z', '#82163b'],
    ['#bd1351', 'M3 17q4 5 8-1l3-3 2-1-3 3q-1 6-6 6-3 0-4-4Z'],
    ['#fff2c6', 'M6 14q4-1 5-5l3 3q-4 1-4 5Z'],
    ['#ffbc38', 'm8 13 8.5-8.5L17 2l5-.5-.5 5-2.5.5-8.5 8.5Z', '#692339'],
    ['#fff593', 'm10 12 7-7 1 1-7 7Zm8-8 3-1-1 2Z'],
    ['#492441', 'm5 15 1.5-1.5 4 4L9 19Zm7-5 1-1 2 2-1 1Z'],
    ['#ffb8c3', 'M3.5 16q0-3 4-4l-2 2Z']
  ], null, 'music electric guitar strings bass rock band instrument solo musician red'],
  ['synth', 'Synth', [
    ['#9664ff', 'M2 6q0-2 2-2h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2Z', '#43237d'],
    ['#643ace', 'M3 9h18v9q0 1-1 1H4q-1 0-1-1Z'],
    ['#effbff', 'M4 10h16v8H4Z', '#33275b'],
    ['#b0b7ee', 'M4.7 16.3h14.6v1H4.7Z'],
    ['#33275b', 'M6.5 10h2v5H8v3H7v-3h-.5Zm3 0h2v5H11v3h-1v-3h-.5Zm3.5 0h1v8h-1Zm2.5 0h2v5H17v3h-1v-3h-.5Z'],
    ['#55ffdf', 'M4 6h6v2H4Z'],
    ['#ffe767', 'M13 6h2v2h-2zm3.5 0h2v2h-2Z'],
    ['#decaff', 'M4 4.8h12L3 5.8Z']
  ], null, 'music synth synthesizer piano keys keyboard instrument audio midi electronic producer'],
  ['notes', 'Music notes', [
    ['#23dfb3', 'M7 15V5l14-3v14c0 4-8 6-8 1q0-3 5-4V8l-8 1.8V18c0 4-8 6-8 1q0-3 5-4Z', '#15556c'],
    ['#00989c', 'M3 20q5 0 6-4v2q-1 4-6 2Zm11-2q5 0 6-4v2q-1 4-6 2ZM8 8l12-3v1.5L8 9Z'],
    ['#ceffed', 'M8 6l11-2.5-1 1.7-10 2Zm-4.5 13Q4 16 7 16l-1 2ZM15 17q0-2 3-2.7l-1 2Z'],
    ['#ffbf31', 'M3.5 7 4.5 9.5 7 10.5l-2.5 1L3.5 14l-1-2.5-2.5-1 2.5-1Z']
  ], null, 'music notes melody song tune sound audio composer score notation singing'],
  ['cassette', 'Cassette', [
    ['#ff78b1', 'M1.5 6q0-2 2-2h17q2 0 2 2v12q0 2-2 2h-17q-2 0-2-2Z', '#782152'],
    ['#d12474', 'M2.3 14h19.4v4q0 1.2-1.2 1.2h-17q-1.2 0-1.2-1.2Z'],
    ['#ffeb99', 'M4 6h16v8H4Z'],
    ['#ff8b3b', 'M4 7.5h16v2H4Z'],
    ['#412451', 'M7 8.5h10a3 3 0 0 1 0 6H7a3 3 0 0 1 0-6Z'],
    ['#a1fff2', 'M5.4 11.5a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0M15.4 11.5a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0'],
    ['#a386cf', 'M10.5 10.5h3v2h-3Z'],
    ['#ffadcd', 'M6 20 8 16h8l2 4Z', '#782152'],
    ['#fff6f4', 'M3 5h11l-8 1H3Zm6 12h6l-1 1H9Z']
  ], null, 'music cassette tape mixtape record audio retro analog playback archive']
];

const graphics = [
  ['palette', 'Palette', [
    ['#ffca70', 'M2 12C2 2 17-2 21.5 8q3 7-4 7h-3q-2 0-1 2c4 7-11 6-11-5Z', '#92421c'],
    ['#ed8b37', 'M3 14q4 7 9 4-3-6 5-5 4 0 4.5-4 1 5.5-4.5 5.5h-3q-3 0-1.5 3.5 1 3-3 3-5-1-6.5-7Z'],
    ['#fff5bd', 'M4 10Q6 2 15 3L9 5ZM6 15q3-2 4 1t-3 2Z'],
    ['#96471d', 'M6 16q1-3 3-1 2 2-1 3-2 0-2-2Z'],
    ['#ec225a', 'M4 11a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z'],
    ['#9352ed', 'M7 6.8a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z'],
    ['#1676ed', 'M12.5 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z'],
    ['#04ab88', 'M16 10.5a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z'],
    ['#fff8e7', 'M5 11q0-1 1.5-1l-1 1.5ZM13 6q0-1.5 2-1L14 6Z']
  ], null, 'graphics palette design art visual ui paint color colour draw artist creative'],
  ['brush', 'Paintbrush', [
    ['#ff7056', 'M9 13Q19-1 22 2T12 16Z', '#93323f'],
    ['#da2e53', 'M13 13Q20 7 22 3q0 3-10 12Z'],
    ['#ffe5b9', 'M12 11q6-8 9-8l-6 6Z'],
    ['#bddef7', 'M7 13 11 9l4 4-4 4Z', '#25467f'],
    ['#6896d2', 'm10 15 3-3 1 1-3 3Z'],
    ['#18c6ee', 'M1.5 21q3-1 3-5c0-6 9-5 8 1q-1 7-11 4Z', '#194d9b'],
    ['#3463df', 'M3.5 21q3-1 4-4l1 2q3-1 3-5 2 7-8 7Z'],
    ['#e3ffff', 'M5.5 17q0-4 4-3l-2 1.5ZM9 12l2-2 1 1-2 2Z'],
    ['#3a99ff', 'M15 19q3-5 3 .5a1.6 1.6 0 1 1-3-.5Z']
  ], null, 'graphics paintbrush brush painting paint art design draw illustration artist creative texture'],
  ['nib', 'Vector nib', [
    ['none', 'M2 11Q12-5 22 11M4 4h16', '#7650d9'],
    ['#ff74c1', 'M1 9h3v3H1Zm19 0h3v3h-3ZM10 2h4v4h-4Z', '#6a3194'],
    ['#aa87ff', 'M12 5 5 14l3 5h8l3-5Z', '#472793'],
    ['#7943d9', 'M12 6v12h3.5l2.5-4Z'],
    ['#edd8ff', 'M6.5 14 11 8l-2 7Z'],
    ['#42206f', 'M11.3 6h1.4v7h-1.4ZM10 13a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z'],
    ['#52eddf', 'M7 18h10v4H7Z', '#3c358f'],
    ['#e4ffff', 'M8 19h7l-2 1.5H8Z']
  ], null, 'graphics vector nib pen bezier curves svg paths logo design illustration illustrator ui'],
  ['camera', 'Camera', [
    ['#49d7c5', 'M2 8q0-2 2-2h3l2-3h6l2 3h3q2 0 2 2v10q0 2-2 2H4q-2 0-2-2Z', '#153d60'],
    ['#137893', 'M3 10h18v8q0 1-1 1H4q-1 0-1-1Z'],
    ['#11335a', 'M3 17h18v1H3Z'],
    ['#ffdb83', 'M6 13a6 6 0 1 0 12 0 6 6 0 1 0-12 0Z', '#23325b'],
    ['#273576', 'M7.8 13a4.2 4.2 0 1 0 8.4 0 4.2 4.2 0 1 0-8.4 0Z'],
    ['#5083ff', 'M9 15q5 1 6-4 1 6-6 4Z'],
    ['#e9ffff', 'M9 13q0-3 4-3l-2 3ZM4 7h3v1.5H4Zm6-3h4l1 1.5H9Z'],
    ['#ff4c5f', 'M18 7h2v2h-2Z']
  ], null, 'graphics camera photo photography image lens capture snapshot screenshot media video film'],
  ['layers', 'Layers', [
    ['#a779ff', 'M2 16.5 12 12l10 4.5L12 22Z', '#53269e'],
    ['#7540e1', 'M12 21v-5h8Z'],
    ['#ff638e', 'M2 12 12 7l10 5-10 5.5Z', '#9f245c'],
    ['#e12b73', 'M12 16.6v-5h8Z'],
    ['#3ee4f1', 'M2 7.5 12 2l10 5.5L12 13Z', '#175b9c'],
    ['#1499d8', 'M12 12 5 8l7 1 8-1.5Z'],
    ['#d6fffb', 'M5 7.5 12 3l3 1.8-6 3ZM6 12l4 2-2-.2Z']
  ], null, 'graphics layers stack layout design ui ux interface components frontend composite editor'],
  ['picture', 'Picture frame', [
    ['#ffb843', 'M2 4h20v16H2Z', '#944222'],
    ['#e17529', 'm3 19 2-3h13l3-11v14Z'],
    ['#fff4ab', 'M3 5h17l-3 2H5L3 18Z'],
    ['#73e6ff', 'M5 7h14v10H5Z', '#914522'],
    ['#fff68b', 'M6.5 10a1.9 1.9 0 1 0 3.8 0 1.9 1.9 0 1 0-3.8 0Z'],
    ['#13887e', 'M7 16.3 14 9l4.3 4v3.3Z'],
    ['#eeffff', 'M11 12.2 14 9l2.5 2.5-2-.5-1 1.5-1-1Z'],
    ['#88dc4f', 'M5.7 14 9 12l6 4.3H5.7Z']
  ], null, 'graphics picture frame landscape painting gallery image photo artwork visual media assets']
];

const workshop = [
  ['wrench', 'Wrench', [
    ['#a4c9ed', 'M10 11C8 5 13 1 18 2l-4 4 4 4 4-4c1 5-3 10-9 8l-6 7c-3 3-7-1-4-4Z', '#234d83'],
    ['#4c83c3', 'M3 20q2 1 3-1l7-7q5 2 8-3-1 6-8 4l-6.5 7Q4 22 3 20Z'],
    ['#eefcff', 'M4 17.5 11 11q-1-6 5-8l-3 3q-2 2-1 5L6 17Zm10-10L17 11l-2 1Z'],
    ['#2d5184', 'M4 18.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0Z'],
    ['#ffbf3c', 'M3 3h4l2 3-2 3H3L1 6Z', '#9c5318'],
    ['#754022', 'M3.6 6a1.4 1.4 0 1 0 2.8 0 1.4 1.4 0 1 0-2.8 0Z'],
    ['#fff5a2', 'M3.5 4h3l-3 1Z']
  ], null, 'workshop wrench spanner tools fix repair maintenance mechanic engineering service'],
  ['gear', 'Gear', [
    ['#ffb431', 'M10 2h4l.5 2.5 1.7.7L18.5 4 21 6.5l-1.6 2.3.6 1.4 2.5.5v3.4l-2.7.5-.7 1.6 1.4 2.3-2.5 2.4-2.3-1.4-1.5.5-.5 2.5h-3.5L9.6 20 8 19.4l-2.2 1.3-2.5-2.5 1.4-2.3-.6-1.5-2.6-.6v-3.6l2.6-.6L4.7 8 3.3 5.8 6 3.3l2.2 1.5L9.5 4Z', '#924413'],
    ['#e77914', 'M3 12q2 4 5 4 8 4 12-5l1.8.4v2l-3 .6-1 2 1.6 2.4-1.5 1.4-2-1.4-2.5 1-.5 2.3h-2l-.5-2.5-2.5-1L6 19.7l-1.6-1.6L6 16l-1-2.5-2-.5Z'],
    ['#fff2a1', 'M6 11q1-6 7-5L9 8l-1 3Zm5-8h2v1h-2Zm5.5 3L18 5l1.5 1.5L18 8Z'],
    ['#ffd86b', 'M7.2 12a4.8 4.8 0 1 0 9.6 0 4.8 4.8 0 1 0-9.6 0Z', '#9c4b13'],
    ['#22506b', 'M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z'],
    ['#48d7cb', 'M9.6 12q1.4 2 4.8 0-2.4 4.5-4.8 0Z']
  ], null, 'workshop gear cog settings config automation engine operations ops mechanical engineering tools'],
  ['chip', 'Microchip', [
    ['#e99c2d', 'M6 1h2v22H6Zm5 0h2v22h-2Zm5 0h2v22h-2ZM1 6h22v2H1Zm0 5h22v2H1Zm0 5h22v2H1Z'],
    ['#3fe4ae', 'M6 4h12q2 0 2 2v12q0 2-2 2H6q-2 0-2-2V6q0-2 2-2Z', '#10536b'],
    ['#079182', 'M5 18 18 5h1v13l-1 1H6Z'],
    ['#cbffcd', 'M5 10V6l1-1h9L7 7Z'],
    ['#233555', 'M7 7h10v10H7Z', '#14405d'],
    ['#68ffc8', 'M8 10 9.5 9l3 3-3 3L8 14l2-2Zm4.5 3.5H16V15h-3.5Z'],
    ['#fffa95', 'M17.5 17.5H19V19h-1.5Z']
  ], null, 'workshop microchip chip processor cpu hardware computer code developer software terminal programming tech ai'],
  ['bug', 'Ladybug', [
    ['none', 'M10 6 7 2M14 6l3-4M7 12 2 9M6 14l-5 1m6 2-4 4m14-9 5-3m-4 5 5 1m-6 2 4 4', '#402644'],
    ['#433057', 'M6 10a6 6 0 1 1 12 0Z', '#301c3c'],
    ['#ff4550', 'M12 8C1 6 1 21 9 22l3-3 3 3C23 21 23 6 12 8Z', '#7c1538'],
    ['#ce0f45', 'M5 16q4 5 7 0 6 3 7-5 2 8-4 10l-3-3-3 3q-3-1-4-5Z'],
    ['#30203b', 'M11.2 8h1.6v11h-1.6ZM6 12a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0M14.4 12a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0M8 17a1.3 1.3 0 1 0 2.6 0 1.3 1.3 0 1 0-2.6 0M13.4 17a1.3 1.3 0 1 0 2.6 0 1.3 1.3 0 1 0-2.6 0Z'],
    ['#fff3d7', 'M5 13q0-5 5-4l-3 1ZM9 6h2v1.5H9Zm4 0h2v1.5h-2Z']
  ], null, 'workshop ladybug ladybird bug beetle insect debug debugging qa test testing errors issue review'],
  ['magnet', 'Magnet', [
    ['#ff5261', 'M3 5h5v8a4 4 0 0 0 8 0V5h5v8a9 9 0 0 1-18 0Z', '#95223f'],
    ['#cd184b', 'M4 14q2 6 8 5t7-7V7h1v6a8 8 0 0 1-16 1Z'],
    ['#aed7ff', 'M3 3h5v6H3Zm13 0h5v6h-5Z', '#29417f'],
    ['#598bd8', 'M6 4h1v4H4Zm13 0h1v4h-3Z'],
    ['#fff', 'M4 4h2L4 7Zm13 0h2l-2 3ZM4 10h1.6v5L4 13Z'],
    ['#ffbf24', 'M12 1h3l-2 4h2l-4 6 .6-4H9Z', '#995016']
  ], null, 'workshop magnet magnetic attract pull leads marketing physics field tools'],
  ['hammer', 'Hammer', [
    ['#ffad3c', 'M14 8 18 11 6 22q-3 1-4-3Z', '#83371d'],
    ['#e06422', 'M4 21 16 10l1 1L6 21Z'],
    ['#ffe794', 'M4 18.5 12 11l.5 1-8 7.5Z'],
    ['#7f9de1', 'M4 5q6-6 12-1l3 3v1l1-1 3 3-5 5-3-3 1-1-1 .5-6-6Z', '#273e79'],
    ['#4663ad', 'M6 4q4-2 7 0l4 5-2 1-5-5Zm11 8 4-3 1 1-4 4Z'],
    ['#dff4ff', 'M8 3q4-2 7 1l3 3-2 .5L12 4Zm9 8 3-3 .7.7-3 3Z'],
    ['#b83d1e', 'm5 17 2-2 3 3-2 2Z']
  ], null, 'workshop hammer build builder construction tools maker engineering compile develop']
];

const science = [
  ['microscope', 'Microscope', [
    ['#7085d8', 'M11 6C23 3 26 21 13 21H7v-3h6c8 0 6-11-1-9Z', '#2a3373'],
    ['#364494', 'M20 10q4 7-6 10h-4l5-1q6-2 5-9Z'],
    ['#2f456a', 'M2 15h11v2H2Zm3 4h14l2 3H3Z'],
    ['#40d9db', 'M5 4 9 2l6 9-6 3Z', '#194876'],
    ['#1584af', 'm9 4 5 6.5-4 2L8 8l3 2Z'],
    ['#293469', 'M3 4 10 1l1 2-7 3Zm6 10 5-3 .5 2-4.5 2Z'],
    ['#ffbc31', 'M10 8a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z', '#884318'],
    ['#e3feff', 'M6.5 6 8 5l2 5ZM16 7q4 0 4 4l-2-2ZM6 20h8l-2 1H5Z'],
    ['#fff5a0', 'M11.5 8q0-2 2.5-1l-1 1.5Z']
  ], null, 'science microscope biology lab research study analysis inspect detail discovery experiment'],
  ['atom', 'Atom', [
    ['none', 'M3 17C-1 10 17-2 21 7c4 7-14 19-18 10ZM3 7C7-2 25 10 21 17 17 26-1 14 3 7Z', '#3872d9'],
    ['none', 'M7.5 12c0-14 9-14 9 0s-9 14-9 0Z', '#04aac4'],
    ['#ff7657', 'M8.5 12a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0Z', '#a01f44'],
    ['#e5234e', 'M9.5 13q3 1 5-2 0 5-5 2Z'],
    ['#72f5ff', 'M1.3 9a2 2 0 1 0 4 0 2 2 0 1 0-4 0M18.7 15a2 2 0 1 0 4 0 2 2 0 1 0-4 0', '#214692'],
    ['#fff2a4', 'M10 12q0-2 2.5-2L11 12Z']
  ], null, 'science atom atomic nucleus particle electron physics energy quantum research data'],
  ['dna', 'DNA helix', [
    ['#9256ce', 'M7 2.5h10v2H7Zm1 7h8V11H8Zm0 3.5h8v1.5H8Zm-1 6.5h10v2H7Z'],
    ['#ff629b', 'M5 22q0-4 7-6.5c5-2 5-5 0-7Q5 6 5 2h3q0 2 5 3.5c8 3 8 10 0 13Q8 20 8 22Z', '#942268'],
    ['#e52b73', 'M7 21q0-2 5-4 6-2 6-6 2 4-5 7Z'],
    ['#37e3ed', 'M19 2q0 4-7 6.5c-5 2-5 5 0 7q7 2.5 7 6.5h-3q0-2-5-3.5c-8-3-8-10 0-13Q16 4 16 2Z', '#205699'],
    ['#008ace', 'M7 10q6-3 10-6-1 2-5 4l-5 4Zm1 5q9 3 10 6l-6-3Z'],
    ['#fff7ef', 'M6 3q1 2 5 3Q6 5 6 3Zm0 9q0-4 6-5.5L8 10Zm10 1q1-2-1-4 4 2 1 4Z']
  ], null, 'science dna helix double genetics biology genome sequence bioinformatics research'],
  ['telescope', 'Telescope', [
    ['#49659f', 'M10.5 12h3l5 10h-3l-3.5-7L9 22H6Z', '#273372'],
    ['#a388ff', 'M2 12 12 7l2.5 6-10 4.5Z', '#443087'],
    ['#ffbd3a', 'M7 8.5 18 3l4 8-12 4Z', '#954317'],
    ['#ed7324', 'M10 11.5 20 7l1 3.5L10.5 14Z'],
    ['#41d9f6', 'M16 3 19 1.5 23 11l-3 1Z', '#244588'],
    ['#fff3af', 'M8 9l8-4 .5 1.5-8 4ZM17 3l1.6-.6 1 3Z'],
    ['#273264', 'm1 12 2-1 3 6-2 1Z'],
    ['#ffe152', 'M5 1 6 4l3 1-3 1-1 3-1-3-3-1 3-1Z']
  ], null, 'science telescope astronomy stars explore discovery research optics observer space sky'],
  ['flask', 'Lab flask', [
    ['#bdf6fb', 'M8 2h8v3h-1v5l6 9q1.5 3-2 3H5q-3.5 0-2-3l6-9V5H8Z', '#246090'],
    ['#6bc2e8', 'M12.5 5h2v5.5l6 9h-2l-6-9Z'],
    ['#55d538', 'M8.5 13q3 2 7-.5l5 7.5q.5 1-2 1h-13q-2.5 0-2-1Z'],
    ['#099e73', 'M5 20q9 0 11-6l4.5 6q0 1-2 1H6Z'],
    ['#c8ff65', 'M8 13q3 1.5 7.5-.5l1.5 2q-5 3-10 0Z'],
    ['#f3ffff', 'M9 3h6v1H9zm1 3h1v5l-1 1.5ZM6 19l2-3h2l-2 3Zm7-2a1 1 0 1 0 2 0 1 1 0 1 0-2 0Z'],
    ['#2cd594', 'M3 7a1.7 1.7 0 1 0 3.4 0A1.7 1.7 0 1 0 3 7M18 9a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z']
  ], null, 'science lab flask beaker chemistry liquid test experiment testing research green bubbles'],
  ['bulb', 'Light bulb', [
    ['#ffda39', 'M8 17C8 14 4 14 4 9a8 8 0 1 1 16 0c0 5-4 5-4 8Z', '#bc5d09'],
    ['#ff9820', 'M6 11q7 6 13-4 1 5-3 7l-1 2H9Z'],
    ['#fff8b6', 'M6 10Q5 3 13 3L9 6 8 10Z'],
    ['none', 'M11 17 9 10l3 2 3-2-2 7', '#bc5d09'],
    ['#98bde9', 'M8 16h8v4l-2 2h-4l-2-2Z', '#394579'],
    ['#485790', 'M9 18.5 15 17v1.5l-6 1.4Z'],
    ['#ffad17', 'M1 4 4 6 3 7 1 6Zm0 10 3-1 1 1-3 2Zm22-10v2l-2 1-1-1Zm-3 9 3 1-1 2-3-2Z']
  ], null, 'science light bulb idea ideas brainstorm invention innovation discovery creative thinking']
];

const writing = [
  ['quill', 'Quill', [
    ['#46c7ff', 'M5 18Q4 7 12 4l-1 4 4-5 7-1-1 7-5 3 4-.5Q16 19 5 18Z', '#1d478a'],
    ['#3869dc', 'M6 17 21 3l-1 5-7 5 5-.5Q15 18 6 17Z'],
    ['#b5f7ff', 'M6 14q0-4 5-8l-1 4Zm6-5 4-5 4-1Z'],
    ['#1a366c', 'M2 22q2-6 16-16L5 20 4 22Z'],
    ['#2f64bc', 'M6 22q2-3 8-2t8-1q-1 4-8 3t-8 0Z'],
    ['#ffd056', 'm5 16 3 3-1.5 1.5-3-3Z', '#98541a']
  ], null, 'writing quill feather pen ink writer author copywriting poetry compose draft editorial'],
  ['book', 'Open book', [
    ['#35afab', 'M1.5 6h21v14Q18 19 12 21q-6-2-10.5-1Z', '#154374'],
    ['#fff2bf', 'M3 4q5-1 9 2 4-3 9-2v13q-5-1-9 2-4-3-9-2Z', '#865036'],
    ['#ebbd76', 'M10 6l2 1 2-1-1 11-1 1-1-1Zm-6 9q3-1 6 1H4Zm10 1q3-2 6-1v1Z'],
    ['#fffef1', 'M4 5q3-.5 6 1L4 12Zm11 1 5-1-5 4Z'],
    ['#aa724b', 'M5 8q3 0 5 1v1.4q-2-1-5-1Zm0 3q3 0 5 1v1.4q-2-1-5-1Zm9-2q2-1 5-1v1.4q-3 0-5 1Zm0 3q2-1 5-1v1.4q-3 0-5 1Z'],
    ['#f32c5b', 'M15 4.8 18 4v7l-1.5-1-1.5 2Z']
  ], null, 'writing open book reading reader library docs documentation knowledge learning education story'],
  ['scroll', 'Scroll', [
    ['#e69442', 'M5 2h14q3 0 3 5h-6v10H4L2 7q0-5 3-5Z', '#904721'],
    ['#ffdf95', 'M5 2h14q-3 1-2 6l2 10q0 4-4 4H6L2.5 7Q2 2 5 2Z', '#904721'],
    ['#fff8cd', 'M4 7q-1-4 2-4h10l-2 2H7q-2 0 0 10H5Z'],
    ['#db9237', 'M15 6q1 5 3 12-.2 2-2 2h-3l1-3Z'],
    ['#92522f', 'M6 7h8v1.5H6.3Zm.6 3h8v1.5H7Zm.6 3h5v1.5H7.5Z'],
    ['#fdb653', 'M2 16h12q-1 4 2 6H5q-3 0-3-6Z', '#904721'],
    ['#fff1ad', 'M3 17h10v1.5H4Z']
  ], null, 'writing scroll paper parchment manuscript script spec notes document history records policy'],
  ['megaphone', 'Megaphone', [
    ['#72bcef', 'M5 13h5l2 8-4 1Z', '#264685'],
    ['#2970c9', 'M7 14h2l2 6-1.5.5Z'],
    ['#ff5159', 'M2 10q0-2 2-2h4l10-5v15L8 14H4q-2 0-2-2Z', '#972047'],
    ['#be194b', 'M9 11q3 2 8 1v5l-8-3Z'],
    ['#ffe5b4', 'M7 8h3v6H7Zm4 0 5-3v2l-5 2.5Z'],
    ['#ffaf32', 'M16 3q2-2 3 0v15q-1 2-3 0Z', '#9e3526'],
    ['#fff4a9', 'M17 4h1v8h-1ZM3 10q0-1 3-1v1.5H3Z'],
    ['#ff9624', 'M20 7l2-3 1 2-2 2Zm0 3h3v2h-3Zm1 3 2 2-1 2-2-3Z']
  ], null, 'writing megaphone announcement broadcast marketing communication community media campaign copy pr launch'],
  ['newspaper', 'Newspaper', [
    ['#85acd4', 'M15 8h7v10q0 3-3 3h-4Z', '#324876'],
    ['#f3f9ff', 'M2 3h16v15q0 2 2 3H5q-3 0-3-3Z', '#324876'],
    ['#c9dbf1', 'M3 14q2 5 13 3V5h1v14l1 1H5q-2 0-2-2Z'],
    ['#354478', 'M4 5h12v3H4Zm7 5h5v1.5h-5Zm0 3h5v1.5h-5Zm-7 3h12v1.5H4Z'],
    ['#ff6551', 'M4 10h5.5v4.5H4Z'],
    ['#ffbb61', 'M4 14.5 6.5 12l3 2.5Z'],
    ['#fff', 'M3 4h10L3 5Zm16 5h1v8h-1Z']
  ], null, 'writing newspaper news press articles journalism blog newsletter media reporting content publishing'],
  ['seal', 'Wax seal', [
    ['#ffba38', 'M7 12 4 22l4-1.5 2 2.5 2-9 2 9 2-2.5 4 1.5-3-10Z', '#9d4720'],
    ['#ea7626', 'm6 19 2-6 3 2-1 3Zm8-4 3-2 1 6-3-1Z'],
    ['#f54269', 'M8 3q4-4 8 0 5 0 5 5 3 4-1 7-1 4-6 3-3 3-7-1-5 0-4-5-3-4 1-6 0-3 4-3Z', '#8b173d'],
    ['#bc1746', 'M5 12q8 4 15-5l-.5 5q-3 7-9 5Z'],
    ['#e01d53', 'M6 10a6 6 0 1 0 12 0 6 6 0 1 0-12 0Z', '#ff8991'],
    ['#ffe471', 'M12 5.5 13.5 9l3 1-3 1.5-1.5 3-1.5-3-3-1.5 3-1Z'],
    ['#ffe6d6', 'M5 8q0-5 6-4L8 5Zm6 2 1-2v2Z']
  ], null, 'writing wax seal stamp letter signature official legal approval approved verify sign review']
];

const finance = [
  ['coin', 'Gold coin', [
    ['#ffbd1a', 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0Z', '#ab5209'],
    ['#e7840c', 'M3 14Q12 24 21 9a9 9 0 0 1-18 5Z'],
    ['#fff384', 'M3 12Q3 4 12 3l-2 4Zm13 6 4-5q0 4-4 5Z'],
    ['#ffda41', 'M5 12a7 7 0 1 0 14 0 7 7 0 1 0-14 0Z', '#e08a15'],
    ['#ffb222', 'M6 13q7 4 12-3 1 5-4 7t-8-4Z'],
    ['#99500b', 'M11 6h2v1.5q2 0 3 1.5l-1.5 1.5q-1.5-2-4-1 0 1.5 2 1.5 4 0 3.5 3.5-.5 2-3 2V18h-2v-1.5Q9 16 8 15l1-1.5q2 1.5 4.5.5.5-1-2.5-1.2-3-.3-3-2.8 0-2 3-2.5Z'],
    ['#fff7b0', 'M7 10q1-4 4-4L8 8Z']
  ], null, 'finance gold coin dollar money cash currency billing payment budget cost revenue sales'],
  ['scales', 'Scales', [
    ['none', 'M2 14 5.5 6 9 14m6 0 3.5-8 3.5 8', '#815038'],
    ['#ffc747', 'M11 5h2v14h3l2 3H6l2-3h3Z', '#99501d'],
    ['#dda030', 'M3 5q9-3 18 0v2q-9-2-18 0Z', '#92461e'],
    ['#38b7cc', 'M1 13h9q-1 8-9 0Zm13 0h9q-1 8-9 0Z', '#1d527b'],
    ['#b2f9fe', 'M2.5 13.8h6L4 15Zm14 0h5L17 15Z'],
    ['#ffb229', 'M9.5 4.5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0Z', '#95401a'],
    ['#fff6ad', 'M10.5 5q0-2 2.5-1.5L11 5Zm-2 15h6l-3 1h-4Z']
  ], null, 'finance scales balance accounting legal law justice audit compliance risk compare fairness'],
  ['chart', 'Growth chart', [
    ['#78a6ff', 'M3 14h4v7H3Zm7-3h4v10h-4Zm7 1h4v9h-4Z', '#2b4a98'],
    ['#4762d9', 'M4 20 6 16v4Zm7 0 2-6v6Zm7 0 2-5v5Z'],
    ['#c4eaff', 'M4 15h2l-2 3Zm7-3h2l-2 3Zm7 1h2l-2 3Z'],
    ['#2bde8d', 'M1.5 10 8 4l5 3 4-3-2-2h7v7l-2.5-2.5-6.5 5-5-3.3L3 13Z', '#07664f'],
    ['#b5ff87', 'M3 10 8 5l4 3-4-1.5-4.5 4ZM17 3h4l-1 1-3 1 1-1Z']
  ], null, 'finance growth chart trend graph data analytics metrics reporting stocks market sales dashboard'],
  ['safe', 'Vault', [
    ['#888bd7', 'M2 5q0-3 3-3h14q3 0 3 3v13q0 2-2 2v2h-4v-2H8v2H4v-2q-2 0-2-2Z', '#373568'],
    ['#4b4894', 'M3 17 21 4v14l-2 1H5Z'],
    ['#bec3ff', 'M5 5h14v12H5Z', '#393870'],
    ['#6462b4', 'M6 16 18 6v10Z'],
    ['#ffa928', 'M7 11a4.8 4.8 0 1 0 9.6 0 4.8 4.8 0 1 0-9.6 0Z', '#382d64'],
    ['#fff287', 'M8 11q0-4 5-4l-2 3Z'],
    ['#4b3167', 'M10 11a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0Zm1-4h1.5v4H11ZM3 7h3v3H3Zm0 5h3v3H3Z'],
    ['#ebf6ff', 'M4 3h14L4 4.5Zm13 4h1v6h-1Z']
  ], null, 'finance vault safe bank treasury storage security privacy backup protected cash'],
  ['briefcase', 'Briefcase', [
    ['#f4ad4c', 'M7 8V5q0-2 2-2h6q2 0 2 2v3h-2V5H9v3Z', '#6a322a'],
    ['#b76432', 'M2 8h20v11q0 2-2 2H4q-2 0-2-2Z', '#652137'],
    ['#873533', 'M3 17q12 4 18-5v7q0 1-2 1H5Z'],
    ['#f2823c', 'M2 8q0-1 2-1h16q2 0 2 1v5q-10 4-20 0Z', '#772739'],
    ['#a44127', 'M5 8h2v12H5Zm12 0h2v12h-2Z'],
    ['#ffce44', 'M10 12h4v5h-4Z', '#6c3131'],
    ['#ffedb1', 'M3 8h13L4 9.5Zm8 5h2v1.5h-2Z']
  ], null, 'finance briefcase business work office portfolio client project operations jobs enterprise'],
  ['piggy', 'Piggy bank', [
    ['#ffc72a', 'M8 5a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0Z', '#bd6115'],
    ['#fff4ae', 'M9 5q0-3 4-2l-2 2Z'],
    ['none', 'M5 13q-5 1-3-3 1-2 2 1H1', '#bc396b'],
    ['#ff95bc', 'M4 14q0-8 11-7l4-2v4l1.5 2H23v6h-3l-2 2v3h-4l-.5-2h-4L9 22H5v-4Z', '#a6255c'],
    ['#f35589', 'M5 14q5 7 15 1l-1 2-2 1v3h-2l-.5-2h-6L8 21H6v-3Zm15-2h2v4h-2Z'],
    ['#7b214f', 'M8 9h6v1.5H8Zm8 3a1.3 1.3 0 1 0 2.6 0 1.3 1.3 0 1 0-2.6 0Z'],
    ['#fff0ea', 'M5.5 15q0-4 4-4L7 15ZM16 8l2-1v2Z']
  ], null, 'finance piggy bank pig savings save money budget thrift investing cost accounting']
];

const arcade = [
  ['controller', 'Controller', [
    ['#957afb', 'M2 13C3 4 6 3 11 6h2c5-3 8-2 9 7 2 10-3 9-7 3H9c-4 6-9 7-7-3Z', '#392666'],
    ['#5e38c9', 'M2.5 14q1 6 6 0h7q4 4 6-3 2 14-6 4H9q-7 8-6.5-1Z'],
    ['#e5c8ff', 'M3.5 10q1-6 6-4l-4 1Zm10-3q4-4 6 0Z'],
    ['#30204e', 'M6 8h2v2h2v2H8v2H6v-2H4v-2h2Z'],
    ['#ffde36', 'M16.7 9a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0Z', '#592679'],
    ['#5affdd', 'M13.5 12a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0Z', '#392878']
  ], null, 'arcade controller console player video joystick play interactive buttons retro'],
  ['alien', 'Pixel alien', [
    ['#70ec58', 'M4 3h3v3h3v2h4V6h3V3h3v4h-2v2h3v3h2v5h-3v-2h-2v4h2v2h-5v-3H9v3H4v-2h2v-4H4v2H1v-5h2V9h3V7H4Z', '#155747'],
    ['#12aa6c', 'M4 12v2h3v5h1v-2h8v2h1v-5h3v-2h-4v3H8v-3Z'],
    ['#183e4e', 'M7 10h3v4H7Zm7 0h3v4h-3Zm-3 4h2v2h-2Z'],
    ['#d4ffb1', 'M4 10h2v2H4Zm3-2h2v1H7Zm4 1h3v2h-3Zm7-5h1v2h-1Z'],
    ['#ff7a95', 'M5 13h2v1.5H5Zm12 0h2v1.5h-2Z']
  ], null, 'arcade pixel alien sprite retro space monster video play invader green'],
  ['dice', 'Dice', [
    ['#ff677c', 'M2 7 12 2l10 5v11l-10 5-10-5Z', '#931e45'],
    ['#ffd5c7', 'M3 7 12 3l9 4-9 4.5Z'],
    ['#ce164d', 'M12 12 21.3 8v9.5L12 22Z'],
    ['#ff3e61', 'M3 13q3 5 8 4v5l-8-4Z'],
    ['#9f2041', 'M9.6 7a2.4 1.3 0 1 0 4.8 0 2.4 1.3 0 1 0-4.8 0Z'],
    ['#fff9e0', 'M3.7 12a1.3 1.7 0 1 0 2.6 0 1.3 1.7 0 1 0-2.6 0M8 17a1.3 1.7 0 1 0 2.6 0 1.3 1.7 0 1 0-2.6 0M13.5 17.5a1.2 1.5 0 1 0 2.4 0 1.2 1.5 0 1 0-2.4 0M16 14.5a1.2 1.5 0 1 0 2.4 0 1.2 1.5 0 1 0-2.4 0M18.5 11.5a1.2 1.5 0 1 0 2.4 0 1.2 1.5 0 1 0-2.4 0Z'],
    ['#fff', 'M5 7 12 3.5l-2 2.2L6 8Z']
  ], null, 'arcade dice die roll random chance luck probability tabletop board play simulation'],
  ['trophy', 'Trophy', [
    ['#ffb318', 'M6 5H1.5q0 9 7.5 9v-3Q5 11 4 8h3Zm12 0h4.5q0 9-7.5 9v-3q4 0 5-3h-3Z', '#ab510d'],
    ['#ffcb2f', 'M5 3h14q0 10-5.5 12v2l3.5 2H7l3.5-2v-2Q5 13 5 3Z', '#a45114'],
    ['#ea8310', 'M7 10q7 5 11-6-.3 8-5.5 10v3l2 1H11l1-4Z'],
    ['#fff190', 'M6 4h11l-2 1H8l1 5Q7 9 6 4Z'],
    ['#e34e2b', 'M12 5 13 7.4l2.6.1-2 1.8.6 2.2-2.2-1.3-2.2 1.3.6-2.2-2-1.8 2.6-.1Z'],
    ['#6b4877', 'M6 18.5h12l1 3.5H5Z', '#49253e'],
    ['#ffe692', 'M9 19.5h6V21H9Z']
  ], null, 'arcade trophy cup award winner win achievement success goal champion gold competition'],
  ['knight', 'Chess knight', [
    ['#d5dfff', 'M5 19q0-4 6-8l-6 3-3-3 6-7V1.5l4 2Q21 4 19 19Z', '#313567'],
    ['#7e85cd', 'M7 18q6-3 7-9-4 1-6 3l5-6q5 2 5 12ZM3 11l4-1-2 3Z'],
    ['#535497', 'M13 4q7 1 8 11l-3-1q0-6-5-10Z', '#313567'],
    ['#fff', 'M5 9 9 4l3 1-4 2Zm3 8 4-4-2 4Z'],
    ['#252349', 'M8 7.5a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0Z'],
    ['#8ea0db', 'M5 18h14l2 4H3Z', '#313567'],
    ['#ffe17d', 'M6 19h12l.75 1.5H5.25Z']
  ], null, 'arcade chess knight horse strategy tactics planning logic puzzle board play decision'],
  ['shield', 'Shield', [
    ['#ffc12c', 'M12 2q4 3 10 3 0 13-10 17Q2 18 2 5q6 0 10-3Z', '#933a26'],
    ['#3478ee', 'M12 5q3 2 7 2 0 9-7 12-7-3-7-12 4 0 7-2Z', '#75365a'],
    ['#2445ba', 'M12 6q2 1.5 6 2 0 7-6 10Z'],
    ['#efffff', 'M12 6.5 14 9l-1 5h-2l-1-5Z'],
    ['#f85a44', 'M8 13h8v2h-3v2h-2v-2H8Z'],
    ['#fff59b', 'M3 6q5 0 9-3L8 6 4 7l1 6Zm13 9 4-5q0 4-4 5Z'],
    ['#88e8ff', 'M6 8h3l-2 3Z']
  ], null, 'arcade shield sword armor defence defense guard security protection safety guardian play']
];

const cafe = [
  ['espresso', 'Espresso', [
    ['#ff9050', 'M16 9q7-2 6 3-1 5-7 5l1-2.5q4 0 4-3H16Z', '#90282a'],
    ['#ff5541', 'M3 9h14q1 11-7 11T3 9Z', '#90282a'],
    ['#c52c39', 'M4 13q7 7 12-1-1 7-6 7-5 0-6-6Z'],
    ['#673024', 'M3 9c0-3 14-3 14 0s-14 3-14 0Z', '#ffcc86'],
    ['#ffd3a0', 'M6 9q1-2 8 0l-2 .5H7Z'],
    ['#a6d5fa', 'M1.5 19h19q-2 3-5 3h-9q-4 0-5-3Z', '#404477'],
    ['#fff6e5', 'M4.5 12H6l1 4q-2-1-2.5-4ZM4 20h12l-2 1H6Z'],
    ['#dc8a56', 'M7 6Q3 4 8 1 6 4 9 4Zm4 0q3-2 0-5 6 2 2 5Z']
  ], null, 'cafe espresso coffee cup hot latte mocha drink caffeine break morning energy'],
  ['matcha', 'Matcha', [
    ['#36b494', 'M3 11h18q0 7-5 9v2H8v-2q-5-2-5-9Z', '#17594f'],
    ['#127b78', 'M4 14q6 6 16-1-1 6-6 6v2h-4v-2Z'],
    ['#99e330', 'M3 11c0-5 18-5 18 0s-18 5-18 0Z', '#155a49'],
    ['#eaffab', 'M5 11q2-4 11-2-6 0-8 2 3 2 7 0-1 3-8 1ZM6 16l4 2H8Z'],
    ['#ffce65', 'M12 12 14 6l5-5 2 1.5L17 8l-1 4Z', '#975122'],
    ['#ce8232', 'M14 6l4 1-1.5 2-3-1Zm1 2-1 4h1Z'],
    ['#fff2ab', 'M16 5.5 19 2l1 .5-3 3Z'],
    ['#97edc0', 'M7 19q4 1 10-1-3 3-10 1Z']
  ], null, 'cafe matcha green tea bowl whisk drink calm focus zen break'],
  ['croissant', 'Croissant', [
    ['#ffb321', 'M3 10Q12-2 21 10c4 5-1 13-4 11l-1-6H8l-1 6c-4 2-8-6-4-11Z', '#ab4214'],
    ['#d65c17', 'M2 15q3 3 6 0l-2 5q-3-1-4-5Zm14 0q3 2 6 0-1 4-4 5Z'],
    ['#ffcd4d', 'M9 5Q4 4 2 10l5 6 4-2Zm6 0q5-1 7 5l-5 6-4-2Z', '#b4490f'],
    ['#f08918', 'M3 10q3 2 5-3l2 6-3 2Zm18 0q-2 1-4-3l-3 6 3 2Z'],
    ['#ffb02e', 'M7 5q5-4 10 0l-2 10q-3 2-6 0Z', '#a63c13'],
    ['#e3660a', 'M9 11q3 2 7-5l-1.5 8.5q-3 2-5 0Z'],
    ['#fff5ad', 'M8 6q4-4 8-1l-5 1-2 3ZM3 10q1-4 4-4ZM18 6q2 0 2.5 3Z']
  ], null, 'cafe croissant bread pastry bakery butter breakfast baking food french snack'],
  ['ramen', 'Ramen', [
    ['none', 'M7 11 19 1M10 11 23 3', '#a24f2e'],
    ['#238fea', 'M1.5 11h21q-1 8-6.5 9v2H8v-2q-5.5-1-6.5-9Z', '#173d7d'],
    ['#1748b6', 'M5 16q8 4 16-3-1 5-6 6v2H9v-2Z'],
    ['#ffe495', 'M2 11c0-4 20-4 20 0s-20 4-20 0Z', '#8c371e'],
    ['#ed8d21', 'M4 11q2-3 5-1t5 0q3-2 5 1l-5 1-6-.5Z'],
    ['#18ad6a', 'M5 9 4 5l4-1 2 6Z', '#07534b'],
    ['#fff4ce', 'M12 10c-1-5 5-7 7-3 3 5-6 7-7 3Z', '#a34e23'],
    ['#ff9d0f', 'M14 9a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z'],
    ['#aceaff', 'M4 13.5q8 3 16 0-3 6-16 0Z']
  ], null, 'cafe ramen noodles soup chopsticks bowl egg food cooking lunch japanese'],
  ['pizza', 'Pizza', [
    ['#ffcf37', 'M4 5q10-3 16 6L3 22Z', '#ad4016'],
    ['#ff8b1e', 'M4 20 17 8l2 3-15 10Z'],
    ['#ee3835', 'M6 9a2.3 2.3 0 1 0 4.6 0 2.3 2.3 0 1 0-4.6 0M12 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0M5.5 15a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0Z'],
    ['#18a558', 'M9 14q-1-3 3-3l-1 3Zm5-8 1 4-3-1Z'],
    ['#f79931', 'M4 6C1 5 2 2 5 2q12-1 17 8 1 4-3 3Q14 5 4 6Z', '#a84413'],
    ['#d76612', 'M8 4q10 1 13 8h-1.5Q15 5 8 5Z'],
    ['#fff4a6', 'M3 4q2-2 9 0Zm2 3h1l-1 6Zm9-2q3 0 5 4Z']
  ], null, 'cafe pizza slice cheese pepperoni food dinner party italian delivery'],
  ['donut', 'Donut', [
    ['#efa238', 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0ZM9 12a3 3 0 1 1 6 0 3 3 0 1 1-6 0Z', '#9a381f'],
    ['#cf5b19', 'M3 14Q10 24 21 12q-1 9-9 9-7 0-9-7Z'],
    ['#ff74b6', 'M2.5 12a9.5 9.5 0 1 1 19 0q0 3-3 2-3 7-7 3-4 3-5-2-4 1-4-3ZM9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z', '#b62968'],
    ['#fff4c7', 'M4 11q1-6 7-7L7 8Zm9-6 3 1-1 1.5-3-1Z'],
    ['#00b6ce', 'M7 6l3 1-.5 1.5-3-1Zm9 6 2-2 1 1-2 2Z'],
    ['#ffe045', 'M5 13l2-2 1 1-2 2Zm9 4 2-3 1 1-1.5 2.5Zm2-10 2-1 1 2-2 1Z']
  ], null, 'cafe donut doughnut pastry sprinkles dessert sweet pink sugar snack treat bakery']
];

const critters = [
  ['cat', 'Cat', [
    ['#c3a3fa', 'M3 12 3.5 3 9 6q3-1 6 0l5.5-3 .5 9c3 12-21 12-18 0Z', '#563072'],
    ['#9970dc', 'M4 15q9 7 16-4 2 9-8 9-6 0-8-5ZM8 7l2 3 1-4h2l1 4 2-3Z'],
    ['#ffacd2', 'M5 9V5.5l3 2Zm11-1.5 3-2V9Z'],
    ['#fff4e9', 'M8 16q0-3 4-2 4-1 4 2t-4 2q-4 1-4-2ZM5 12q0-3 3-3l-1 2Z'],
    ['#312047', 'M6.5 12.3a1.5 1.8 0 1 0 3 0 1.5 1.8 0 1 0-3 0M14.5 12.3a1.5 1.8 0 1 0 3 0 1.5 1.8 0 1 0-3 0M10.5 14h3L12 16.2Z'],
    ['none', 'M6 15 1 14m5 3-4 1m16-3 5-1m-5 3 4 1', '#563072'],
    ['#fff', 'M7 12v-1h1v1Zm8 0v-1h1v1Z']
  ], null, 'critters cat kitten kitty feline pet animal whiskers curious purple'],
  ['fox', 'Fox', [
    ['#ff8b27', 'M2 2q6 1 8 4h4q2-3 8-4l-2 9 2 4-10 7-10-7 2-4Z', '#88332a'],
    ['#e34a1d', 'M12 7h2l6-3-1 7 2 4-9 6Z'],
    ['#603036', 'M4 4.5 8 7 5 10ZM16 7l4-2.5-1 5.5Z'],
    ['#fff3d9', 'M3 15q5-5 9 2 4-7 9-2l-9 6Z'],
    ['#ffc97c', 'M5 15q4 0 7 4l4-3 3-1-7 6Z'],
    ['#482134', 'M6 11q4-1 4 3-3 1-4-3Zm12 0q-4-1-4 3 3 1 4-3Zm-8 6q2-1 4 0 0 3-2 3t-2-3Z'],
    ['#ffe185', 'M6 10q2-4 6-3l-3 2ZM15 7l3-2-1 2Z']
  ], null, 'critters fox vixen animal woodland forest clever strategy orange wild'],
  ['owl', 'Owl', [
    ['#199baa', 'M3 3 9 5q3-1 6 0l6-2-1 6q5 13-8 13T4 9Z', '#203960'],
    ['#12618a', 'M4 13q5 0 8 4l6-5 2-2q2 11-8 11T4 13Z'],
    ['#bdf4ed', 'M7 15q5-6 10 0-1 6-5 6t-5-6Z'],
    ['#ffcf4c', 'M3.5 10.5a4.5 4.5 0 1 0 9 0 4.5 4.5 0 1 0-9 0M11.5 10.5a4.5 4.5 0 1 0 9 0 4.5 4.5 0 1 0-9 0Z', '#203960'],
    ['#222447', 'M5.7 10.5a2.3 2.6 0 1 0 4.6 0 2.3 2.6 0 1 0-4.6 0M13.7 10.5a2.3 2.6 0 1 0 4.6 0 2.3 2.6 0 1 0-4.6 0Z'],
    ['#ff8733', 'M10 14l2-1.5 2 1.5-2 3Z', '#99402c'],
    ['#fff', 'M6.5 10.3V9h1.6v1.3Zm8 0V9h1.6v1.3ZM9 18l2 1-1 1Zm4 1 2-1-1 2Z']
  ], null, 'critters owl bird night wisdom wise study learning research teacher mentor'],
  ['frog', 'Frog', [
    ['#83de42', 'M3 11C0 4 9 1 11 7h2c2-6 11-3 8 4 8 13-26 13-18 0Z', '#14653c'],
    ['#27b955', 'M2.5 14q6 7 18-3 4 7-8 9-9 0-10-6Z'],
    ['#fff9b2', 'M4 9a3.3 3.3 0 1 0 6.6 0A3.3 3.3 0 1 0 4 9M13.4 9A3.3 3.3 0 1 0 20 9a3.3 3.3 0 1 0-6.6 0M6 17q6-3 12 0-6 6-12 0Z'],
    ['#193b3c', 'M5.4 9a1.9 2 0 1 0 3.8 0 1.9 2 0 1 0-3.8 0M14.8 9a1.9 2 0 1 0 3.8 0 1.9 2 0 1 0-3.8 0Z'],
    ['none', 'M8 14q4 4 8 0', '#185239'],
    ['#ff8971', 'M4 13h3v2H4Zm13 0h3v2h-3Z'],
    ['#fff', 'M6 9V8h1v1Zm10 0V8h1v1ZM4 7q0-2 3-2Z']
  ], null, 'critters frog toad amphibian pond green happy smile animal nature'],
  ['panda', 'Panda', [
    ['#3b3754', 'M1 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M15 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0Z', '#211d37'],
    ['#fffbeb', 'M12 5C0 5-2 21 12 21S24 5 12 5Z', '#292642'],
    ['#cacce5', 'M4 15q9 7 16-3 1 8-8 8-6 0-8-5ZM2 7q0-4 4-3Z'],
    ['#332f49', 'M5 12c2-5 7-3 5 1s-7 4-5-1Zm14 0c-2-5-7-3-5 1s7 4 5-1Zm-9 3q2-1.5 4 0-2 4-4 0Z'],
    ['#ff8d9d', 'M5 15.5h3V17H5Zm11 0h3V17h-3Z'],
    ['#fff', 'M7 11h1.6v1.6H7Zm8.4 0H17v1.6h-1.6ZM9 7h6l-4 1Z']
  ], null, 'critters panda bear cub bamboo black white wildlife animal cute'],
  ['koi', 'Koi', [
    ['#ff804a', 'M8 15Q2 14 2 9q3 1 5-1l4 2Zm5-3 4 3q-2 2-1 6-5-1-6-6ZM7 16Q4 16 1 19l4 .5L6 23q4-2 3-7Z', '#963331'],
    ['#fff1cc', 'M6 18Q5 4 17 2c7-1 7 7 1 10Q9 15 8 18Z', '#904134'],
    ['#ff502f', 'M12 4q3-2 6-1-2 4 2 6l-3 3-4-2q3-4-1-6ZM7 11q4-4 5 1l-5 4Z'],
    ['#e52422', 'M8 17q5-8 10-7l-3 2-4 2ZM3 19l4-2-1 5-1-3Z'],
    ['#3b2642', 'M17 6a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0Z'],
    ['#fff', 'M8 11q1-5 6-6l-2 3Zm7-7q2-2 5 0h-2Z'],
    ['#52d8ea', 'M19 16a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0Z']
  ], null, 'critters koi fish carp pond water lucky orange animal swim']
];

const cosmos = [
  ['ufo', 'Flying saucer', [
    ['#69e6bb', 'M9 14h6l5 7q-8 3-16 0Z', '#1c948b'],
    ['#c1ff90', 'M11 15h2l2 6H9Z'],
    ['#5ae4ef', 'M5 11q1-9 7-9t7 9Z', '#294180'],
    ['#1b8bd4', 'M7 9q7-1 8-5l3 6Z'],
    ['#e8ffff', 'M7 8q1-5 6-5l-3 2-1 3Z'],
    ['#aa76ff', 'M1 12q0-4 11-4t11 4-11 4-11-4Z', '#4a267e'],
    ['#6730ba', 'M2 12q10 3 20 0-3 4-13 3Z'],
    ['#ffe965', 'M4 11h3v2H4Zm6.5 0h3v2h-3Zm6.5 0h3v2h-3Z'],
    ['#fff3ff', 'M5 10q5-2 11-.5L8 10Z']
  ], null, 'cosmos ufo flying saucer alien spaceship space discovery sci fi unknown'],
  ['shooting-star', 'Shooting star', [
    ['#fb619c', 'M7 10Q11 2 23 2L12 15Z', '#952369'],
    ['#ffab30', 'M6 9q9-4 16 0-7 0-12 6Z', '#be451e'],
    ['#ffdf3b', 'M6 6 10 10l5.5-1-2.5 5 3 5-6-1-4 4-.5-6-4.5-3 5-2Z', '#ad4515'],
    ['#f99012', 'M3 13q6 2 11-3l-2 4 2.5 4-5-.8L7 20l-.3-5Z'],
    ['#fff9b9', 'M7 8 9 11l-2 3-3-1 3-1ZM11 8q5-4 9-4l-5 2Z'],
    ['#b57fff', 'M19 13l1 2 3 1-3 1-1 3-1-3-2-1 2-1ZM3 2l1 2 2 1-2 1-1 2-1-2-2-1 2-1Z']
  ], null, 'cosmos shooting star trail wish sparkle space sky streak fast magic'],
  ['helmet', 'Astronaut helmet', [
    ['#f3f9ff', 'M3 12C3-1 21-1 21 12q0 6-5 8H8q-5-2-5-8Z', '#344673'],
    ['#a7bcdf', 'M4 14q11 6 16-5 2 10-8 11Z'],
    ['#ffad35', 'M5 12C5 5 19 5 19 12s-14 7-14 0Z', '#332c5c'],
    ['#cc5f20', 'M6 13q8 1 12-4 3 8-6 7-5 0-6-3Z'],
    ['#753738', 'M8 15q7-1 10-3 0 5-10 3Z'],
    ['#fffad6', 'M7 12q0-4 7-4l-4 2-1 2ZM14 10l2-1-1 2Z'],
    ['#6a96d6', 'M1.5 10h3v6h-3Zm18 0h3v6h-3ZM7 19h10l1 3H6Z', '#2c4672'],
    ['#fc6843', 'M10 19.7h4v1.6h-4Z']
  ], null, 'cosmos astronaut helmet visor spacesuit pilot astronautics space explorer mission crew'],
  ['galaxy', 'Galaxy', [
    ['#8155f6', 'M2 16C0 7 15-1 20 5c-4-1-9 1-11 4 7-6 18-3 12 6-3 5-12 9-17 4 6 1 10-2 12-5-5 5-13 6-14 2Z', '#471998'],
    ['#ff73e0', 'M3 15q0-8 12-11Q3 10 7 15q1 1 5-1-5 5-9 1Zm6-4q7-6 12-2 2 5-6 9 6-6 3-9Z'],
    ['#49dcfe', 'M4 14q2-6 7-7L6 12l1 4Zm8 5q9-6 7-9 5 5-7 9Z'],
    ['#ffe399', 'M8 14q1-5 7-5 1 5-7 5Z'],
    ['#fff', 'M10 13q1-3 4-3l-2 3Z'],
    ['#ffc249', 'M4 1 5 4l3 1-3 1-1 3-1-3-3-1 3-1ZM20 16l1 2 2 1-2 1-1 3-1-3-2-1 2-1Z']
  ], null, 'cosmos galaxy nebula spiral stars universe space astronomy deep night purple'],
  ['satellite', 'Satellite', [
    ['#5788ff', 'M1.5 6h6v11h-6Zm15 0h6v11h-6Z', '#273d8c'],
    ['#324abd', 'M2 16 7 8v8Zm15 0 5-8v8Z'],
    ['#9deeff', 'M4 7h1v9H4Zm15 0h1v9h-1ZM2 9h5v1.5H2Zm15 0h5v1.5h-5ZM2 13h5v1H2Zm15 0h5v1h-5Z'],
    ['none', 'M7 12h10M12 2v7', '#252e6d'],
    ['#ffd44a', 'M8.5 7h7v10h-7Z', '#974915'],
    ['#ed8128', 'M9.2 16 15 9v7Z'],
    ['#e2ebfa', 'M7 16h10q-5 9-10 0Z', '#333772'],
    ['#ff7455', 'M10.5 3a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M11 19h2v3h-2Z'],
    ['#fff3ba', 'M10 8h4l-4 4Z']
  ], null, 'cosmos satellite orbit space communications network data gps signal remote telemetry'],
  ['rover', 'Moon rover', [
    ['none', 'M4 17h16M9 12V5m7 6 2-6', '#2e3b6a'],
    ['#94b4dc', 'M3 10h18l-2 6H5Z', '#35466c'],
    ['#ff9324', 'M6 11h10v4H7Z'],
    ['#fff3a3', 'M7 11.5h8l-5 1.5H7Z'],
    ['#ffda56', 'M4 3h9v5H4Z', '#754228'],
    ['#30395c', 'M5 4h3v3H5Zm5 0h2v3h-2ZM1 18.5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M9 18.5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M17 18.5a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z'],
    ['#94e2ff', 'M2.5 18.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M10.5 18.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M18.5 18.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0Z'],
    ['#ff5455', 'M16 3a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z', '#892a4b']
  ], null, 'cosmos moon rover mars lunar space robot bot probe explorer robotics vehicle']
];

const travel = [
  ['globe', 'Globe', [
    ['#309dff', 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0Z', '#14469a'],
    ['#2456ca', 'M4 16q13 3 15-10 6 10-5 15-7 1-10-5Z'],
    ['#80e45b', 'M3 10q1-6 7-7l2 2-2 2-3 1v2l3 1 2 3-2 1-1 4-2-3v-3ZM15 3.5q4 1.5 6 6.5l-3 1 1 2-3 4-2-4-2-1 1-3 3-1-2-1Z'],
    ['#13b684', 'M8 17v-4l3 1-2 4Zm7-5 6-3v1l-3 1 1 2-3 4Z'],
    ['#d3ffee', 'M4 11q1-6 6-7L7 7 6 11Zm9-5 1-2 2 1Z'],
    ['#8af5ff', 'M11 19q6 0 9-6-2 8-9 6Z']
  ], null, 'travel globe earth world map geography global international language localization planet web'],
  ['suitcase', 'Suitcase', [
    ['#354267', 'M8 7V1h8v6h-2V3h-4v4ZM6 19h3v4H6Zm9 0h3v4h-3Z'],
    ['#ffaf21', 'M4 8q0-2 2-2h12q2 0 2 2v11q0 2-2 2H6q-2 0-2-2Z', '#813b22'],
    ['#e5661a', 'M5 17q9 2 14-8v10l-1 1H6Z'],
    ['#9e4620', 'M7 7h2v13H7Zm8 0h2v13h-2Z'],
    ['#4bd4d3', 'm10 12 6-2 1 4-6 2Z', '#205674'],
    ['#ff5261', 'M6 14a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0Z', '#8c2843'],
    ['#fff8bf', 'M5 9q0-2 2-2L5 13Zm4-2h6v1H9Zm3 5.5 3-1-1 1.5-2 .5ZM7 14q0-2 2-1l-1 1Z']
  ], null, 'travel suitcase luggage baggage trip holiday packing vacation journey work abroad'],
  ['paper-plane', 'Paper plane', [
    ['#ecfaff', 'M1.5 10 22 2l-5 19-6-5-4 5v-8Z', '#245494'],
    ['#629bfb', 'M7 13 21 3 9 15l-2 6Z'],
    ['#2356b0', 'M9 15l3 1-4 4Z'],
    ['#85e7fc', 'M10 14 21 4l-4.5 16Z'],
    ['#3198df', 'M12 14 20 7l-3.5 12Z'],
    ['#fff', 'M3 10 19 4 6 11Zm8 4 8-7-6 7Z'],
    ['#47c2fa', 'm1 16 4-2-2 3Zm1 4 3-2-2 4Z']
  ], null, 'travel paper plane airplane flight send delivery message mail post email share origami'],
  ['mountain', 'Mountain peak', [
    ['#ffc231', 'M2 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0Z', '#e36a19'],
    ['#9e95ed', 'M1 20 8 8l8 12Z', '#383f85'],
    ['#60b9ef', 'M5 20 14 3l9 17Z', '#224485'],
    ['#376bc1', 'M14 5v15h8Z'],
    ['#e7ffff', 'M10 12 14 4.5 18.5 13 15 11l-1 3-2-3ZM5.5 13 8 9l1.5 2-2 2Z'],
    ['#9ceeff', 'M8 19l3-6 1 1Zm6-14 3 6-2-1Z'],
    ['#32aa95', 'M1 21q4-3 10-1 7-4 12 1Z']
  ], null, 'travel mountain peak summit climbing hike hiking outdoors adventure challenge goal snow landscape'],
  ['train', 'Train', [
    ['#505d84', 'M7 16h3l-4 7H2Zm7 0h3l5 7h-4ZM6 20h12v1.5H6Z'],
    ['#ff5455', 'M4 7q0-5 8-5t8 5v10q0 2-2 2H6q-2 0-2-2Z', '#7e233b'],
    ['#c22248', 'M5 15q6 3 14-2v4l-1 1H6Z'],
    ['#77e5ff', 'M6 7h12v6H6Z', '#302c53'],
    ['#283566', 'M11 7h2v6h-2Z'],
    ['#fff9c2', 'M9 4h6v1.5H9Zm-3 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M15 16a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0Z'],
    ['#e6ffff', 'M7 8h3l-3 4Zm7 0h3l-3 4Z']
  ], null, 'travel train railway rail subway metro transport commute transit route journey logistics'],
  ['tent', 'Tent', [
    ['#45ce91', 'M18 2 14 9h2l-4 6h4v5h4v-5h3l-3-6h2Z', '#105746'],
    ['#008a63', 'M18 6v9h4l-3-6h1Z'],
    ['none', 'M5 3 16 21M11 3 1 21', '#824032'],
    ['#ff753b', 'M8 7h7l7.5 13H1.5Z', '#99362b'],
    ['#ffc643', 'M8 7 1.5 20H15Z', '#a14325'],
    ['#4e375c', 'M8 11 5 20h6Z'],
    ['#fff1a0', 'M8 8 3 19l4-6Zm2 0h4l4 8Z'],
    ['#e53f21', 'M15 18h5l1 1h-5Z']
  ], null, 'travel tent camp camping forest shelter outdoors backpack hiking holiday adventure']
];

const botanical = [
  ['cactus', 'Cactus', [
    ['#46cf7a', 'M9 17v-2q-7 0-7-6V7a2 2 0 0 1 4 0v2q0 2 3 2V5a3 3 0 0 1 6 0v4q3 0 3-2V6a2 2 0 0 1 4 0v1q0 6-7 6v4Z', '#11613f'],
    ['#099563', 'M9.7 14q-5 0-6-3l6 1Zm3-9v11h1.6v-4q6 0 7-5-2 3-7 3V5Z'],
    ['#c1ff87', 'M3 7h1v3H3Zm7 4V6q0-3 2-2l-1 8ZM19 6h1v2h-1Z'],
    ['#ff6f39', 'M6 16h12l-2 6H8Z', '#923526'],
    ['#d33826', 'M7 18h10l-1.5 3H13l1-2H8Z'],
    ['#ffc054', 'M5.5 15H18.5v3H5.5Z', '#a64920'],
    ['#ff6098', 'M13 5.6q-4-1-2-3l2 1q0-4 2-2l.5 2q4-1 2 1l-3 2Z', '#bb2a67']
  ], null, 'botanical cactus succulent plant desert green garden flowers drought resilient'],
  ['bonsai', 'Bonsai', [
    ['#ba662e', 'M8 18q8-4 2-6L5 9l2-1 4 2-1-4h3l.5 5L18 8l1 2-5 3q2 3-1 5Z', '#662c1c'],
    ['#68d54e', 'M6 7q-2-3 2-4 1-3 5-1 5-1 5 4 0 2-6 1-5 2-6 0ZM1 11q0-4 4-4 4 1 5 4-2 3-9 0Zm13-1q1-3 5-3 4-1 4 3-2 3-9 0Z', '#115a3f'],
    ['#159955', 'M7 6q5 1 10-2 0 3-5 2-3 2-5 0Zm-5 4q5 1 6-1l1 2q-6 2-7-1Zm14 0 6-2q1 4-6 2Z'],
    ['#daff8d', 'M7 5q1-2 6-2L9 5ZM3 9l3-1-1 1.5Z'],
    ['#4fabe0', 'M4 17h16l-3 5H7Z', '#213e71'],
    ['#26519d', 'M6 19h12l-1 2H8Z'],
    ['#b6f9ff', 'M5 18h10l-6 1H6Z']
  ], null, 'botanical bonsai tree plant garden nature zen growth pruning patience maintenance'],
  ['clover', 'Four-leaf clover', [
    ['#3bcb67', 'M10 11C1 9 1 3 6 4c2-5 7-2 6 5 2-8 8-8 8-3 5 2 1 7-6 6 8 2 8 7 3 7-2 5-7 2-6-5-2 7-8 8-8 3-5-2-1-7 7-6Z', '#086643'],
    ['#069758', 'M5 5l6 5q1-7-2-7 4 1 2 8ZM13 11l6-5q5 1-1 5ZM6 18l4-5q-3 0-7 2 1-3 8-3Zm6-5 5 5q-2 5-5 0Z'],
    ['#9cf65a', 'M5 6q0-3 3 0l2 3ZM15 8q2-5 4-3Zm0 6q6 0 5 3ZM3 14l5-1-4 3Z'],
    ['#31b967', 'M11 12q5 5 3 11h-2q2-5-1-11Z', '#086643'],
    ['#ffe974', 'M9.5 11.5a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z']
  ], null, 'botanical four leaf clover shamrock luck lucky fortune green nature leaves'],
  ['lotus', 'Lotus', [
    ['#39d3a2', 'M12 18q8-4 11 1-4 5-11 1-6 4-11-1 3-5 11-1Z', '#08745e'],
    ['#ff83bd', 'M12 18Q2 19 3 6q6 0 9 6 3-6 9-6 1 13-9 12Z', '#ab285c'],
    ['#ea3990', 'M4 9q5 5 8 4 6 0 8-4 0 8-8 9-7-1-8-9Z'],
    ['#ffaad7', 'M12 2Q3 12 12 19 21 12 12 2Z', '#af3077'],
    ['#ff4b9a', 'M12 5q5 8 0 12Z'],
    ['#ff79c2', 'M1 12q7 0 11 7 4-7 11-7-3 8-11 7-9 1-11-7Z', '#b32772'],
    ['#fff1dd', 'M9 11q0-4 3-6l-1 6ZM4 8l3 1v3Zm12 4 3-4-1 4Z'],
    ['#ffce40', 'M10 16a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z']
  ], null, 'botanical lotus flower water lily petals meditation yoga zen peace wellness pink'],
  ['acorn', 'Acorn', [
    ['#efa037', 'M5 9h14q1 9-6 12l-1 2-1-2q-7-3-6-12Z', '#84381b'],
    ['#be571c', 'M6 14q6 6 11-4h1q1 8-6 11Z'],
    ['#ffe28d', 'M7 11h3l-1 6q-2-1-2-6Z'],
    ['#a85525', 'M4 11q-2-5 7-7l-1-2 3-1 1 3q7 1 6 7Z', '#652624'],
    ['#6f2920', 'M5 9h14v1.5H5Zm3-3 2 1-2 1.5L6 7Zm4-1 2 1-2 1.5L10 6Zm4 1 2 1-2 1.5L14 7Z'],
    ['#48c16a', 'M14 5q2-5 8-3-2 6-8 3Z', '#14633c'],
    ['#ffe48c', 'M6 8q0-2 4-2L7 8Z']
  ], null, 'botanical acorn oak nut seed forest growth autumn fall harvest nature brown'],
  ['maple', 'Maple leaf', [
    ['#ff5d25', 'M12 1 15 7l2-2-1 6 4-4 .5 3 2.5.5-2 3 1 1-6 3 .5 2L12 19l-4.5.5.5-2-6-3 1-1-2-3 2.5-.5L4 7l4 4-1-6 2 2Z', '#a42622'],
    ['#de1830', 'M12 4v14l4 .5-1-1.5 6-3-5 1 4-5-6 4Z'],
    ['#ffaf2a', 'M4 11l5 3-1-5 3 7-5-2Zm6-4 2-4v10Z'],
    ['#ffdd68', 'M11.5 6h1v12h-1ZM6 12l6 4 6-4-6 6Z'],
    ['#ad3021', 'M11 18h2v5h-2Z']
  ], null, 'botanical maple leaf leaves autumn fall forest nature tree canada red orange']
];

const craft = [
  ['crane', 'Origami crane', [
    ['#ff95b8', 'M9 14 6 3l8 7 8-3-6 9Z', '#952755'],
    ['#dd3478', 'M8 6l7 7-4 1Zm8 7 4-4-5 2Z'],
    ['#fa587b', 'M1 10 5 6l5 7 12-9-8 13-5 3-4-10Z', '#932049'],
    ['#ffbf7a', 'M6 9l4 5-1 5Z'],
    ['#ffe0b9', 'M10 14l10-8-7 9ZM3 9l2-2v2ZM7 5l4 4-3 1Z'],
    ['#c41967', 'M10 14l3 2 5-5-4 5-5 3Z']
  ], null, 'craft origami crane paper fold art bird handmade peace luck'],
  ['scissors', 'Scissors', [
    ['#b5d9fe', 'M5 2q4 0 6 5l5 7-2 1L6 7Zm14 0q-4 0-6 5l-5 7 2 1 8-8Z', '#304c8c'],
    ['#5890d8', 'M6 4l5 7-1.5.5L7 7Zm12 0-6 9-2 1Z'],
    ['#fc566e', 'M2 18a4.5 4.5 0 1 0 9 0 4.5 4.5 0 1 0-9 0ZM5 18a1.5 1.5 0 1 1 3 0 1.5 1.5 0 1 1-3 0ZM13 18a4.5 4.5 0 1 0 9 0 4.5 4.5 0 1 0-9 0ZM16 18a1.5 1.5 0 1 1 3 0 1.5 1.5 0 1 1-3 0Z', '#97284d'],
    ['#c52a5c', 'M3 19q4 4 7-1-1 6-7 1Zm11 0q4 4 7-1-1 6-7 1Z'],
    ['#ffd74e', 'M10 11a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z', '#794138'],
    ['#fff8d4', 'M3 17q1-3 5-2Zm11 0q1-3 5-2ZM8 5l3 4-1 .5Z']
  ], null, 'craft scissors cut trim edit crop paste snip tools sewing tailoring'],
  ['yarn', 'Yarn', [
    ['none', 'M12 21q6-3 8 0 2 2 3-2', '#b52878'],
    ['#ffca54', 'M9 13 16 1l2 1-8 12Zm2 0L21 3l2 2-11 10Z', '#955723'],
    ['#f368bd', 'M2 14a8.5 8.5 0 1 0 17 0 8.5 8.5 0 1 0-17 0Z', '#92286e'],
    ['#d62783', 'M4 17q9 2 13-7 4 9-6 12-5 0-7-5Z'],
    ['none', 'M3 15q6 0 9-9M4 18q7-1 11-11m-7 6q4 1 9 7m-11-4q5 1 7 6M4 10l4 2m-1-4 3 2m3 2 6 2m-3-5 2 1', '#9d206f'],
    ['#ffd3e5', 'M3 14q4-1 7-7-6 3-7 7Zm4 1q4-2 6-7-3 4-6 7Zm3 1 5 4-4-2Z'],
    ['#ffe6a0', 'M15 3l1-1 1 .5-2 2Zm4 3 2-2 1 1Z']
  ], null, 'craft yarn wool knitting crochet ball thread textile sewing handmade pink'],
  ['lantern', 'Paper lantern', [
    ['#ffb730', 'M11 1h2v4h-2Zm0 17h2l1 5h-4Z'],
    ['#ff4447', 'M4 11q0-8 8-8t8 8-8 8-8-8Z', '#98223d'],
    ['#bd1b40', 'M5 13q7 6 14-5 2 7-5 10H9Z'],
    ['#ff9429', 'M8 11q0-7 4-7t4 7-4 7-4-7Z'],
    ['#ffe06b', 'M10.5 11q0-6 1.5-6t1.5 6-1.5 6-1.5-6Z'],
    ['none', 'M5 7q7 2 14 0M4 11h16M5 15q7-2 14 0', '#b73130'],
    ['#52324f', 'M8 2h8v3H8Zm0 15h8v3H8Z'],
    ['#fff4ae', 'M6 10q1-5 3-4L7 10ZM9 3h6v1H9Z']
  ], null, 'craft paper lantern festival light lamp celebration red new year glow'],
  ['hourglass', 'Hourglass', [
    ['#a4e8ff', 'M5 4h14q0 5-5 8 5 3 5 8H5q0-5 5-8-5-3-5-8Z', '#31529b'],
    ['#6e9ee4', 'M8 5q2 6 5 7l-5 5q0-3 3-5L6 5Zm8 0h2l-2 4Z'],
    ['#ffab27', 'M8 8h8l-4 5Zm3.5 4h1v4L18 20H6l5.5-4Z'],
    ['#ffeb82', 'M8 8h8l-3 1H9Zm1 11 3-3 3 3Z'],
    ['#a36235', 'M4 2h16v3H4Zm0 17h16v3H4Z', '#67322f'],
    ['#fff', 'M6 6h2l2 4Zm1 12q0-3 3-4Zm9-4 2 4h-1.5Z'],
    ['#ffc278', 'M5 3h12l-5 1H5Zm0 17h12l-5 1H5Z']
  ], null, 'craft hourglass sand time timer clock wait waiting schedule deadline history slow'],
  ['lock', 'Padlock', [
    ['#b8e2ff', 'M5 12V9a7 7 0 0 1 14 0v3h-3V9a4 4 0 0 0-8 0v3Z', '#304073'],
    ['#6396c4', 'M17 10q0-4-3-6 4 1 4 6Z'],
    ['#22ceae', 'M4 12q0-2 2-2h12q2 0 2 2v8q0 2-2 2H6q-2 0-2-2Z', '#10525f'],
    ['#01898e', 'M5 18q10 2 14-6v8l-1 1H6Z'],
    ['#ffe078', 'M10 17a3 3 0 1 1 4 0v3h-4Z', '#825020'],
    ['#273561', 'M11.2 16a1.4 1.4 0 1 1 1.6 0v3h-1.6Z'],
    ['#d7fff8', 'M6 9q0-5 6-6L8 6ZM5 14q0-3 3-3h7l-8 1.5L6 16Z']
  ], null, 'craft padlock lock security privacy private access protected auth permissions safe']
];

const elements = [
  ['wave', 'Wave', [
    ['#22c7f3', 'M1 18C8 17 4 3 15 4q7 0 8 8c-7-6-11 3-1 5-2 7-10 2-12 3Q3 23 1 18Z', '#1555ad'],
    ['#146ad7', 'M3 19q9-1 10-11-2 11 8 10-2 4-10 1-5 3-8 0Z'],
    ['#7ff3f5', 'M4 18q4-3 6-10 0 6-6 10Zm11-8q-1 6 6 7-7 0-6-7Z'],
    ['#e5ffff', 'M5 11C6 5 9 3 13 4q5-3 7 2 4 1 2 6-1-3-3-2-3-3-5 1l-1-3-3 3V8Z', '#2886ce'],
    ['#fff', 'M2 18q4 2 8-1 5 3 11 1-3 3-11 1-6 2-8-1ZM11 6q3-3 6-1l-4 1Z'],
    ['#36cdf8', 'M2 9q0-5 3-5 3 2-3 5Zm3 4q-5 2-4-1 2-2 4 1Z']
  ], null, 'elements wave ocean water surf sea tide flow marine beach blue'],
  ['volcano', 'Volcano', [
    ['#787399', 'M1 21q5-6 8-13h6q2 6 8 13Z', '#3f315b'],
    ['#43315b', 'M4 20l6-8-2 8Zm8 0 2-9 3 4 4 5Z'],
    ['#ff4928', 'M6 14 9 8h6l4 8-4-2-2 4-1-6-4 5 1-4Z', '#a32927'],
    ['#ff9d10', 'M9 9q0-4-6-5 6-2 8 2-1-4 1-5 2 2 1 5 3-5 8-3-5 2-6 6Z', '#e4401c'],
    ['#fff075', 'M9 9q3-2 6 0l-1.5 3-1.5-2-2 2Z'],
    ['#ff6936', 'M4 7l2 2-2 2-2-2Zm16 0 2 2-2 2-2-2Z'],
    ['#bcb4df', 'M3 20l4-5-1.5 5Zm13-4 3 3-2-1Z']
  ], null, 'elements volcano eruption lava mountain fire hot earth explosive alert incident'],
  ['tornado', 'Tornado', [
    ['#99b3e4', 'M2 5q0-3 10-3t10 3q0 2-3 3 4 3-1 5 2 2-3 4-4 2-3 5-5-1-3-5-5-1-3-5-5-1-2-5Z', '#3c4782'],
    ['#5c78c7', 'M3 6q12 2 18-1-2 5-15 3Zm2 5 14-3q5 3-12 5Zm2 4 10-2q3 1-6 4l-1 3q-1-2 0-4Z'],
    ['#d9f4ff', 'M4 5q10-4 16 0L7 6Zm2 4 8 .5-9 1.5Zm2 5 5-1-6 2Zm2 4 3-1-3 3Z'],
    ['#6b76c5', 'M6 5q6-2 12 0l-8 1Zm12 11 5-2q-1 3-5 2ZM1 14l3 3q-3 0-3-3Z'],
    ['#ffcb4c', 'M17 17l3 .5-2 1.5 2 1-5 3 2-3-2-.5Z']
  ], null, 'elements tornado whirlwind cyclone twister wind storm cloud weather chaos air'],
  ['crystal', 'Ice crystals', [
    ['#66dafa', 'M6 19 1.5 10l1-4 5 2 4 9 4-6 5-4 2 5-4 8-6 2Z', '#3057a4'],
    ['#1a87cb', 'M3 8l7 10-3 1Zm11 12 7-11-3 10Z'],
    ['#d0fcff', 'M2 8l1-1 4 2-2 2Zm16 3 2-3 1 4-3 2Z'],
    ['#a0adff', 'M8 16V6l4-5 4 5v10l-4 6Z', '#4748a3'],
    ['#795ce4', 'M12 8l3.3-2v10L12 21Z'],
    ['#63e8ff', 'M9 7l3 1v12l-3-4Z'],
    ['#efffff', 'M9 6l3-4 1 4-1 1Zm0 2 2 1-2 6Z']
  ], null, 'elements ice crystals quartz mineral shard cold frost winter frozen geology blue'],
  ['meteor', 'Meteor', [
    ['#ff5622', 'M3 12q2-5 9-9l-1 4 11-6-5 10 5-2q-3 8-10 12Z', '#b2261b'],
    ['#ffb321', 'M5 13l5-7v4l9-6-5 10 5-2-7 7Z'],
    ['#fff59e', 'M7 13l9-6-4 9Z'],
    ['#99504c', 'M2 16 4 11l5-2 5 3 1 6-4 4H6Z', '#532039'],
    ['#652443', 'M3 16q6 4 10-3l1 5-3.5 3h-4Z'],
    ['#fa9158', 'M4 15l1-3 4-2 2 1-4 1Z'],
    ['#481e35', 'M6 16a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0M10.5 13a1 1 0 1 0 2 0 1 1 0 1 0-2 0Z']
  ], null, 'elements meteor meteorite asteroid rock fireball impact space speed crash'],
  ['aurora', 'Aurora', [
    ['#40378e', 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0Z', '#251958'],
    ['#9358f1', 'M3 15V9l4-3 3 3 4-6 4 2 3 5v4L9 17Z'],
    ['#26e9bb', 'M3 14V9l2-2 1 4 2-2 1 3 4-9 1 4 2-3 1 5 1-3 3 5v4l-4-4-4-1-4 5-3-2Z'],
    ['#acffb5', 'M4 10l2 2 3 1 4-7v3l-4 6-3-2-2 1Zm11-4 5 5-4-1Z'],
    ['#172354', 'M3 16l4-2 3 2 6-5 5 5q-9 11-18 0Z'],
    ['#d4ecff', 'M5 15l2-1 3 2-3-1Zm7 0 4-4 4 4-3-1-1 2-1-2Z'],
    ['#fff', 'M8 4l1 2 2 1-2 1-1 2-1-2-2-1 2-1Z']
  ], null, 'elements aurora northern lights borealis sky polar night nature green landscape']
];

const signals = [
  ['radar', 'Radar', [
    ['#1bb99c', 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0Z', '#0b5058'],
    ['#12475a', 'M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0Z'],
    ['none', 'M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0ZM4 12h16M12 4v16', '#158d7a'],
    ['#47e481', 'M12 12V4a8 8 0 0 1 6.92 4Z'],
    ['#adff53', 'M11.5 11.1 18.3 7.2a8 8 0 0 1 1 1.8l-6.8 3.9Z'],
    ['#e6ffb0', 'M6 9a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M13 16a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M3 11q0-7 9-8-7 2-9 8Z']
  ], null, 'signals radar scan detect monitor monitoring ops observability tracking search watch status'],
  ['bell', 'Bell', [
    ['#ff7652', 'M10 4a2 2 0 1 1 4 0v2h-4ZM9 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z', '#a03121'],
    ['#ffca23', 'M3 18q3-3 3-7c0-9 12-9 12 0q0 4 3 7Z', '#ae5012'],
    ['#ee8811', 'M6 16q9-2 9-10 3 2 2 6l2 5Z'],
    ['#ffac14', 'M3 16h18v3H3Z', '#ae5012'],
    ['#fff795', 'M7 13q0-7 6-7l-3 3-1 4ZM4 17h14l-5 1H4Z'],
    ['#ff6930', 'M1 10q0-6 5-7l-2 3-1 4Zm22 0q0-6-5-7l2 3 1 4Z']
  ], null, 'signals bell alarm alerts notification reminder attention inbox ring warning schedule ops'],
  ['target', 'Bullseye', [
    ['#ff4859', 'M1.5 13a9.5 9.5 0 1 0 19 0 9.5 9.5 0 1 0-19 0Z', '#942141'],
    ['#cc1746', 'M3 16q10 9 16-7 3 10-8 13-6-1-8-6Z'],
    ['#fff5de', 'M4 13a7 7 0 1 0 14 0 7 7 0 1 0-14 0Z'],
    ['#ed2d4b', 'M6.3 13a4.7 4.7 0 1 0 9.4 0 4.7 4.7 0 1 0-9.4 0Z'],
    ['#fff9c1', 'M9 13a2 2 0 1 0 4 0 2 2 0 1 0-4 0ZM3 11q0-4 6-6Z'],
    ['#34daea', 'M11 13l6-7V3l3-2v3h3l-2 3h-3Z', '#284278'],
    ['#d8ffff', 'M18 5V3.5L19 3v1.5Z']
  ], null, 'signals target bullseye goal goals focus aim objectives strategy milestone accuracy kpi'],
  ['flag', 'Flag', [
    ['#90bbed', 'M4 3h2v19H4Z', '#37477b'],
    ['#ff4b5c', 'M6 4c7-5 9 4 16 0l-3 5 3 4c-7 5-9-4-16 1Z', '#a2204c'],
    ['#cd1951', 'M7 10q5-3 9 1l3-2 2 4q-3 2-7 0l-2-1-5 1Z'],
    ['#ff8c72', 'M8 4q3-2 6 1l-1 6-5-1Z'],
    ['#fff6c5', 'M8 5q4-2 6 1l-4-.5-2 2ZM15 6l5-.5-1 1.5Z'],
    ['#ffcf45', 'M3 3a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z', '#ac501a'],
    ['#38508a', 'M1 22q4-5 10 0Z']
  ], null, 'signals flag marker priority important milestone checkpoint feature rollout release red'],
  ['beacon', 'Radio tower', [
    ['none', 'M5 2q-7 7 0 14m14-14q7 7 0 14M8 5q-4 4 0 8m8-8q4 4 0 8', '#8551eb'],
    ['#b787ff', 'M2 6q0-2 3-4L4 5l-1 5Zm20 0q0-2-3-4l1 3 1 5Z'],
    ['#5fb8fe', 'M11 10h2l5 12h-3l-3-8-3 8H6Z', '#284782'],
    ['none', 'M8 19h8m-6-3 5 3', '#284782'],
    ['#ff5a80', 'M8.5 9a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0Z', '#851d61'],
    ['#d52569', 'M9.5 10q3 .5 5-2 0 5-5 2Z'],
    ['#ffe1cd', 'M10 9q0-2 3-2l-1 2Z']
  ], null, 'signals beacon radio tower antenna broadcast network wifi online infrastructure connectivity ops'],
  ['compass', 'Compass', [
    ['#ffbe41', 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0Z', '#88512c'],
    ['#fff5ab', 'M3 12Q3 4 12 3L7 7ZM13 21q6-1 8-8l-1 5Z'],
    ['#c8f1ff', 'M4.5 12a7.5 7.5 0 1 0 15 0 7.5 7.5 0 1 0-15 0Z', '#255078'],
    ['#64c4e7', 'M5 12q8 7 14-2-1 9-8 9Z'],
    ['#2c598d', 'M11 5h2l-1 3ZM5 11v2l3-1Zm14 0v2l-3-1Zm-8 8h2l-1-3Z'],
    ['#347be6', 'M16.8 7.2 14 14 7.2 16.8 10 10Z', '#293c74'],
    ['#ff3c46', 'M16.8 7.2 14 14 10 10Z', '#a21a36'],
    ['#fff7d8', 'M11 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0M6 10q0-3 4-4Z']
  ], null, 'signals compass direction navigation north south guide map routing travel planning explore']
];

export const EXTRA_DECORATION_ROWS = [
  ['Music', music],
  ['Graphics', graphics],
  ['Workshop', workshop],
  ['Science', science],
  ['Writing', writing],
  ['Finance', finance],
  ['Arcade', arcade],
  ['Cafe', cafe],
  ['Critters', critters],
  ['Cosmos', cosmos],
  ['Travel', travel],
  ['Botanical', botanical],
  ['Craft', craft],
  ['Elements', elements],
  ['Signals', signals]
];
