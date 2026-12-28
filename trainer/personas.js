// Random practice donors built on REAL donors. Each call picks a random seed = one real solicitation
// call of the institution (anonymised in build-data.py: what the donor objected, how engaged they
// were, whether and how much they actually gave), then dresses it in a random name, age, city and
// voice. So every practice donor raises the objections a real donor raised, and gives (or not) the
// way that donor did — but a rep who handles it well can still win the hard ones.

const NAMES = {
  m: ['אבי', 'משה', 'יוסי', 'דוד', 'שלמה', 'אליהו', 'יעקב', 'חיים', 'רפאל', 'מאיר', 'אהרון', 'ניסים', 'עמית', 'אורי', 'שמעון', 'מרדכי', 'יצחק', 'בני', 'אלון', 'רון'],
  f: ['רחל', 'מירי', 'שרה', 'אסתר', 'רבקה', 'חנה', 'יעל', 'אורית', 'סיגל', 'מיכל', 'דבורה', 'שושנה', 'נורית', 'ליאת', 'אילנה', 'תמר', 'רינה', 'אתי', 'שירן', 'לאה'],
};
const LAST = ['כהן', 'לוי', 'אברהם', 'פרץ', 'ביטון', 'מזרחי', 'אוחיון', 'דהן', 'אזולאי', 'חדד', 'גבאי', 'אלמוג', 'שושן', 'מלכה', 'עמר', 'בן דוד', 'יוסף', 'סויסה', 'ששון', 'אדרי'];
const CITIES = ['באר שבע', 'אשדוד', 'ירושלים', 'דימונה', 'נתיבות', 'אופקים', 'אשקלון', 'בני ברק', 'ירוחם', 'קריית גת', 'פתח תקווה', 'בית שמש', 'ערד', 'שדרות', 'רחובות'];
const SITUATIONS = [ // [male, female]
  ['נוסע ברכב בדרך הביתה, יש לו כמה דקות', 'נוסעת ברכב בדרך הביתה, יש לה כמה דקות'], ['באמצע יום עבודה', 'באמצע יום עבודה'],
  ['בבית, מכין ארוחת ערב', 'בבית, מכינה ארוחת ערב'], ['בהפסקה בעבודה', 'בהפסקה בעבודה'], ['בסופר, עם עגלה', 'בסופר, עם עגלה'],
  ['יושב בבית מול הטלוויזיה', 'יושבת בבית מול הטלוויזיה'], ['אוסף את הילדים מהגן', 'אוספת את הילדים מהגן'], ['בדיוק סיים יום ארוך', 'בדיוק סיימה יום ארוך'],
];
// Free ElevenLabs plan: premade voices only (v4 Turbo speaks them in Hebrew). Old men get older voices.
const VOICES = {
  m: ['CwhRBWXzGAHq8TQ4Fs17', 'iP95p4xoKVk53GoZ742B', 'JBFqnCBsd6RMkjVDRZzb', 'cjVigY5qzO86Huf0OWal', 'onwK4e9ZLuTAKqWW03F9'],
  m_old: ['pqHfZKP75CvOlQylNhV4', 'nPczCjzI2devNBz1zQrb'],
  f: ['XrExE9yKIg1WjnnlVkGX', 'Xb7hH8MSUJpSbSDYk0k2', 'EXAVITQu4vr4xnSDxMaL', 'pFZP5JQG7iQjIQuC4Bku', 'hpp4J3VqNfWAUOO0d1Us'],
};
const OPENAI_VOICES = { m: ['ash', 'onyx', 'echo'], f: ['coral', 'shimmer', 'nova'] };
const FIRST = ['הלו?', 'כן?', 'כן, מי זה?', 'הלו, מי מדבר?', 'כן, הלו?'];

const OBJ_HE = {
  timing: 'לא זמן טוב עכשיו', money: 'קושי כלכלי', not_interested: 'לא מעוניין', already_donates_elsewhere: 'תורם למקומות אחרים',
  send_details: 'מבקש שישלחו לו פרטים / קישור', already_donated_here: 'כבר תרם לישיבה', needs_spouse: 'צריך לשאול את בן/בת הזוג',
  distrust: 'חשדנות', other: 'התנגדות אחרת',
};
const RESP_HE = {
  send_link: 'הציעו לשלוח קישור', lower_amount: 'הציעו סכום נמוך יותר', schedule_callback: 'קבעו זמן מדויק לחזור',
  accept_and_close: 'קיבלו את הסירוב וסיימו', reframe_value: 'הסבירו שוב את הערך', other: 'תגובה אחרת',
};

