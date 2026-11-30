// donation-analyzer.js
// ניתוח שיחות תרומה עם GPT-4

const { readSecret: __readSecret } = require('./server-secrets'); // secrets live in env / root-only key files, never in code
const https = require('https');
const fs = require('fs');
const { transcribeAudioWithWhisper } = require('./speech-analyzer');
const { saveDonationResults, setCallStatus } = require('./donation-airtable');
const { logDial, saveTranscript } = require('./dial-logger');

const OPENAI_API_KEY = __readSecret('OPENAI_API_KEY', '.openai-key');
const GPT_MODEL = 'gpt-4o';

// קריאה ל-answer-checker (CDR+VAD) — המקור הסמכותי היחיד ל-call_status (Answered/No Answer).
// מחליף את ההסתמכות על שדה ה-AI call_answered שאינו אמין מספיק.
const ANSWER_CHECKER_URL = process.env.ANSWER_CHECKER_URL || 'http://127.0.0.1:3020/check-single';

// אם הלקוח נענה ויש לו פולואפ — מוחקים את 'Next Follow Up'
function clearFollowUp(recordId, airtableConfig) {
    return patchRecord(recordId, { 'Next Follow Up': null }, airtableConfig);
}

function patchRecord(recordId, fields, airtableConfig) {
    return new Promise((resolve) => {
        const https = require('https');
        const body = JSON.stringify({ fields });
        const opts = {
            hostname: 'api.airtable.com', port: 443,
            path: `/v0/${airtableConfig.baseId}/${airtableConfig.tableId}/${recordId}`,
            method: 'PATCH',
            headers: { 'Authorization': `Bearer ${airtableConfig.apiKey}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        };
        const req = https.request(opts, (res) => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode })); });
        req.on('error', e => resolve({ ok: false, error: e.message }));
        req.write(body); req.end();
    });
}

function runAnswerCheck(recordId, airtableConfig) {
    return new Promise((resolve) => {
        const http = require('http');
        const body = JSON.stringify({ recordId, airtableConfig, force: true });
        const req = http.request(ANSWER_CHECKER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            timeout: 180000
        }, (res) => {
            let data = '';
            res.on('data', d => data += d);
            res.on('end', () => {
                try {
                    const j = JSON.parse(data);
                    resolve({ ok: true, newStatus: j.newStatus, method: j.method, detail: j.detail, skipped: j.skipped, reason: j.reason, previousStatus: j.previousStatus });
                } catch (e) {
                    resolve({ ok: false, error: `parse: ${data.slice(0, 150)}` });
                }
            });
        });
        req.on('error', e => resolve({ ok: false, error: e.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
        req.write(body);
        req.end();
    });
}

async function analyzeDonationCall({ transcript, duration, fundraiserPhone, donorPhone }) {
    return new Promise((resolve) => {
        console.log(`\n🧠 === ANALYZING DONATION CALL ===`);
        console.log(`📝 Transcript length: ${transcript.length} chars`);

        const systemPrompt = `אתה מומחה ניתוח שיחות גיוס תרומות. נתח את השיחה הבאה והחזר JSON בלבד, ללא טקסט נוסף.`;

        const userPrompt = `נתח שיחת תרומה זו:

=== תמלול ===
${transcript}

=== פרטי שיחה ===
משך: ${duration || 'לא ידוע'} שניות
מתרים: ${fundraiserPhone || 'לא ידוע'}
תורם: ${donorPhone || 'לא ידוע'}

החזר JSON בפורמט הזה בלבד:
{
  "call_answered": <true אם הלקוח ענה ויש שיחה אמיתית, false אם לא ענה / תא קולי / שקט בלבד>,
  "donation_amount": <מספר בשקלים, 0 אם לא הוזכר>,
  "donation_type": <"חד פעמי" | "חודשי" | "שנתי" | "לא ידוע">,
  "decision": <"כן" | "לא" | "אולי">,
  "summary": <"סיכום קצר של השיחה בעברית, 2-3 משפטים">,
  "lead_quality": <מספר 1-5, איכות הליד - 5 הכי טוב>,
  "fundraiser_quality": <מספר 1-5, ביצועי המתרים - 5 הכי טוב>,
  "sentiment": <"positive" | "neutral_positive" | "neutral" | "neutral_negative" | "negative">,
  "improvement_suggestions": <"הצעות מפורטות לשיפור ביצועי הטלפן בעברית, כמה משפטים">,
  "sent_link": <true | false>
}

הנחיות:
- call_answered: false אם השיחה היא תא קולי, שקט, או שהסוכן דיבר לבד ללא מענה אנושי
- donation_amount: רק מספר (לא "500 ש"ח"), 0 אם לא הוזכר סכום
- decision: "כן" = הסכים לתרום, "לא" = סירב, "אולי" = לא החליט
- lead_quality: 5=מאוד מעוניין, 1=לא רלוונטי כלל
- fundraiser_quality: 5=מצוין, 1=גרוע
- sentiment: הלך הרוח הכללי של השיחה — positive=חיובי מאוד, neutral_positive=נוטה לחיובי, neutral=ניטרלי, neutral_negative=נוטה לשלילי, negative=שלילי/עוין
- improvement_suggestions: ניתוח ביקורתי וספציפי של ביצועי הטלפן — מה עבד טוב, מה אפשר לשפר, כיצד להתמודד עם ההתנגדויות שעלו
- sent_link: true רק אם הלקוח ביקש לקבל קישור/לינק/מידע בכתב
- החזר JSON תקין בלבד, ללא markdown`;

        const body = JSON.stringify({
            model: GPT_MODEL,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
            ],
            temperature: 0.3,
            max_tokens: 1000
        });

        const options = {
            hostname: 'api.openai.com',
            port: 443,
            path: '/v1/chat/completions',
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${OPENAI_API_KEY}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body)
            }
        };

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    if (!parsed.choices || !parsed.choices[0]) {
                        return resolve({ success: false, error: 'No response from GPT' });
                    }

                    const rawContent = parsed.choices[0].message.content.trim();
                    console.log(`✅ GPT raw response: ${rawContent.substring(0, 100)}...`);

                    // נקה markdown backticks אם GPT החזיר ```json ... ```
                    const content = rawContent.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

                    const analysis = JSON.parse(content);

                    // וידוא ונרמול ערכים
                    const validTypes = ['חד פעמי', 'חודשי', 'שנתי', 'לא ידוע'];
                    const validDecisions = ['כן', 'לא', 'אולי'];
                    const validSentiments = ['positive', 'neutral_positive', 'neutral', 'neutral_negative', 'negative'];

                    resolve({
                        success: true,
                        analysis: {
                            donation_amount: parseFloat(analysis.donation_amount) || 0,
                            donation_type: validTypes.includes(analysis.donation_type) ? analysis.donation_type : 'לא ידוע',
                            decision: validDecisions.includes(analysis.decision) ? analysis.decision : 'אולי',
                            summary: String(analysis.summary || ''),
                            lead_quality: Math.min(5, Math.max(1, parseInt(analysis.lead_quality) || 3)),
                            fundraiser_quality: Math.min(5, Math.max(1, parseInt(analysis.fundraiser_quality) || 3)),
                            sentiment: validSentiments.includes(analysis.sentiment) ? analysis.sentiment : 'neutral',
                            improvement_suggestions: String(analysis.improvement_suggestions || ''),
                            sent_link: analysis.sent_link === true
                        }
                    });
                } catch (err) {
                    console.error(`❌ GPT parse error: ${err.message}`);
                    resolve({ success: false, error: `Parse error: ${err.message}` });
                }
            });
        });

        req.on('error', (err) => {
            console.error(`❌ GPT request error: ${err.message}`);
            resolve({ success: false, error: err.message });
        });

        req.write(body);
        req.end();
    });
}

module.exports = { analyzeDonationCall };

// CDR times (start_call / end_call) are Israel local time strings: "YYYY-MM-DD HH:MM:SS".
function israelTimeToIso(str) {
    const m = String(str || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (!m) return null;
    const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    // Offset of Israel at that moment (+2 winter / +3 summer).
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(new Date(asUtc)).reduce((a, p) => (a[p.type] = p.value, a), {});
    const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
    return new Date(asUtc - (shown - asUtc)).toISOString();
}

function callStartedAtIso(callInfo, durationSec) {
    const fromStart = israelTimeToIso(callInfo?.start_call);
    if (fromStart) return fromStart;
    const fromEnd = israelTimeToIso(callInfo?.end_call);
    if (fromEnd) return new Date(Date.parse(fromEnd) - durationSec * 1000).toISOString();
    return new Date(Date.now() - durationSec * 1000).toISOString();
}

// Everything a Maskyoo call needs even when transcription/analysis fails: the authoritative
// call_status (answer-checker), follow-up cleanup and its dial_log row. Until 2026-11-30 a
// transcription failure exited before this, so for 5 days (OpenAI credits ran out on 25/11)
// leads kept "בוצעה שיחה" — hidden from the reps' tables — and no call was counted.
// opts.checkStatus=false (recovery of an older call of a lead that was dialed again later):
// the lead's status belongs to its latest call, so only the dial_log row is written.
async function finalizeMaskyooCall({ uuid, callInfo, recordId, airtableConfig }, opts = {}) {
    const checkStatus = opts.checkStatus !== false;
    const durationSec = parseInt(callInfo?.call_duration) || 0;
    let dialStatus = 'unknown';
    if (checkStatus && airtableConfig && recordId) {
        // answer-checker classifies the call in the lead's UUID field. Computer calls never wrote it,
        // so it held an older call — often a phone-app id Maskyoo doesn't know ("cdr_error" →
        // status stays unknown). Point it at THIS call first.
        if (uuid) {
            const u = await patchRecord(recordId, { UUID: String(uuid) }, airtableConfig);
            console.log(`🆔 lead UUID → ${uuid}: ${u.ok ? 'OK' : 'FAILED ' + (u.error || u.status)}`);
        }
        console.log(`\n📞 Running answer-checker (CDR+VAD) for authoritative call_status...`);
        const ac = await runAnswerCheck(recordId, airtableConfig);
        if (ac.ok) {
            console.log(`📞 answer-checker: ${ac.skipped ? `skipped (${ac.reason})` : `${ac.newStatus} [${ac.method}]`}`);
        } else {
            console.log(`📞 answer-checker FAILED: ${ac.error} — call_status left unchanged`);
        }
        // נענה → מורידים אותו מרשימת הפולואפים
        // Computer calls: the Maskyoo uuid is the rep's leg (user_phone = cdr_ani), so the checker falls
        // back to a phone-number CDR search — which right after the call usually finds nothing yet and
        // answers "No Answer [internal_leg_no_cdr]" even for long real conversations (2026-11-30: 16 of
        // Efrat's answered calls, one with a ₪200 monthly donation). Not a real verdict: decide from the
        // transcript analysis when there is one, else from the call duration.
        if (ac.ok && (ac.method === 'internal_leg_no_cdr' || ac.newStatus === 'unknown')) {
            const ans = typeof opts.aiAnswered === 'boolean' ? opts.aiAnswered : durationSec >= 30;
            const st = ans ? 'Answered' : 'No Answer';
            const p = await patchRecord(recordId, { call_status: st }, airtableConfig);
            console.log(`📞 checker had no verdict (${ac.method}) → ${st} from ${typeof opts.aiAnswered === 'boolean' ? 'transcript' : 'duration ' + durationSec + 's'}: ${p.ok ? 'OK' : 'FAILED ' + (p.error || p.status)}`);
            if (p.ok) { ac.newStatus = st; ac.skipped = false; }
        }
        if (ac.ok && ac.newStatus === 'Answered') {
            const fu = await clearFollowUp(recordId, airtableConfig);
            console.log(`📅 follow-up removed (answered): ${fu.ok ? 'OK' : 'FAILED ' + (fu.error || fu.status)}`);
        }
        if (ac.ok && !ac.skipped) dialStatus = ac.newStatus || 'unknown';
        else if (ac.ok && ac.reason === 'already_answered') dialStatus = 'Answered';
        else if (ac.ok && ['Answered', 'No Answer'].includes(ac.previousStatus)) dialStatus = ac.previousStatus;
    } else if (!checkStatus) {
        dialStatus = durationSec >= 30 ? 'Answered' : 'No Answer';
    }
    // answer-checker נכשל (למשל download_error) אבל ה-CDR מראה שיחה ארוכה — נענתה
    if (dialStatus === 'unknown' && durationSec >= 30) dialStatus = 'Answered';
    // dial_log — שורה לכל שיחת Maskyoo (ערוץ הטלפון רושם בעצמו ב-phone-ingest).
    // ממנה מחושבים "שיחות שנענו" ואחוז ההמרה במסך זמן אמת.
    await Promise.race([
        logDial({
            rep_phone: callInfo?.cdr_ani,
            donor_phone: callInfo?.user_phone,
            call_status: dialStatus,
            duration_seconds: durationSec,
            maskyoo_uuid: uuid,
            started_at: callStartedAtIso(callInfo, durationSec),
        }, (m) => console.log(m)),
        new Promise(r => setTimeout(r, 6000)),
    ]);
    console.log(`🗒️ dial_log: ${dialStatus}`);
    return dialStatus;
}

// ─── הפעלה כ-subprocess מ-recording-downloader.js ───────────
if (require.main === module) {
    console.log('📥 === DONATION ANALYZER STARTED ===');
    let inputData = '';

    process.stdin.on('data', chunk => { inputData += chunk.toString(); });

    process.stdin.on('end', async () => {
        if (!inputData.trim()) {
            console.log('📭 No stdin data');
            process.exit(1);
        }

        try {
            const jobData = JSON.parse(inputData);
            const { uuid, callInfo, airtableConfig, recordId, recording } = jobData;
            // Recovery of an older call of a lead that was dialed again later: write only the
            // transcript history + dial_log, never the lead's Airtable fields or status.
            const olderCall = !!(jobData.recovery && jobData.recovery.latestForLead === false);
            const isPhone = !!(callInfo && callInfo.source === 'phone');
            // Transcription or analysis failed — still give the call its status and dial_log row.
            const finishWithoutAnalysis = async (why) => {
                if (!isPhone) {
                    try { await finalizeMaskyooCall({ uuid, callInfo, recordId, airtableConfig }, { checkStatus: !olderCall }); }
                    catch (e) { console.error(`❌ finalize after ${why} failed: ${e.message}`); }
                }
                process.exit(1);
            };
            console.log(`📋 Processing donation analysis for UUID: ${uuid}${olderCall ? ' (recovery: older call)' : ''}`);

            // שלב 1: טעינת קובץ
            const audioFilePath = `/var/calls-dialer/recordings/${recording.filename}`;
            if (!fs.existsSync(audioFilePath)) {
                console.error(`❌ Audio file not found: ${audioFilePath}`);
                return finishWithoutAnalysis('missing audio');
            }
            const audioBuffer = fs.readFileSync(audioFilePath);
            console.log(`✅ Loaded ${audioBuffer.length} bytes`);

            // שלב 2: תמלול
            console.log(`\n🎵 Transcribing...`);
            const transcriptionResult = await transcribeAudioWithWhisper(audioBuffer, recording.filename);
            if (!transcriptionResult.success) {
                console.error(`❌ Transcription failed: ${transcriptionResult.error}`);
                return finishWithoutAnalysis('transcription failure');
            }
            console.log(`✅ Transcript: ${transcriptionResult.transcript.length} chars`);

            // שלב 3: ניתוח GPT
            console.log(`\n🧠 Analyzing donation call...`);
            const analysisResult = await analyzeDonationCall({
                transcript: transcriptionResult.transcript,
                duration: callInfo?.call_duration,
                fundraiserPhone: callInfo?.cdr_ani,
                donorPhone: callInfo?.user_phone
            });
            if (!analysisResult.success) {
                console.error(`❌ Analysis failed: ${analysisResult.error}`);
                return finishWithoutAnalysis('analysis failure');
            }
            console.log(`✅ Analysis: decision=${analysisResult.analysis.decision}, amount=${analysisResult.analysis.donation_amount}`);

            // שלב 4: שמירה לאיירטייבל
            if (airtableConfig && recordId) {
                // שמירת תוצאות הניתוח (תמלול/סכום/החלטה) — תמיד, גם אם ה-AI חשב שלא נענה
                // (חוץ משחזור של שיחה ישנה של ליד שחויג שוב אחריה — הליד שייך לשיחה האחרונה)
                if (!olderCall) {
                    console.log(`\n📋 Saving analysis to Airtable...`);
                    const saveResult = await saveDonationResults({
                        recordId,
                        transcript: transcriptionResult.transcript,
                        analysis: analysisResult.analysis,
                        airtableConfig
                    });
                    console.log(`📋 Save result: ${saveResult.success ? '✅ SUCCESS' : '❌ FAILED'}`);
                }

                // היסטוריית תמלולים במסד שלנו — באיירטייבל השיחה הבאה דורסת את התמלול
                await Promise.race([
                    saveTranscript({
                        call_uuid: uuid,
                        airtable_record_id: recordId,
                        rep_phone: callInfo?.cdr_ani,
                        donor_phone: callInfo?.user_phone,
                        source: callInfo?.source === 'phone' ? 'phone' : 'maskyoo',
                        recording_filename: recording.filename,
                        duration_seconds: parseInt(callInfo?.call_duration) || 0,
                        transcript: transcriptionResult.transcript,
                        analysis: analysisResult.analysis,
                    }, (m) => console.log(m)),
                    new Promise(r => setTimeout(r, 6000)),
                ]);

                if (callInfo && callInfo.source === 'phone') {
                    // ערוץ הטלפון: אין CDR. call_status כבר נקבע מה-outcome של האפליקציה ב-/ingest-call.
                    // לא מריצים answer-checker (הוא מבוסס CDR+VAD של Maskyoo). הסטטוס נשאר כפי שנקבע.
                    console.log(`\n📞 Phone channel — trusting app-provided call_status (skipping CDR answer-checker).`);
                    const fu = await clearFollowUp(recordId, airtableConfig);
                    console.log(`📅 follow-up removed (phone answered): ${fu.ok ? 'OK' : 'FAILED ' + (fu.error || fu.status)}`);
                } else {
                    // call_status נקבע ע"י המתודה האמינה (CDR + VAD) — answer-checker הוא הסמכות, לא שדה ה-AI
                    await finalizeMaskyooCall({ uuid, callInfo, recordId, airtableConfig },
                        { checkStatus: !olderCall, aiAnswered: analysisResult.analysis?.call_answered });
                }
            }

            console.log('\n📤 === DONATION ANALYSIS COMPLETE ===');
            console.log(JSON.stringify({ success: true, uuid, recordId, analysis: analysisResult.analysis }));
            process.exit(0);

        } catch (err) {
            console.error(`❌ Fatal error: ${err.message}`);
            process.exit(1);
        }
    });
}