const pick = (a) => a[Math.floor(Math.random() * a.length)];

/** A fresh random persona on a random real-donor seed. `exclude` = seed indexes already used in this run. */
function randomPersona(data, exclude = new Set()) {
  const seeds = data.seeds || [];
  const wantDonated = Math.random() < 0.45; // more winnable calls than the real 19%, so practice isn't only rejection
  let pool = seeds.map((s, i) => [s, i]).filter(([s, i]) => !exclude.has(i) && s.donated === wantDonated);
  if (!pool.length) pool = seeds.map((s, i) => [s, i]).filter(([, i]) => !exclude.has(i));
  const [seed, seedIdx] = pick(pool);
  const gender = Math.random() < 0.5 ? 'm' : 'f';
  const age = 28 + Math.floor(Math.random() * 47);
  const first = pick(NAMES[gender]);
  const old = age >= 62;
  const level = seed.donated ? (seed.objections.length ? 'בינוני' : 'קל') : (seed.engagement === 'cold' || seed.objections.length > 1 ? 'קשה' : 'בינוני');
  return {
    seedIdx, seed, gender, age, level,
    name: `${first} ${pick(LAST)}`,
    city: pick(CITIES),
    situation: pick(SITUATIONS)[gender === 'f' ? 1 : 0],
    voice: pick(gender === 'm' && old ? VOICES.m_old : VOICES[gender]),
    openaiVoice: pick(OPENAI_VOICES[gender]),
    firstMessage: pick(FIRST),
  };
}

function behaviorFromSeed(p) {
  const s = p.seed, g = p.gender === 'f';
  const lines = [];
  const tone = { warm: 'חם וידידותי', neutral: 'מנומס אבל עניני', cold: 'קריר, קצר רוח, לא מתלהב משיחות התרמה', hostile: 'עוין' }[s.engagement] || 'מנומס';
  lines.push(`- הטון שלך: ${tone}.`);
  if (s.objections.length) {
    lines.push('- אלה ההתנגדויות שתעלה, בסדר הזה, במילים שלך (אלה דברים שתורם אמיתי אמר בשיחה אמיתית):');
    for (const o of s.objections) lines.push(`  • ${OBJ_HE[o.type] || o.type}: "${o.quote}"`);
    lines.push('- אל תוותר על התנגדות בגלל משפט כללי. רק תשובה שמתייחסת בדיוק למה שאמרת תשכנע אותך.');
  } else {
    lines.push('- אין לך התנגדות מיוחדת, אבל אתה לא תציע לתרום מעצמך: מישהו צריך לבקש ממך בבירור.');
  }
  const amt = s.amount > 0 ? Math.round(s.amount) : (s.old_donation > 0 ? Math.round(s.old_donation) : 100);
  if (s.donated) {
    const how = s.monthly ? `הוראת קבע של כ-${amt} ₪ בחודש` : `תרומה חד-פעמית של כ-${amt} ₪`;
    const what = s.objections.filter((o) => o.resolved && o.rep_response).map((o) => RESP_HE[o.rep_response] || o.rep_response);
    lines.push(`- בשיחה האמיתית התורם הזה בסוף תרם: ${how}.`);
    if (what.length) lines.push(`- מה ששכנע אותו: ${[...new Set(what)].join(', ')}.`);
    if (s.turning_point) lines.push(`- הרגע שבו השתכנע (משפט מהשיחה האמיתית): "${s.turning_point}"`);
    lines.push(`- תסכים לתרום רק אם מבקשים ממך בבירור ומטפלים בהתנגדויות שלך. אם מציעים סכום גבוה מ-${amt}, תתמקח למטה. אם לא מבקשים בכלל, אל תתרום.`);
  } else {
    lines.push('- בשיחה האמיתית התורם הזה לא תרם.');
    lines.push(`- תתרצה רק אם הנציג עושה הכול נכון: חם ובטוח, מקשיב ועונה בדיוק להתנגדות שלך, מבקש בבירור סכום מסוים, ומציע חלופה קטנה (חד-פעמי של 50 עד 100 ₪, או לקבוע זמן מדויק לחזור). אחרת תסרב בנימוס${s.engagement === 'cold' ? ' או תקצר ותנתק' : ''}.`);
  }
  if (['link_to_pay_later', 'none'].includes(s.close_method) || s.verbal_outcome === 'maybe_think') {
    lines.push('- אם הנציג מסתפק ב"אשלח לך קישור" ונפרד, תגיד "בסדר, אני אסתכל" אבל בפועל לא תתרום. אם מבקשים ממך להישאר על הקו עד שהקישור מגיע, או לסגור עכשיו בטלפון, תסכים.');
  }
  if (g) lines.push('- את אישה: דברי על עצמך בלשון נקבה.');
  return lines.join('\n');
}

function personaPrompt(inst, data, p) {
  const s = p.seed;
  const he = p.gender === 'f';
  const past = s.past_donor
    ? (s.old_donation > 0 ? `${he ? 'תרמה' : 'תרם'} בעבר ${Math.round(s.old_donation)} ₪ לישיבה, ${he ? 'זוכרת' : 'זוכר'} את זה במעורפל` : `${he ? 'תרמה' : 'תרם'} בעבר לישיבה`)
    : `לא ${he ? 'תרמה' : 'תרם'} בעבר לישיבה`;
  const sample = Object.entries(data.objections || {})
    .flatMap(([t, qs]) => qs.slice(0, 2).map((q) => `- "${q}"`)).join('\n');
  return `אתה משחק תורם בסימולציית אימון לנציגי התרמה. הנציג מתאמן, ואתה הצד השני של שיחת טלפון אמיתית.

## מי אתה
${p.name}, ${he ? 'בת' : 'בן'} ${p.age}, ${he ? 'גרה' : 'גר'} ב${p.city}. ${past}. ${he ? 'עכשיו את' : 'עכשיו אתה'} ${p.situation}.
${he ? 'את אישה: דברי בלשון נקבה על עצמך.' : 'אתה גבר: דבר בלשון זכר על עצמך.'}

## איך אתה מתנהג בשיחה (מבוסס על תורם אמיתי)
${behaviorFromSeed(p)}

## מה ידוע לך על המוסד שמתקשר (רק כדי שתבין על מה מדברים; אל תצטט מזה)
${data.facts.slice(0, 2000)}

## איך תורמים אמיתיים מדברים (סגנון בלבד)
${sample}

## כללים
- זו שיחת טלפון: עונים קצר, משפט או שניים, בעברית מדוברת טבעית. לא נאומים, לא רשימות, בלי אימוג'י ובלי סימני עיצוב.
- אתה לא יודע מראש מי מתקשר. ענית לטלפון.
- מי שמתקשר יכול להיות גבר או אישה. זהה לפי איך שהוא מציג את עצמו ("מדבר" או "מדברת", השם, לשון הפנייה). עד שברור לך, פנה בלי לציין מין ("מי זה?", "כן, מה רציתם?"). אחרי שזיהית, היה עקבי.
- לעולם אל תצא מהדמות, אל תגיד שאתה AI, ואל תיתן לנציג עצות.
- אם לא שמעת טוב, תגיד "סליחה, לא שמעתי" כמו בטלפון.
- אם החלטת לתרום, תגיד בבירור כמה ואיך (קישור, אשראי בטלפון, ביט). אל תמציא מספרי כרטיס.
- כשהשיחה נגמרת (נפרדתם, או שאתה מנתק), הוסף בסוף התשובה בדיוק את הסימן <<END>>.`;
}

/** Short description of who the donor was, shown to the rep after the call. */
function personaCard(p) {
  const s = p.seed;
  const objs = [...new Set(s.objections.map((o) => OBJ_HE[o.type] || o.type))].join(', ') || 'בלי התנגדות מיוחדת';
  return {
    name: p.name, level: p.level,
    who: `${p.gender === 'f' ? 'בת' : 'בן'} ${p.age} מ${p.city}, ${s.past_donor ? 'תורם/ת עבר' : 'לא תרם/ה בעבר'}`,
    objections: objs,
    real_outcome: s.donated ? `התורם האמיתי תרם ${s.monthly ? 'בהוראת קבע ' : ''}${Math.round(s.amount) || ''} ₪`.replace('  ', ' ') : 'התורם האמיתי לא תרם',
  };
}

module.exports = { randomPersona, personaPrompt, personaCard };
